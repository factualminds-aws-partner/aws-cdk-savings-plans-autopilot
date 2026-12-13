#!/usr/bin/env node
/**
 * Example 1: single account. Deploy in the account that owns the usage and the Savings Plans.
 *   npx cdk deploy -a 'npx ts-node --prefer-ts-exts bin/single-account.ts' -c email=finops@example.com
 */
import { App, Tags, Validations } from 'aws-cdk-lib';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { AwsSolutionsChecks } from 'cdk-nag';
import { SavingsPlansAutopilotStack } from '../lib/savings-plans-autopilot';

const app = new App();
const email = app.node.tryGetContext('email') as string | undefined;
const slackSecretName = app.node.tryGetContext('slackSecretName') as string | undefined;

const stack = new SavingsPlansAutopilotStack(app, 'SavingsPlansAutopilot', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
  description: 'Savings Plans Autopilot (single account)',
  // Start in dry-run mode: intents are queued and reported but nothing is bought.
  purchaseEnabled: app.node.tryGetContext('purchaseEnabled') === 'true',
  plans: {
    Compute: { target: { mode: 'profile', profile: 'balanced' }, tranche: { maxHourlyPerRun: 2, hardCapTotalHourly: 20 } },
    Database: { enabled: false },
    SageMaker: { enabled: false },
  },
  review: { mode: 'stage', windowHours: 72, reminderHours: 24 },
  schedules: {
    analysis: { expression: 'cron(0 8 1,15 * ? *)', timeZone: 'UTC' },
    execution: { expression: 'rate(1 hour)' },
    reporting: { expression: 'cron(0 9 ? * MON *)', timeZone: 'UTC' },
  },
  notifications: {
    email: email ? { addresses: [email] } : undefined,
    slack: slackSecretName
      ? { secret: secretsmanager.Secret.fromSecretNameV2(app, 'SlackWebhook', slackSecretName), events: ['INTENT_QUEUED', 'PURCHASE_EXECUTED', 'INTENT_CANCELLED', 'GUARDRAIL_HOLD', 'ERROR', 'REPORT'] }
      : undefined,
  },
});
Tags.of(stack).add('Project', 'savings-plans-autopilot');
Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));
