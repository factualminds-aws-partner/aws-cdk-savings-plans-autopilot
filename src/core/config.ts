/**
 * Runtime configuration shared by the CDK constructs (which validate it and
 * serialize it into the Lambda environment) and the Lambda handlers (which parse it).
 * It holds no secrets: webhook URLs live in Secrets Manager and only secret ARNs are passed.
 */

/** Savings Plans types managed by this app. Values match `SavingsPlanType` in `@aws-sdk/client-savingsplans`. */
export type PlanType = 'Compute' | 'Database' | 'SageMaker';
export const PLAN_TYPES: readonly PlanType[] = ['Compute', 'Database', 'SageMaker'];

/** Values match `SavingsPlanPaymentOption` in `@aws-sdk/client-savingsplans`. */
export type PaymentOption = 'No Upfront' | 'Partial Upfront' | 'All Upfront';

/** Values match `CurrencyCode` in `@aws-sdk/client-savingsplans`. */
export type Currency = 'USD' | 'CNY' | 'EUR';

export type CoverageProfile = 'conservative' | 'balanced' | 'aggressive';

/**
 * How the coverage target is chosen.
 * - `fixed`: cover `percent` of baseline eligible on-demand-equivalent spend.
 * - `profile`: named presets (see {@link PROFILE_TARGETS}).
 * - `aws-recommendation`: use the Cost Explorer purchase recommendation as the gap.
 */
export type CoverageTarget =
  | { readonly mode: 'fixed'; readonly percent: number }
  | { readonly mode: 'profile'; readonly profile: CoverageProfile }
  | { readonly mode: 'aws-recommendation'; readonly lookback?: 'SEVEN_DAYS' | 'THIRTY_DAYS' | 'SIXTY_DAYS' };

/** Coverage target percent and baseline percentile per profile. A lower percentile means a more cautious baseline. */
export const PROFILE_TARGETS: Readonly<Record<CoverageProfile, { percent: number; baselinePercentile: number }>> = {
  conservative: { percent: 60, baselinePercentile: 10 },
  balanced: { percent: 75, baselinePercentile: 25 },
  aggressive: { percent: 90, baselinePercentile: 50 },
};

export interface TrancheConfig {
  /** Largest hourly commitment (USD/h) bought in one run. */
  readonly maxHourlyPerRun: number;
  /** Gap below this (USD/h) is not worth a purchase; the run is skipped. */
  readonly minHourlyIncrement: number;
  /** Fraction of the remaining gap bought per run (0 < x <= 1). 0.5 halves the gap each cycle. */
  readonly gapFraction: number;
  /** Total active + queued commitment (USD/h) for this plan type will never exceed this. */
  readonly hardCapTotalHourly: number;
  /** Days to wait after the last executed purchase of this plan type. */
  readonly coolingOffDays: number;
}

export interface PlanConfig {
  readonly planType: PlanType;
  readonly enabled: boolean;
  readonly termYears: 1 | 3;
  readonly paymentOption: PaymentOption;
  readonly currency: Currency;
  readonly target: CoverageTarget;
  readonly tranche: TrancheConfig;
  /**
   * Fallback discount (0..1) vs on-demand used to convert an on-demand gap into a commitment,
   * when no existing plan of this type reports realized savings.
   */
  readonly assumedDiscount: number;
}

export interface GuardrailConfig {
  /** Days of daily history used to build the baseline. */
  readonly baselineLookbackDays: number;
  /** Days that count as "recent" and are compared with the baseline. */
  readonly recentDays: number;
  /** Percentile (0..100) of baseline daily spend used as the baseline value. */
  readonly baselinePercentile: number;
  /** Defer when recent mean / baseline median exceeds this ratio (spike). */
  readonly maxSpikeRatio: number;
  /** Block when recent mean falls below baseline median by more than this fraction (drop). */
  readonly maxDropFraction: number;
  /** Block when existing Savings Plans utilization (percent) is below this floor. */
  readonly minUtilizationPercent: number;
  /** Minimum days of data needed before any purchase. */
  readonly minDataDays: number;
}

/** `stage`: keep the intent in DynamoDB and buy after the window. `aws-queue`: queue it in AWS with `purchaseTime`. */
export type ReviewMode = 'stage' | 'aws-queue';

export interface ReviewConfig {
  readonly mode: ReviewMode;
  /** Hours operators have to cancel before execution. */
  readonly windowHours: number;
  /** Send a reminder when execution is less than this many hours away. */
  readonly reminderHours: number;
}

export type NotificationEvent =
  | 'INTENT_QUEUED'
  | 'EXECUTION_REMINDER'
  | 'PURCHASE_EXECUTED'
  | 'INTENT_CANCELLED'
  | 'GUARDRAIL_HOLD'
  | 'ERROR'
  | 'REPORT';
export const NOTIFICATION_EVENTS: readonly NotificationEvent[] = [
  'INTENT_QUEUED',
  'EXECUTION_REMINDER',
  'PURCHASE_EXECUTED',
  'INTENT_CANCELLED',
  'GUARDRAIL_HOLD',
  'ERROR',
  'REPORT',
];

export interface ChannelRuntimeConfig {
  readonly enabled: boolean;
  readonly events: readonly NotificationEvent[];
  /** Secrets Manager ARN for webhook channels (Slack, Teams). */
  readonly secretArn?: string;
}

export interface RuntimeConfig {
  readonly plans: readonly PlanConfig[];
  readonly guardrails: GuardrailConfig;
  readonly review: ReviewConfig;
  /** When false, intents are queued and reported but never purchased (dry run). */
  readonly purchaseEnabled: boolean;
  /** Restrict Cost Explorer queries to these linked accounts (Organizations). Empty = whole payer scope. */
  readonly linkedAccountIds: readonly string[];
  readonly reportLookbackDays: number;
  readonly notifications: {
    readonly email: ChannelRuntimeConfig;
    readonly slack: ChannelRuntimeConfig;
    readonly teams: ChannelRuntimeConfig;
  };
  /** Tag applied to every plan this app buys; IAM delete/tag rights are scoped to it. */
  readonly managedTag: { readonly key: string; readonly value: string };
}

/** Term length in seconds, as `durationSeconds` in `DescribeSavingsPlansOfferings`. */
export const termSeconds = (years: 1 | 3): number => years * 365 * 24 * 3600;
