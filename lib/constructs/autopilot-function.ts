import * as path from 'node:path';
import { Duration, RemovalPolicy, Stack, Validations } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { ManagementAccountAccessProps } from '../config/props';

export interface AutopilotFunctionProps {
  /** File name in `src/lambda`, without extension. */
  readonly entry: 'analyzer' | 'executor' | 'reporter';
  readonly description: string;
  readonly environment: Record<string, string>;
  readonly key: kms.IKey;
  readonly deadLetterQueue: sqs.IQueue;
  readonly logRetention: logs.RetentionDays;
  readonly removalPolicy: RemovalPolicy;
  readonly timeout: Duration;
  /** Cost Explorer / Savings Plans permissions this function needs. */
  readonly billingStatements: iam.PolicyStatement[];
  readonly managementAccountAccess?: ManagementAccountAccessProps;
}

/**
 * A bundled Node.js Lambda with JSON logs in an encrypted log group, no async retries
 * (failures go to the DLQ, so a scheduled run never repeats a purchase step), and billing permissions
 * granted either directly or, in a member account, as a session policy on the management-account role.
 */
export class AutopilotFunction extends Construct {
  readonly fn: nodejs.NodejsFunction;

  constructor(scope: Construct, id: string, props: AutopilotFunctionProps) {
    super(scope, id);
    const logGroup = new logs.LogGroup(this, 'Logs', {
      retention: props.logRetention,
      encryptionKey: props.key,
      removalPolicy: props.removalPolicy,
    });

    const environment: Record<string, string> = { ...props.environment, POWERTOOLS_SERVICE_NAME: 'sp-autopilot' };
    const mgmt = props.managementAccountAccess;
    if (mgmt) {
      environment.MANAGEMENT_ROLE_ARN = mgmt.roleArn;
      if (mgmt.externalId) environment.MANAGEMENT_EXTERNAL_ID = mgmt.externalId;
      environment.MANAGEMENT_SESSION_POLICY = JSON.stringify(
        new iam.PolicyDocument({ statements: props.billingStatements }).toJSON(),
      );
    }

    // Own role instead of AWSLambdaBasicExecutionRole: log rights only on this function's log group.
    const role = new iam.Role(this, 'Role', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    logGroup.grantWrite(role);

    this.fn = new nodejs.NodejsFunction(this, 'Function', {
      role,
      entry: path.join(__dirname, '..', '..', 'src', 'lambda', `${props.entry}.ts`),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 512,
      timeout: props.timeout,
      description: props.description,
      environment,
      environmentEncryption: props.key,
      logGroup,
      loggingFormat: lambda.LoggingFormat.JSON,
      applicationLogLevelV2: lambda.ApplicationLogLevel.INFO,
      tracing: lambda.Tracing.ACTIVE,
      retryAttempts: 0,
      deadLetterQueue: props.deadLetterQueue,
      bundling: {
        // Bundle every dependency, including the AWS SDK, so the deployed code matches the tested versions.
        externalModules: [],
        minify: true,
        sourceMap: true,
        target: 'node26',
      },
    });

    if (mgmt) {
      this.fn.addToRolePolicy(
        new iam.PolicyStatement({ actions: ['sts:AssumeRole'], resources: [mgmt.roleArn] }),
      );
    } else {
      for (const s of props.billingStatements) this.fn.addToRolePolicy(s);
    }

    Validations.of(role).acknowledge({
      id: 'AwsSolutions-IAM5',
      reason:
        'Wildcards are limited to: Cost Explorer and Savings Plans Describe/Create actions, which have no resource types ' +
        '(see the Service Authorization Reference; Create is conditioned on the managed tag); savingsplan/* ARNs conditioned on the ' +
        'managed tag; the state table GSI (index/*); X-Ray (no resource types); and KMS GenerateDataKey*/ReEncrypt* granted by CDK on the single app key.',
    });
  }
}

/** Account that owns the Savings Plans: the management account when one is configured, else this stack's. */
export function billingAccount(scope: Construct, mgmt?: ManagementAccountAccessProps): string {
  return mgmt ? mgmt.roleArn.split(':')[4] : Stack.of(scope).account;
}
