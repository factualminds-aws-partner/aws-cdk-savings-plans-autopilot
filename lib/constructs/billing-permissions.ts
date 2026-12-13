import { Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

/**
 * IAM statements for Cost Explorer and Savings Plans, by capability.
 * Cost Explorer actions and Savings Plans Describe*Offerings/CreateSavingsPlan have no resource types,
 * so they need `Resource: *`; purchase and delete are pinned to the managed tag instead.
 */
export class BillingPermissions {
  constructor(
    private readonly scope: Construct,
    private readonly account: string,
    private readonly tag: { key: string; value: string },
  ) {}

  private get planArn(): string {
    return `arn:${Stack.of(this.scope).partition}:savingsplans::${this.account}:savingsplan/*`;
  }

  costExplorerRead(...extra: string[]): iam.PolicyStatement {
    return new iam.PolicyStatement({
      sid: 'CostExplorerRead',
      actions: ['ce:GetSavingsPlansCoverage', 'ce:GetSavingsPlansUtilization', 'ce:GetDimensionValues', ...extra.map((a) => `ce:${a}`)],
      resources: ['*'],
    });
  }

  describe(includeOfferings: boolean): iam.PolicyStatement {
    return new iam.PolicyStatement({
      sid: 'SavingsPlansDescribe',
      actions: ['savingsplans:DescribeSavingsPlans', ...(includeOfferings ? ['savingsplans:DescribeSavingsPlansOfferings'] : [])],
      resources: ['*'],
    });
  }

  /** CreateSavingsPlan only with the managed tag; TagResource is required to create with tags. */
  purchase(): iam.PolicyStatement[] {
    const cond = { StringEquals: { [`aws:RequestTag/${this.tag.key}`]: this.tag.value } };
    return [
      new iam.PolicyStatement({ sid: 'CreateTaggedSavingsPlan', actions: ['savingsplans:CreateSavingsPlan'], resources: ['*'], conditions: cond }),
      new iam.PolicyStatement({ sid: 'TagOnCreate', actions: ['savingsplans:TagResource'], resources: [this.planArn], conditions: cond }),
    ];
  }

  /** DeleteQueuedSavingsPlan only for plans this app created. */
  deleteQueued(): iam.PolicyStatement {
    return new iam.PolicyStatement({
      sid: 'DeleteOwnQueuedSavingsPlan',
      actions: ['savingsplans:DeleteQueuedSavingsPlan'],
      resources: [this.planArn],
      conditions: { StringEquals: { [`aws:ResourceTag/${this.tag.key}`]: this.tag.value } },
    });
  }
}
