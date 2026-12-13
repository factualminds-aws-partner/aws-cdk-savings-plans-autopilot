import { App, Stack, Validations } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { AwsSolutionsChecks } from 'cdk-nag';
import { SavingsPlansAutopilotProps } from '../lib/config/props';
import { SavingsPlansAutopilotStack } from '../lib/savings-plans-autopilot';
import { ManagementAccessStack } from '../lib/management-access-stack';

const env = { account: '123456789012', region: 'us-east-1' };

function synth(props: SavingsPlansAutopilotProps = {}) {
  const app = new App();
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
  const stack = new SavingsPlansAutopilotStack(app, 'Test', { env, ...props });
  return { stack, template: Template.fromStack(stack) };
}

/** Policy documents attached to the role of the function whose logical ID starts with `prefix`. */
function policyActionsFor(template: Template, prefix: string): string[] {
  const policies = template.findResources('AWS::IAM::Policy');
  return Object.entries(policies)
    .filter(([id]) => id.startsWith(prefix))
    .flatMap(([, p]) => p.Properties.PolicyDocument.Statement.flatMap((s: { Action: string | string[] }) => [s.Action].flat()));
}

describe('SavingsPlansAutopilotStack (defaults)', () => {
  const { stack, template } = synth({ notifications: { email: { addresses: ['ops@example.com'] } } });

  it('creates three functions on Node.js 26 with JSON logging, X-Ray and no async retries', () => {
    template.resourceCountIs('AWS::Lambda::Function', 3);
    template.allResourcesProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs26.x',
      LoggingConfig: { LogFormat: 'JSON' },
      TracingConfig: { Mode: 'Active' },
      DeadLetterConfig: { TargetArn: Match.anyValue() },
      KmsKeyArn: Match.anyValue(),
    });
    template.allResourcesProperties('AWS::Lambda::EventInvokeConfig', { MaximumRetryAttempts: 0 });
  });

  it('encrypts state with a rotating customer managed key', () => {
    template.hasResourceProperties('AWS::KMS::Key', { EnableKeyRotation: true });
    template.hasResourceProperties('AWS::DynamoDB::GlobalTable', {
      SSESpecification: { SSEEnabled: true, SSEType: 'KMS' },
      GlobalSecondaryIndexes: [Match.objectLike({ IndexName: 'byStatus' })],
    });
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketEncryption: { ServerSideEncryptionConfiguration: [Match.objectLike({ ServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: Match.anyValue() } })] },
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
    });
    template.hasResourceProperties('AWS::SNS::Topic', { KmsMasterKeyId: Match.anyValue() });
    template.allResourcesProperties('AWS::Logs::LogGroup', { KmsKeyId: Match.anyValue() });
  });

  it('retains stateful resources by default', () => {
    template.hasResource('AWS::DynamoDB::GlobalTable', { DeletionPolicy: 'Retain' });
    template.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Retain' });
  });

  it('creates the three schedules with a DLQ and a scoped execution role', () => {
    template.resourceCountIs('AWS::Scheduler::Schedule', 3);
    template.hasResourceProperties('AWS::Scheduler::Schedule', { ScheduleExpression: 'rate(1 hour)', State: 'ENABLED' });
    template.hasResourceProperties('AWS::Scheduler::Schedule', { ScheduleExpression: 'cron(0 8 1,15 * ? *)', ScheduleExpressionTimezone: 'UTC' });
    template.allResourcesProperties('AWS::Scheduler::Schedule', {
      Target: Match.objectLike({ DeadLetterConfig: { Arn: Match.anyValue() }, RetryPolicy: Match.objectLike({ MaximumRetryAttempts: 2 }) }),
    });
    template.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: {
        Statement: [Match.objectLike({ Principal: { Service: 'scheduler.amazonaws.com' }, Condition: { StringEquals: { 'aws:SourceAccount': '123456789012' } } })],
      },
    });
  });

  it('wires the cancel event rule to the executor', () => {
    template.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: { source: ['sp-autopilot.operator'], 'detail-type': ['Cancel Savings Plan Intent'] },
    });
  });

  it('subscribes email and alarms on errors and DLQ', () => {
    template.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'ops@example.com' });
    template.resourceCountIs('AWS::CloudWatch::Alarm', 4);
  });

  it('is dry run by default: no function may buy plans', () => {
    const all = Object.values(template.findResources('AWS::IAM::Policy'))
      .flatMap((p) => p.Properties.PolicyDocument.Statement.flatMap((s: { Action: string | string[] }) => [s.Action].flat()));
    expect(all).not.toContain('savingsplans:CreateSavingsPlan');
    expect(all).toContain('ce:GetSavingsPlansCoverage');
    // Deleting queued plans stays possible (tag-limited) so cancellations work after a mode change.
    expect(policyActionsFor(template, 'AutopilotExecutor')).toContain('savingsplans:DeleteQueuedSavingsPlan');
  });

  it('uses no AWS managed policies', () => {
    for (const r of Object.values(template.findResources('AWS::IAM::Role'))) expect(r.Properties.ManagedPolicyArns).toBeUndefined();
  });

  it('passes cdk-nag AwsSolutions checks', () => {
    expect(Annotations.fromStack(stack).findError('*', Match.stringLikeRegexp('AwsSolutions-.*'))).toEqual([]);
  });
});

describe('purchasing permissions', () => {
  it('stage mode: only the executor can create plans, only with the managed tag', () => {
    const { template } = synth({ purchaseEnabled: true });
    expect(policyActionsFor(template, 'AutopilotExecutor')).toContain('savingsplans:CreateSavingsPlan');
    expect(policyActionsFor(template, 'AutopilotAnalyzer')).not.toContain('savingsplans:CreateSavingsPlan');
    expect(policyActionsFor(template, 'AutopilotReporter')).not.toContain('savingsplans:CreateSavingsPlan');
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Action: 'savingsplans:CreateSavingsPlan', Condition: { StringEquals: { 'aws:RequestTag/ManagedBy': 'sp-autopilot' } } }),
        ]),
      },
    });
  });

  it('aws-queue mode: the analyzer queues, the executor deletes only tagged plans', () => {
    const { template } = synth({ purchaseEnabled: true, review: { mode: 'aws-queue' } });
    expect(policyActionsFor(template, 'AutopilotAnalyzer')).toContain('savingsplans:CreateSavingsPlan');
    expect(policyActionsFor(template, 'AutopilotExecutor')).not.toContain('savingsplans:CreateSavingsPlan');
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Action: 'savingsplans:DeleteQueuedSavingsPlan', Condition: { StringEquals: { 'aws:ResourceTag/ManagedBy': 'sp-autopilot' } } }),
        ]),
      },
    });
  });
});

describe('webhook secrets', () => {
  it('passes only secret ARNs to functions and grants read on them', () => {
    const app = new App();
    const stack = new Stack(app, 'Secrets', { env });
    const slack = new secretsmanager.Secret(stack, 'Slack');
    const teams = new secretsmanager.Secret(stack, 'Teams');
    const s = new SavingsPlansAutopilotStack(app, 'WithWebhooks', {
      env,
      notifications: { slack: { secret: slack }, teams: { secret: teams, events: ['ERROR'] } },
    });
    const template = Template.fromStack(s);
    const json = JSON.stringify(template.toJSON());
    expect(json).not.toMatch(/hooks\.slack\.com|webhook\.office\.com/);
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Action: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'] })]) },
    });
  });
});

describe('Organizations: management account access', () => {
  it('functions assume the management role with a session policy instead of direct billing rights', () => {
    const { template } = synth({
      managementAccountAccess: { roleArn: 'arn:aws:iam::111111111111:role/SavingsPlansAutopilotBillingAccess', externalId: 'x' },
      linkedAccountIds: ['222222222222'],
    });
    template.allResourcesProperties('AWS::Lambda::Function', {
      Environment: { Variables: Match.objectLike({ MANAGEMENT_ROLE_ARN: 'arn:aws:iam::111111111111:role/SavingsPlansAutopilotBillingAccess', MANAGEMENT_SESSION_POLICY: Match.anyValue() }) },
    });
    const actions = ['AutopilotAnalyzer', 'AutopilotExecutor', 'AutopilotReporter'].flatMap((p) => policyActionsFor(template, p));
    expect(actions).toContain('sts:AssumeRole');
    expect(actions.some((a) => a.startsWith('ce:') || a.startsWith('savingsplans:'))).toBe(false);
  });

  it('management access role trusts only the autopilot stack roles with an external ID', () => {
    const app = new App();
    const s = new ManagementAccessStack(app, 'Mgmt', {
      env: { account: '111111111111', region: 'us-east-1' },
      autopilotAccountId: '222222222222',
      autopilotStackName: 'SpOrg',
      externalId: 'ext',
    });
    const template = Template.fromStack(s);
    expect(JSON.stringify(template.toJSON())).toContain(':iam::222222222222:role/SpOrg-*');
    template.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Condition: {
              StringEquals: { 'sts:ExternalId': 'ext' },
              ArnLike: { 'aws:PrincipalArn': Match.anyValue() },
            },
          }),
        ],
      },
    });
  });
});
