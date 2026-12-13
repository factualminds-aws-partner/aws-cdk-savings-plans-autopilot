# AWS CDK Savings Plans Autopilot

[![CI](https://github.com/factualminds-aws-partner/aws-cdk-savings-plans-autopilot/actions/workflows/ci.yml/badge.svg)](https://github.com/factualminds-aws-partner/aws-cdk-savings-plans-autopilot/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)
![AWS CDK](https://img.shields.io/badge/AWS%20CDK-v2.279-FF9900?logo=amazonaws&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?logo=typescript&logoColor=white)
![Lambda runtime](https://img.shields.io/badge/Lambda-Node.js%2026-339933?logo=nodedotjs&logoColor=white)
![AWS SDK](https://img.shields.io/badge/AWS%20SDK-v3-FF9900)
![cdk-nag](https://img.shields.io/badge/cdk--nag-AwsSolutions-success)

An AWS CDK v2 (TypeScript) app that buys AWS Savings Plans for you, a little at a time. It keeps coverage near a target you choose, and holds back when usage looks unusual.

- **Compute, Database and SageMaker AI Savings Plans**, each with its own term, payment option, currency, target and limits.
- **Tranches, not one big buy**: each run buys a fraction of the gap, limited by a per-run maximum, a minimum increment, a cooling-off period and a hard cap on total commitment.
- **Guardrails** stop a purchase during a usage spike, after a sudden drop, or while existing plans are under-used. Every hold comes with a plain-language reason in the logs, in DynamoDB and in notifications.
- **A review window** sits between deciding and buying. Each purchase intent waits (72 hours by default) and anyone can cancel it with one command. Plans can also be queued in AWS itself with `purchaseTime`, so they show up in the Billing console while they wait.
- **Reports** on coverage, utilization, net savings, active and queued commitments, and recent actions. Snapshots go to S3 and DynamoDB, and a summary goes out by email, Slack or Microsoft Teams.
- **Dry run by default.** Nothing is bought until you set `purchaseEnabled: true`.

This is a CDK take on the approach in [etiennechabert/terraform-aws-sp-autopilot](https://github.com/etiennechabert/terraform-aws-sp-autopilot).

## How it works

```mermaid
flowchart LR
  subgraph Scheduler[EventBridge Scheduler]
    A[analysis<br/>cron] --> AN
    E[execution<br/>rate 1h] --> EX
    R[reporting<br/>cron] --> RP
  end
  AN[Analyzer Lambda] -->|coverage, utilization,<br/>recommendations| CE[(Cost Explorer)]
  AN -->|offerings| SP[(Savings Plans API)]
  AN -->|PENDING_REVIEW intent| DDB[(DynamoDB<br/>state)]
  EX[Executor Lambda] -->|reminder / re-check guardrails| CE
  EX -->|CreateSavingsPlan with clientToken<br/>or DeleteQueuedSavingsPlan| SP
  EX <--> DDB
  OP[Operator] -->|npm run cancel-intent<br/>or EventBridge event| EB[EventBridge rule] --> EX
  RP[Reporter Lambda] --> CE & SP
  RP -->|JSON snapshot| S3[(S3 reports)]
  AN & EX & RP --> N{{SNS email<br/>Slack / Teams<br/>via Secrets Manager}}
```

1. **Analyze and queue** (1st and 15th of the month by default). For each enabled plan type, the analyzer reads daily Savings Plans coverage from Cost Explorer and checks the guardrails. It then works out the hourly commitment needed to reach the target and sizes a tranche. If a purchase is warranted, it stores a `PENDING_REVIEW` intent with the commitment, offering, rationale, review deadline and a `clientToken`, and sends a notification. Only one intent per plan type can be open at a time.
2. **Review window** (hourly checks by default). The executor sends a reminder before the deadline. Operators can cancel at any point until then.
3. **Execute or cancel.** Once the deadline passes, the executor runs the guardrails again on fresh data, moves the intent to `EXECUTING` with a conditional write, and calls `CreateSavingsPlan`. Cancelled intents have any AWS-queued plan removed with `DeleteQueuedSavingsPlan`, and stakeholders are told.
4. **Report** (Mondays by default). The reporter writes a JSON snapshot to S3, adds a summary row to DynamoDB, and sends a formatted summary.

### Sizing a purchase

```
baseline     = percentile(daily SP-eligible spend over the lookback, before the recent window) / 24
target OD $/h  = baseline × target%
covered $/h    = mean daily spend already covered by any Savings Plan over the recent window / 24
gap $/h        = (target − covered) × (1 − discount) − commitment queued or started inside the recent window
tranche $/h    = min(max(gap × gapFraction, minHourlyIncrement), gap, maxHourlyPerRun, hardCap − current)
```

Coverage from every plan type counts, including EC2 Instance Savings Plans you bought yourself, so the autopilot does not buy on top of them. Each plan type's spend comes from one daily `GetSavingsPlansCoverage` query, filtered to the services that type covers.

`discount` is the discount your existing plans of that type actually achieved, taken from Cost Explorer utilization. When there are no plans yet, it falls back to `assumedDiscount`. Target modes:

| `target.mode` | Meaning |
| --- | --- |
| `fixed` | Cover `percent` of the baseline at `guardrails.baselinePercentile`. |
| `profile` | `conservative` 60% of p10, `balanced` 75% of p25, `aggressive` 90% of p50. |
| `aws-recommendation` | Use Cost Explorer's `HourlyCommitmentToPurchase` as the gap. |

### Guardrails

| Check | Default | Effect |
| --- | --- | --- |
| Spike: mean of the last `recentDays` ÷ baseline median | > 1.3× | defer |
| Drop: recent mean below the baseline median | > 25% | block |
| Utilization of mature plans of that type (last 14 days) | < 90% | block |
| History available | < 30 days | block |
| Cooling-off since the last purchase of that type | 14 days | skip |
| Hard cap on total commitment | per type | skip |

## Quick start

Requirements: Node.js 22 or later, AWS credentials, and a [bootstrapped](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html) account and region.

```bash
git clone https://github.com/factualminds-aws-partner/aws-cdk-savings-plans-autopilot.git
cd aws-cdk-savings-plans-autopilot
npm ci
npm test

# Single account, dry run, email notifications
npx cdk deploy -a 'npx ts-node --prefer-ts-exts bin/single-account.ts' -c email=finops@example.com
```

Confirm the SNS subscription email. Then look at the first intents and reports before you turn purchasing on.

### Use it as a construct

```ts
import { SavingsPlansAutopilot } from './lib/savings-plans-autopilot';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

new SavingsPlansAutopilot(this, 'Autopilot', {
  purchaseEnabled: false,
  plans: {
    Compute:   { termYears: 3, paymentOption: 'No Upfront', target: { mode: 'profile', profile: 'balanced' },
                 tranche: { maxHourlyPerRun: 5, minHourlyIncrement: 0.1, gapFraction: 0.5, hardCapTotalHourly: 50, coolingOffDays: 14 } },
    Database:  { enabled: true, target: { mode: 'fixed', percent: 60 } },          // 1 year, No Upfront only
    SageMaker: { enabled: true, target: { mode: 'aws-recommendation', lookback: 'THIRTY_DAYS' } },
  },
  guardrails: { baselineLookbackDays: 60, recentDays: 7, maxSpikeRatio: 1.3, maxDropFraction: 0.25, minUtilizationPercent: 90 },
  review: { mode: 'stage', windowHours: 72, reminderHours: 24 },
  schedules: {
    analysis:  { expression: 'cron(0 8 1,15 * ? *)', timeZone: 'Europe/Berlin' },
    execution: { expression: 'rate(1 hour)' },
    reporting: { expression: 'cron(0 9 ? * MON *)' },
  },
  notifications: {
    email: { addresses: ['finops@example.com'] },
    slack: { secret: secretsmanager.Secret.fromSecretNameV2(this, 'Slack', 'sp-autopilot/slack'),
             events: ['INTENT_QUEUED', 'PURCHASE_EXECUTED', 'INTENT_CANCELLED', 'GUARDRAIL_HOLD', 'ERROR'] },
    teams: { secret: secretsmanager.Secret.fromSecretNameV2(this, 'Teams', 'sp-autopilot/teams'), events: ['REPORT'] },
  },
});
```

Every property is typed and has a default (see [`lib/config/props.ts`](lib/config/props.ts)). Invalid settings fail `cdk synth` with one message that lists every problem. For example, a 3-year Database plan fails, because Database Savings Plans are offered only as 1 year, No Upfront.

## Example entry points

| Entry point | Use |
| --- | --- |
| [`bin/single-account.ts`](bin/single-account.ts) | One account that owns both the usage and the plans. Compute only, staged review. |
| [`bin/organizations.ts`](bin/organizations.ts) | AWS Organizations. Runs either in the management account, or in a delegated FinOps account through a role in the management account. All three plan types, `aws-queue` review. |

See [docs/organizations.md](docs/organizations.md) for the Organizations setup, IAM and SCP notes.

## Review window and cancelling

| Mode | What happens during the window | How cancel works |
| --- | --- | --- |
| `stage` (default) | The intent waits in DynamoDB. The executor buys after the deadline. | The intent is marked `CANCELLED`, so nothing is bought. |
| `aws-queue` | The analyzer calls `CreateSavingsPlan` with `purchaseTime = deadline`, so the plan appears as **queued** in AWS. During the last `reminderHours` (at least 2), every executor run re-checks the guardrails and deletes the queued plan if they fail. If purchasing or the plan type is switched off, queued plans are deleted on the next run. | `DeleteQueuedSavingsPlan`, then `CANCELLED`. |

There are three ways to cancel. Each one notifies stakeholders.

```bash
# 1. CLI (sends an EventBridge event in AWS_REGION, the stack's region)
npm run cancel-intent -- 3f0c7c2e-...-intent-id "Migration to Graviton next month"

# 2. EventBridge directly
aws events put-events --entries '[{"Source":"sp-autopilot.operator","DetailType":"Cancel Savings Plan Intent","Detail":"{\"intentId\":\"3f0c...\",\"reason\":\"...\",\"cancelledBy\":\"alice\"}"}]'

# 3. DynamoDB: set status to CANCELLED on item pk=INTENT#<id>, sk=INTENT.
#    The next executor run deletes any queued plan and sends the notification.
```

Safety properties:

- Every status change is a conditional write, so a cancelled intent can never move to `EXECUTING`.
- `CreateSavingsPlan` reuses the intent's `clientToken`. If an execution is interrupted, the retry returns the same plan instead of buying a second one.
- An intent left in `stage` mode for more than 48 hours past its deadline expires rather than being bought late.
- An intent is never executed unless its `INTENT_QUEUED` notification was delivered. The executor retries a failed notification on each run.
- If a queue call times out, the analyzer does not guess. The executor finds the plan by its `IntentId` tag and stores its ID, so it can still be cancelled.
- Each intent keeps the review mode it was created with. Changing `review.mode` later does not strand plans already queued in AWS, because the executor can always delete tagged queued plans.

## Notifications

| Event | When |
| --- | --- |
| `INTENT_QUEUED` | A purchase intent was created |
| `EXECUTION_REMINDER` | The deadline is less than `reminderHours` away |
| `PURCHASE_EXECUTED` | A plan was bought (or a queued plan became active) |
| `INTENT_CANCELLED` | An intent was cancelled, expired, or skipped in dry run |
| `GUARDRAIL_HOLD` | Guardrails blocked or deferred a purchase |
| `ERROR` | Analysis or purchase failed |
| `REPORT` | Scheduled report |

Each channel has its own `enabled` flag and `events` filter. Store Slack and Teams webhook URLs in Secrets Manager, either as the plain URL or as `{"url":"https://..."}`. The functions receive only the secret ARN, and read the URL when they run.

```bash
aws secretsmanager create-secret --name sp-autopilot/slack --secret-string 'https://hooks.slack.com/services/...'
aws secretsmanager create-secret --name sp-autopilot/teams --secret-string '{"url":"https://<tenant>.webhook.office.com/..."}'
```

Teams messages are Adaptive Cards, which work with Teams Workflows webhooks.

## Security and operations

- **Least privilege.** Each function has its own role. Only the function that buys gets `savingsplans:CreateSavingsPlan`, and only when `purchaseEnabled` is true. Even then, IAM allows it only with the managed tag (`aws:RequestTag/ManagedBy = sp-autopilot`). `DeleteQueuedSavingsPlan` and `TagResource` are limited to plans that carry the tag. Cost Explorer and the Savings Plans Describe actions have no resource types, so they use `Resource: *`. The Scheduler role can only invoke the three functions, and only for this account (`aws:SourceAccount`).
- **Encryption.** A customer managed KMS key with rotation encrypts the DynamoDB table, the S3 reports bucket, the SNS topic, CloudWatch log groups and the Lambda environment. The bucket blocks public access and enforces TLS. The DLQ uses SSE-SQS, so EventBridge can write to it.
- **Reliability.** Lambda async retries are off, so a failed run never repeats a purchase step. A purchase that ends in a timeout or 5xx stays `EXECUTING` and is retried with the same `clientToken`; only a definite rejection marks it `FAILED`. Failures go to an SQS DLQ, and Scheduler and EventBridge targets also have DLQs. CloudWatch alarms on function errors and DLQ depth notify the SNS topic. SDK clients retry with backoff.
- **Observability.** Powertools structured JSON logs, the Lambda JSON log format, and X-Ray tracing.
- **cdk-nag.** Both examples synth clean against `AwsSolutions`. Each acknowledged rule has a written reason next to the code.

## Recommended rollout

1. Enable Cost Explorer in the account that runs the analysis (data can take 24 hours to appear). Daily data is enough; hourly granularity is not required.
2. Deploy with `purchaseEnabled: false`. Read a few `INTENT_QUEUED` and `GUARDRAIL_HOLD` notifications and a report.
3. Set small limits (`maxHourlyPerRun`, `hardCapTotalHourly`) and `purchaseEnabled: true`.
4. Raise the limits as you gain confidence.

## Project layout

```
bin/                    example apps (single account, Organizations)
lib/config/props.ts     typed props, defaults, synth-time validation
lib/constructs/         state store, notifications, function, IAM permission builders
lib/savings-plans-autopilot.ts   main construct and stack
lib/management-access-stack.ts   role for the management account (Organizations)
src/core/               pure logic: guardrails, tranche, coverage target, review window, formatting
src/clients/            AWS SDK v3 wrappers (Cost Explorer, Savings Plans, DynamoDB, notifications)
src/lambda/             analyzer, executor, reporter handlers
scripts/cancel-intent.ts
test/                   unit tests and CDK template assertions
docs/                   Organizations guide, API notes
```

## Development

```bash
npm run lint
npm run build      # tsc --noEmit
npm test           # jest: core logic + CDK assertions + cdk-nag
npm run synth:single
npm run synth:org -- -c managementAccount=111111111111 -c autopilotAccount=222222222222 -c externalId=example
```

## Limitations

- EC2 Instance Savings Plans are not managed. They need an instance family and Region for each offering.
- Plan types are matched to Cost Explorer coverage rows by service name (see [`src/core/service-map.ts`](src/core/service-map.ts)). Check the mapping when AWS adds services that a plan type covers.
- Cost Explorer API calls cost $0.01 each. With the default schedules, a month usually needs fewer than 100.
- Savings Plans cannot be cancelled once active. A plan bought in error can only be returned in limited cases (`ReturnSavingsPlan`; see AWS's terms).

## License

[Apache-2.0](LICENSE)
