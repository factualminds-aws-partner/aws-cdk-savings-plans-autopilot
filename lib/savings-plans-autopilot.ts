import { CfnOutput, Duration, RemovalPolicy, Stack, Validations } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as events from 'aws-cdk-lib/aws-events';
import * as eventTargets from 'aws-cdk-lib/aws-events-targets';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as schedulerTargets from 'aws-cdk-lib/aws-scheduler-targets';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { TimeZone } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { DEFAULT_SCHEDULES, resolveRuntimeConfig, RuntimeConfig, SavingsPlansAutopilotProps, ScheduleProps } from './config/props';
import { StateStore } from './constructs/state-store';
import { Notifications } from './constructs/notifications';
import { AutopilotFunction, billingAccount } from './constructs/autopilot-function';
import { BillingPermissions } from './constructs/billing-permissions';

/** EventBridge source and detail-type that cancel a pending intent. */
export const CANCEL_EVENT = { source: 'sp-autopilot.operator', detailType: 'Cancel Savings Plan Intent' } as const;

/**
 * Savings Plans Autopilot: analysis/queuing, review/execution and reporting stages on EventBridge Scheduler,
 * with state in DynamoDB, report snapshots in S3, and notifications via SNS email, Slack and Teams.
 */
export class SavingsPlansAutopilot extends Construct {
  readonly config: RuntimeConfig;
  readonly state: StateStore;
  readonly notifications: Notifications;
  readonly analyzer: AutopilotFunction;
  readonly executor: AutopilotFunction;
  readonly reporter: AutopilotFunction;
  readonly deadLetterQueue: sqs.Queue;
  readonly schedulerRole: iam.Role;

  constructor(scope: Construct, id: string, props: SavingsPlansAutopilotProps = {}) {
    super(scope, id);
    const n = props.notifications ?? {};
    this.config = resolveRuntimeConfig(props, { slack: n.slack?.secret.secretArn, teams: n.teams?.secret.secretArn });
    const cfg = this.config;
    const removalPolicy = props.removalPolicy ?? RemovalPolicy.RETAIN;

    this.state = new StateStore(this, 'State', {
      encryptionKey: props.encryptionKey,
      removalPolicy,
      reportRetentionDays: props.reportRetentionDays ?? 730,
    });
    const key = this.state.key;

    this.notifications = new Notifications(this, 'Notifications', {
      key,
      emailAddresses: cfg.notifications.email.enabled ? n.email?.addresses ?? [] : [],
      webhookSecrets: [
        ...(cfg.notifications.slack.enabled && n.slack ? [n.slack.secret] : []),
        ...(cfg.notifications.teams.enabled && n.teams ? [n.teams.secret] : []),
      ],
    });

    // SSE-SQS: EventBridge and Scheduler can write to it without extra KMS key policy grants.
    this.deadLetterQueue = new sqs.Queue(this, 'DeadLetterQueue', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });

    const perms = new BillingPermissions(this, billingAccount(this, props.managementAccountAccess), cfg.managedTag);
    const buysAtQueue = cfg.purchaseEnabled && cfg.review.mode === 'aws-queue';
    const buysAtExecution = cfg.purchaseEnabled && cfg.review.mode === 'stage';
    const environment = {
      CONFIG: JSON.stringify(cfg),
      TABLE_NAME: this.state.table.tableName,
      TOPIC_ARN: this.notifications.topic.topicArn,
      REPORTS_BUCKET: this.state.bucket.bucketName,
    };
    const common = {
      environment,
      key,
      deadLetterQueue: this.deadLetterQueue,
      logRetention: props.logRetention ?? logs.RetentionDays.ONE_YEAR,
      removalPolicy,
      timeout: props.functionTimeout ?? Duration.minutes(5),
      managementAccountAccess: props.managementAccountAccess,
    };

    this.analyzer = new AutopilotFunction(this, 'Analyzer', {
      ...common,
      entry: 'analyzer',
      description: 'Savings Plans Autopilot: analyze coverage, apply guardrails, queue purchase intents',
      billingStatements: [
        perms.costExplorerRead('GetSavingsPlansPurchaseRecommendation'),
        perms.describe(true),
        ...(buysAtQueue ? perms.purchase() : []),
      ],
    });
    this.executor = new AutopilotFunction(this, 'Executor', {
      ...common,
      entry: 'executor',
      description: 'Savings Plans Autopilot: review window, execute or cancel purchase intents',
      billingStatements: [
        perms.costExplorerRead(),
        perms.describe(false),
        ...(buysAtExecution ? perms.purchase() : []),
        // Always granted (tag-limited): intents queued in AWS must stay cancellable after a mode change.
        perms.deleteQueued(),
      ],
    });
    this.reporter = new AutopilotFunction(this, 'Reporter', {
      ...common,
      entry: 'reporter',
      description: 'Savings Plans Autopilot: coverage, utilization and savings reports',
      billingStatements: [perms.costExplorerRead('GetCostAndUsage'), perms.describe(false)],
    });

    for (const f of [this.analyzer, this.executor, this.reporter]) {
      this.state.table.grantReadWriteData(f.fn);
      this.notifications.grantNotify(f.fn);
    }
    this.state.bucket.grantPut(this.reporter.fn);

    // One execution role for the three schedules, assumable only by Scheduler on behalf of this account.
    this.schedulerRole = new iam.Role(this, 'SchedulerRole', {
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': Stack.of(this).account } },
      }),
    });
    Validations.of(this.schedulerRole).acknowledge({
      id: 'AwsSolutions-IAM5',
      reason: 'lambda:InvokeFunction on <function>:* (added by grantInvoke) only covers versions and aliases of the three autopilot functions.',
    });
    this.addSchedule('Analysis', this.analyzer, DEFAULT_SCHEDULES.analysis, props.schedules?.analysis);
    this.addSchedule('Execution', this.executor, DEFAULT_SCHEDULES.execution, props.schedules?.execution);
    this.addSchedule('Reporting', this.reporter, DEFAULT_SCHEDULES.reporting, props.schedules?.reporting);

    new events.Rule(this, 'CancelRule', {
      description: 'Cancel a pending Savings Plans purchase intent',
      eventPattern: { source: [CANCEL_EVENT.source], detailType: [CANCEL_EVENT.detailType] },
      targets: [new eventTargets.LambdaFunction(this.executor.fn, { deadLetterQueue: this.deadLetterQueue, retryAttempts: 2 })],
    });

    this.addAlarms();

    new CfnOutput(this, 'TableName', { value: this.state.table.tableName });
    new CfnOutput(this, 'ReportsBucket', { value: this.state.bucket.bucketName });
    new CfnOutput(this, 'TopicArn', { value: this.notifications.topic.topicArn });
    new CfnOutput(this, 'ExecutorFunctionName', { value: this.executor.fn.functionName });
  }

  private addSchedule(id: string, target: AutopilotFunction, defaults: Required<ScheduleProps>, override?: ScheduleProps): void {
    const s = { ...defaults, ...override };
    new scheduler.Schedule(this, `${id}Schedule`, {
      description: `Savings Plans Autopilot ${id.toLowerCase()} stage`,
      schedule: scheduler.ScheduleExpression.expression(s.expression, TimeZone.of(s.timeZone)),
      enabled: s.enabled,
      target: new schedulerTargets.LambdaInvoke(target.fn, {
        role: this.schedulerRole,
        deadLetterQueue: this.deadLetterQueue,
        retryAttempts: 2,
        maxEventAge: Duration.hours(1),
        input: scheduler.ScheduleTargetInput.fromObject({ action: 'review', source: `schedule:${id}` }),
      }),
    });
  }

  private addAlarms(): void {
    const action = new cwActions.SnsAction(this.notifications.topic);
    for (const [name, f] of [['Analyzer', this.analyzer], ['Executor', this.executor], ['Reporter', this.reporter]] as const) {
      new cloudwatch.Alarm(this, `${name}Errors`, {
        alarmDescription: `Savings Plans Autopilot ${name} function errors`,
        metric: f.fn.metricErrors({ period: Duration.minutes(5), statistic: 'Sum' }),
        threshold: 1,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }).addAlarmAction(action);
    }
    new cloudwatch.Alarm(this, 'DeadLetterMessages', {
      alarmDescription: 'Savings Plans Autopilot: failed invocations in the dead-letter queue',
      metric: this.deadLetterQueue.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(5), statistic: 'Maximum' }),
      threshold: 1,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(action);
  }
}

/** Convenience stack wrapping {@link SavingsPlansAutopilot}. */
export class SavingsPlansAutopilotStack extends Stack {
  readonly autopilot: SavingsPlansAutopilot;
  constructor(scope: Construct, id: string, props: SavingsPlansAutopilotProps & import('aws-cdk-lib').StackProps = {}) {
    super(scope, id, props);
    this.autopilot = new SavingsPlansAutopilot(this, 'Autopilot', props);
  }
}
