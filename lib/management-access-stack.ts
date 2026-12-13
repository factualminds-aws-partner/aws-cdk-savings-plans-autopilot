import { CfnOutput, Stack, StackProps, Validations } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { BillingPermissions } from './constructs/billing-permissions';

export interface ManagementAccessStackProps extends StackProps {
  /** Account where the autopilot stack runs (delegated FinOps/tooling account). */
  readonly autopilotAccountId: string;
  /** Name of the autopilot stack; only its roles (`<name>-*`) may assume this role. */
  readonly autopilotStackName: string;
  /** Required in AssumeRole calls, against confused-deputy use. */
  readonly externalId: string;
  /** @default 'SavingsPlansAutopilotBillingAccess' */
  readonly roleName?: string;
  /** @default { key: 'ManagedBy', value: 'sp-autopilot' } */
  readonly managedTag?: { key: string; value: string };
}

/**
 * Deploy in the Organizations management (payer) account when the autopilot runs elsewhere.
 * Grants the union of what the autopilot functions need; each function narrows it further with a session policy.
 */
export class ManagementAccessStack extends Stack {
  readonly role: iam.Role;

  constructor(scope: Construct, id: string, props: ManagementAccessStackProps) {
    super(scope, id, props);
    // CloudFormation shortens generated role names (64 chars max); a long stack name would break the `<name>-*` trust match.
    if (props.autopilotStackName.length > 40) throw new Error('autopilotStackName must be 40 characters or fewer.');
    const tag = props.managedTag ?? { key: 'ManagedBy', value: 'sp-autopilot' };
    const perms = new BillingPermissions(this, this.account, tag);

    this.role = new iam.Role(this, 'BillingAccessRole', {
      roleName: props.roleName ?? 'SavingsPlansAutopilotBillingAccess',
      description: 'Assumed by Savings Plans Autopilot to read Cost Explorer and manage Savings Plans',
      assumedBy: new iam.AccountPrincipal(props.autopilotAccountId).withConditions({
        StringEquals: { 'sts:ExternalId': props.externalId },
        ArnLike: { 'aws:PrincipalArn': `arn:${this.partition}:iam::${props.autopilotAccountId}:role/${props.autopilotStackName}-*` },
      }),
      inlinePolicies: {
        SavingsPlansAutopilot: new iam.PolicyDocument({
          statements: [
            perms.costExplorerRead('GetSavingsPlansPurchaseRecommendation', 'GetCostAndUsage'),
            perms.describe(true),
            ...perms.purchase(),
            perms.deleteQueued(),
          ],
        }),
      },
    });
    Validations.of(this.role).acknowledge({
      id: 'AwsSolutions-IAM5',
      reason:
        'Cost Explorer actions and Savings Plans Describe*/CreateSavingsPlan have no resource types; Create, TagResource and ' +
        'DeleteQueuedSavingsPlan are conditioned on the managed tag. Each caller narrows this role with a session policy.',
    });
    new CfnOutput(this, 'RoleArn', { value: this.role.roleArn });
  }
}
