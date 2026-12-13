#!/usr/bin/env node
/**
 * Example 2: AWS Organizations. Two layouts:
 *
 * A) Run in the management (payer) account: omit `-c autopilotAccount`. Cost Explorer there sees all
 *    member accounts, and plans bought there are shared across the organization.
 *
 * B) Run in a delegated FinOps account: deploy `SavingsPlansAutopilotManagementAccess` to the management
 *    account first, then the autopilot stack to the FinOps account. See docs/organizations.md.
 *
 *   npx cdk deploy -a 'npx ts-node --prefer-ts-exts bin/organizations.ts' --all \
 *     -c managementAccount=111111111111 -c autopilotAccount=222222222222 -c externalId=<random> -c email=finops@example.com
 */
import { App, Tags, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { SavingsPlansAutopilotStack } from '../lib/savings-plans-autopilot';
import { ManagementAccessStack } from '../lib/management-access-stack';

const app = new App();
const ctx = (k: string) => app.node.tryGetContext(k) as string | undefined;
const region = ctx('region') ?? process.env.CDK_DEFAULT_REGION ?? 'us-east-1';
const managementAccount = ctx('managementAccount') ?? process.env.CDK_DEFAULT_ACCOUNT;
const autopilotAccount = ctx('autopilotAccount');
const externalId = ctx('externalId') ?? 'replace-with-a-random-external-id';
const linkedAccountIds = ctx('linkedAccountIds')?.split(',').filter(Boolean);
const stackName = 'SavingsPlansAutopilotOrg';
const BILLING_ROLE_NAME = 'SavingsPlansAutopilotBillingAccess';

const delegated = autopilotAccount !== undefined && autopilotAccount !== managementAccount;
const access = delegated
  ? new ManagementAccessStack(app, 'SavingsPlansAutopilotManagementAccess', {
      env: { account: managementAccount, region },
      autopilotAccountId: autopilotAccount,
      autopilotStackName: stackName,
      externalId,
      roleName: BILLING_ROLE_NAME,
    })
  : undefined;

const stack = new SavingsPlansAutopilotStack(app, stackName, {
  env: { account: autopilotAccount ?? managementAccount, region },
  description: 'Savings Plans Autopilot (AWS Organizations)',
  purchaseEnabled: ctx('purchaseEnabled') === 'true',
  linkedAccountIds,
  managementAccountAccess: delegated
    ? { roleArn: `arn:aws:iam::${managementAccount}:role/${BILLING_ROLE_NAME}`, externalId }
    : undefined,
  plans: {
    Compute: { termYears: 3, paymentOption: 'No Upfront', target: { mode: 'profile', profile: 'balanced' }, tranche: { maxHourlyPerRun: 10, hardCapTotalHourly: 200, coolingOffDays: 21 } },
    Database: { enabled: true, target: { mode: 'fixed', percent: 60 }, tranche: { maxHourlyPerRun: 3, hardCapTotalHourly: 50 } },
    SageMaker: { enabled: true, target: { mode: 'aws-recommendation', lookback: 'THIRTY_DAYS' }, tranche: { maxHourlyPerRun: 2, hardCapTotalHourly: 20 } },
  },
  guardrails: { baselineLookbackDays: 90, recentDays: 7, maxSpikeRatio: 1.25, maxDropFraction: 0.2, minUtilizationPercent: 95 },
  // Queue in AWS with purchaseTime: the plan shows as "queued" in the console until the deadline.
  review: { mode: 'aws-queue', windowHours: 120, reminderHours: 24 },
  schedules: {
    analysis: { expression: 'cron(0 7 1 * ? *)', timeZone: 'Europe/London' },
    execution: { expression: 'rate(30 minutes)' },
    reporting: { expression: 'cron(0 8 1 * ? *)', timeZone: 'Europe/London' },
  },
  reportLookbackDays: 30,
  notifications: ctx('email') ? { email: { addresses: [ctx('email')!] } } : undefined,
});
Tags.of(app).add('Project', 'savings-plans-autopilot');
if (access) stack.addStackDependency(access);
Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));
