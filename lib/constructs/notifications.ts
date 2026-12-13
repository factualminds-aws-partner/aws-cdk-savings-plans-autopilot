import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';

export interface NotificationsProps {
  readonly key: kms.IKey;
  readonly emailAddresses: string[];
  readonly webhookSecrets: secretsmanager.ISecret[];
}

/** SNS topic for email (and alarms), plus read access to the Slack/Teams webhook secrets. */
export class Notifications extends Construct {
  readonly topic: sns.Topic;
  private readonly secrets: secretsmanager.ISecret[];

  constructor(scope: Construct, id: string, props: NotificationsProps) {
    super(scope, id);
    this.topic = new sns.Topic(this, 'Topic', { masterKey: props.key, enforceSSL: true, displayName: 'Savings Plans Autopilot' });
    for (const address of props.emailAddresses) this.topic.addSubscription(new subs.EmailSubscription(address));
    this.secrets = props.webhookSecrets;
  }

  /** Lets a function publish to the topic and read (only) the webhook secrets. */
  grantNotify(grantee: iam.IGrantable): void {
    this.topic.grantPublish(grantee);
    for (const s of this.secrets) s.grantRead(grantee);
  }
}
