# AWS API notes

Checked in December 2026 against `@aws-sdk/client-savingsplans` and `@aws-sdk/client-cost-explorer` 3.1189.0, `aws-cdk-lib` 2.279.0, and the AWS Service Authorization Reference.

## Savings Plans (`savingsplans`, global endpoint in us-east-1)

| API | Used by | Notes |
| --- | --- | --- |
| `DescribeSavingsPlansOfferings` | analyzer | Filters: `planTypes` (`Compute`, `Database`, `SageMaker`, `EC2Instance`), `durations` (seconds: 31536000 / 94608000), `paymentOptions` (`No Upfront`, `Partial Upfront`, `All Upfront`), `currencies` (`USD`, `CNY`, `EUR`). |
| `CreateSavingsPlan` | analyzer (`aws-queue`), executor (`stage`) | `savingsPlanOfferingId`, `commitment` (string, $/h), `upfrontPaymentAmount` (Partial Upfront only), `purchaseTime` (queues the plan), `clientToken` (idempotency), `tags`. The IAM action also needs `savingsplans:TagResource` when tags are passed. Supports `aws:RequestTag` conditions. |
| `DeleteQueuedSavingsPlan` | executor | `savingsPlanId`. Resource type `savingsplan`, supports `aws:ResourceTag`. |
| `DescribeSavingsPlans` | all | `states` include `queued`, `active`, `payment-pending`, `queued-deleted`, `retired`, `returned`. |

`DescribeSavingsPlansOfferingRates` is not used. The commitment is sized from realized discount (Cost Explorer utilization), or from the configured `assumedDiscount`, because offering rates are per usage type and cannot be summed into one discount.

Database Savings Plans: 1-year term, No Upfront only. They cover Aurora, RDS, DynamoDB, ElastiCache, DocumentDB, Neptune, Keyspaces, Timestream, DMS and OpenSearch Service. Not available in China Regions.

## Cost Explorer (`ce`, us-east-1)

| API | Used by | Notes |
| --- | --- | --- |
| `GetDimensionValues` | analyzer, executor, reporter | `SERVICE` values in the period, mapped to plan types by name. |
| `GetSavingsPlansCoverage` | analyzer, executor, reporter | One `DAILY` query per plan type, with a `SERVICE` filter. `Granularity` cannot be combined with `GroupBy`. `Coverage.TotalCost` = on-demand-equivalent eligible spend; `SpendCoveredBySavingsPlans` includes every plan type. |
| `GetSavingsPlansUtilization` | analyzer, executor, reporter | Filtered by `SAVINGS_PLAN_ARN` of active plans of one type. `Savings.NetSavings`, `Savings.OnDemandCostEquivalent`, `Utilization.*`. |
| `GetSavingsPlansPurchaseRecommendation` | analyzer (`aws-recommendation`) | `SavingsPlansType`: `COMPUTE_SP`, `DATABASE_SP`, `SAGEMAKER_SP`. `TermInYears`: `ONE_YEAR`, `THREE_YEARS`. `LookbackPeriodInDays`: `SEVEN_DAYS`, `THIRTY_DAYS`, `SIXTY_DAYS`. `AccountScope: PAYER`. |
| `GetCostAndUsage` | reporter | `AmortizedCost`, monthly, for report context. |

`StartSavingsPlansPurchaseRecommendationGeneration` is not called. AWS refreshes recommendations daily, and on-demand regeneration is rate limited.

Cost Explorer actions have no resource types, so IAM statements use `Resource: *`.
