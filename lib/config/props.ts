import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import {
  CoverageTarget,
  Currency,
  GuardrailConfig,
  NOTIFICATION_EVENTS,
  NotificationEvent,
  PaymentOption,
  PLAN_TYPES,
  PlanConfig,
  PlanType,
  ReviewConfig,
  RuntimeConfig,
  TrancheConfig,
} from '../../src/core/config';

export * from '../../src/core/config';

export interface PlanProps {
  /** @default true for Compute, false for Database and SageMaker */
  readonly enabled?: boolean;
  /** @default 1. Database Savings Plans only offer 1 year. */
  readonly termYears?: 1 | 3;
  /** @default 'No Upfront'. Database Savings Plans only offer No Upfront. */
  readonly paymentOption?: PaymentOption;
  /** @default 'USD' */
  readonly currency?: Currency;
  /** @default { mode: 'profile', profile: 'balanced' } */
  readonly target?: CoverageTarget;
  readonly tranche?: Partial<TrancheConfig>;
  /** @default 0.25 Compute, 0.2 Database, 0.25 SageMaker */
  readonly assumedDiscount?: number;
}

export interface ScheduleProps {
  /** EventBridge Scheduler expression: `cron(...)`, `rate(...)` or `at(...)`. */
  readonly expression: string;
  /** IANA time zone for cron expressions. @default 'UTC' */
  readonly timeZone?: string;
  /** @default true */
  readonly enabled?: boolean;
}

export interface WebhookChannelProps {
  /** @default true when `secret` is set */
  readonly enabled?: boolean;
  /** Secret holding the webhook URL, as a plain string or JSON `{ "url": "https://..." }`. */
  readonly secret: secretsmanager.ISecret;
  /** @default all events */
  readonly events?: NotificationEvent[];
}

export interface EmailChannelProps {
  /** @default true when `addresses` is non-empty */
  readonly enabled?: boolean;
  readonly addresses: string[];
  /** @default all events */
  readonly events?: NotificationEvent[];
}

export interface ManagementAccountAccessProps {
  /** Role in the management (payer) account the functions assume for Cost Explorer and Savings Plans calls. */
  readonly roleArn: string;
  /** External ID required by that role's trust policy. */
  readonly externalId?: string;
}

export interface SavingsPlansAutopilotProps {
  /** Per plan type settings. Unlisted types keep their defaults (only Compute enabled). */
  readonly plans?: Partial<Record<PlanType, PlanProps>>;
  readonly guardrails?: Partial<GuardrailConfig>;
  readonly review?: Partial<ReviewConfig>;
  /**
   * Master switch for buying. While false, intents are analyzed, queued, reported and notified, but never purchased.
   * @default false
   */
  readonly purchaseEnabled?: boolean;
  /** Analyze only these linked accounts (Organizations). @default all accounts visible to the caller */
  readonly linkedAccountIds?: string[];
  /** @default 30 */
  readonly reportLookbackDays?: number;
  readonly schedules?: {
    /** @default cron(0 8 1,15 * ? *) — 1st and 15th of the month, 08:00 */
    readonly analysis?: ScheduleProps;
    /** @default rate(1 hour) */
    readonly execution?: ScheduleProps;
    /** @default cron(0 9 ? * MON *) — Mondays 09:00 */
    readonly reporting?: ScheduleProps;
  };
  readonly notifications?: {
    readonly email?: EmailChannelProps;
    readonly slack?: WebhookChannelProps;
    readonly teams?: WebhookChannelProps;
  };
  /** Run Cost Explorer / Savings Plans calls through a role in the management account. */
  readonly managementAccountAccess?: ManagementAccountAccessProps;
  /** Tag put on every plan bought; IAM tag/delete rights are limited to it. @default { key: 'ManagedBy', value: 'sp-autopilot' } */
  readonly managedTag?: { key: string; value: string };
  /** @default a new customer managed key with rotation */
  readonly encryptionKey?: kms.IKey;
  /** @default ONE_YEAR */
  readonly logRetention?: logs.RetentionDays;
  /** Days report snapshots are kept in S3. @default 730 */
  readonly reportRetentionDays?: number;
  /** Removal policy for the table, bucket and key. @default RETAIN */
  readonly removalPolicy?: RemovalPolicy;
  /** Lambda timeout. @default 5 minutes */
  readonly functionTimeout?: Duration;
}

const PLAN_DEFAULTS: Record<PlanType, Omit<PlanConfig, 'planType'>> = {
  Compute: {
    enabled: true,
    termYears: 1,
    paymentOption: 'No Upfront',
    currency: 'USD',
    target: { mode: 'profile', profile: 'balanced' },
    tranche: { maxHourlyPerRun: 5, minHourlyIncrement: 0.1, gapFraction: 0.5, hardCapTotalHourly: 50, coolingOffDays: 14 },
    assumedDiscount: 0.25,
  },
  Database: {
    enabled: false,
    termYears: 1,
    paymentOption: 'No Upfront',
    currency: 'USD',
    target: { mode: 'profile', profile: 'conservative' },
    tranche: { maxHourlyPerRun: 2, minHourlyIncrement: 0.05, gapFraction: 0.5, hardCapTotalHourly: 20, coolingOffDays: 14 },
    assumedDiscount: 0.2,
  },
  SageMaker: {
    enabled: false,
    termYears: 1,
    paymentOption: 'No Upfront',
    currency: 'USD',
    target: { mode: 'profile', profile: 'conservative' },
    tranche: { maxHourlyPerRun: 2, minHourlyIncrement: 0.05, gapFraction: 0.5, hardCapTotalHourly: 20, coolingOffDays: 14 },
    assumedDiscount: 0.25,
  },
};

export const DEFAULT_GUARDRAILS: GuardrailConfig = {
  baselineLookbackDays: 60,
  recentDays: 7,
  baselinePercentile: 25,
  maxSpikeRatio: 1.3,
  maxDropFraction: 0.25,
  minUtilizationPercent: 90,
  minDataDays: 30,
};

export const DEFAULT_REVIEW: ReviewConfig = { mode: 'stage', windowHours: 72, reminderHours: 24 };

export const DEFAULT_SCHEDULES = {
  analysis: { expression: 'cron(0 8 1,15 * ? *)', timeZone: 'UTC', enabled: true },
  execution: { expression: 'rate(1 hour)', timeZone: 'UTC', enabled: true },
  reporting: { expression: 'cron(0 9 ? * MON *)', timeZone: 'UTC', enabled: true },
} as const;

/**
 * Merges props with defaults and validates them. Throws one error listing every problem,
 * so `cdk synth` fails before anything is deployed.
 * Secret ARNs are passed in separately because they are deploy-time tokens.
 */
export function resolveRuntimeConfig(
  props: SavingsPlansAutopilotProps,
  secretArns: { slack?: string; teams?: string } = {},
): RuntimeConfig {
  const plans: PlanConfig[] = PLAN_TYPES.map((planType) => {
    const d = PLAN_DEFAULTS[planType];
    const p = props.plans?.[planType] ?? {};
    return {
      planType,
      enabled: p.enabled ?? d.enabled,
      termYears: p.termYears ?? d.termYears,
      paymentOption: p.paymentOption ?? d.paymentOption,
      currency: p.currency ?? d.currency,
      target: p.target ?? d.target,
      tranche: { ...d.tranche, ...p.tranche },
      assumedDiscount: p.assumedDiscount ?? d.assumedDiscount,
    };
  });
  const n = props.notifications ?? {};
  const events = (e?: NotificationEvent[]) => e ?? [...NOTIFICATION_EVENTS];
  const cfg: RuntimeConfig = {
    plans,
    guardrails: { ...DEFAULT_GUARDRAILS, ...props.guardrails },
    review: { ...DEFAULT_REVIEW, ...props.review },
    purchaseEnabled: props.purchaseEnabled ?? false,
    linkedAccountIds: props.linkedAccountIds ?? [],
    reportLookbackDays: props.reportLookbackDays ?? 30,
    notifications: {
      email: { enabled: n.email ? n.email.enabled ?? n.email.addresses.length > 0 : false, events: events(n.email?.events) },
      slack: { enabled: n.slack ? n.slack.enabled ?? true : false, events: events(n.slack?.events), secretArn: secretArns.slack },
      teams: { enabled: n.teams ? n.teams.enabled ?? true : false, events: events(n.teams?.events), secretArn: secretArns.teams },
    },
    managedTag: props.managedTag ?? { key: 'ManagedBy', value: 'sp-autopilot' },
  };
  const errors = validate(cfg, props);
  if (errors.length) throw new Error(`Invalid SavingsPlansAutopilot configuration:\n- ${errors.join('\n- ')}`);
  return cfg;
}

const between = (v: number, lo: number, hi: number) => Number.isFinite(v) && v >= lo && v <= hi;

export function validate(cfg: RuntimeConfig, props: SavingsPlansAutopilotProps = {}): string[] {
  const errors: string[] = [];
  const enabled = cfg.plans.filter((p) => p.enabled);
  if (enabled.length === 0) errors.push('Enable at least one plan type.');

  for (const p of cfg.plans) {
    const at = `plans.${p.planType}`;
    if (![1, 3].includes(p.termYears)) errors.push(`${at}.termYears must be 1 or 3.`);
    if (p.planType === 'Database' && (p.termYears !== 1 || p.paymentOption !== 'No Upfront')) {
      errors.push(`${at}: Database Savings Plans are offered only as 1 year, No Upfront.`);
    }
    if (p.target.mode === 'fixed' && !between(p.target.percent, 1, 100)) errors.push(`${at}.target.percent must be 1..100.`);
    const t = p.tranche;
    if (!(t.gapFraction > 0 && t.gapFraction <= 1)) errors.push(`${at}.tranche.gapFraction must be in (0, 1].`);
    if (!(t.minHourlyIncrement >= 0.001)) errors.push(`${at}.tranche.minHourlyIncrement must be at least 0.001.`);
    if (!(t.maxHourlyPerRun >= t.minHourlyIncrement)) errors.push(`${at}.tranche.maxHourlyPerRun must be >= minHourlyIncrement.`);
    if (!(t.hardCapTotalHourly >= t.maxHourlyPerRun)) errors.push(`${at}.tranche.hardCapTotalHourly must be >= maxHourlyPerRun.`);
    if (!between(t.coolingOffDays, 0, 365)) errors.push(`${at}.tranche.coolingOffDays must be 0..365.`);
    if (!(p.assumedDiscount > 0 && p.assumedDiscount < 0.9)) errors.push(`${at}.assumedDiscount must be in (0, 0.9).`);
  }

  const g = cfg.guardrails;
  if (!between(g.recentDays, 1, 30)) errors.push('guardrails.recentDays must be 1..30.');
  if (!between(g.baselineLookbackDays, 14, 365)) errors.push('guardrails.baselineLookbackDays must be 14..365.');
  if (g.baselineLookbackDays + g.recentDays > 395) errors.push('guardrails: baselineLookbackDays + recentDays must fit in Cost Explorer daily history (395 days).');
  if (!between(g.baselinePercentile, 0, 100)) errors.push('guardrails.baselinePercentile must be 0..100.');
  if (!(g.maxSpikeRatio > 1)) errors.push('guardrails.maxSpikeRatio must be > 1.');
  if (!(g.maxDropFraction > 0 && g.maxDropFraction < 1)) errors.push('guardrails.maxDropFraction must be in (0, 1).');
  if (!between(g.minUtilizationPercent, 0, 100)) errors.push('guardrails.minUtilizationPercent must be 0..100.');
  if (!between(g.minDataDays, 1, g.baselineLookbackDays + g.recentDays)) errors.push('guardrails.minDataDays must be 1..(baselineLookbackDays + recentDays).');

  const r = cfg.review;
  if (!['stage', 'aws-queue'].includes(r.mode)) errors.push("review.mode must be 'stage' or 'aws-queue'.");
  if (!between(r.windowHours, 1, 24 * 30)) errors.push('review.windowHours must be 1..720.');
  if (!(r.reminderHours >= 0 && r.reminderHours < r.windowHours)) errors.push('review.reminderHours must be >= 0 and < windowHours.');
  if (r.mode === 'aws-queue' && !(r.reminderHours >= 2)) {
    errors.push("review.reminderHours must be at least 2 in 'aws-queue' mode: guardrails are re-checked during that window before AWS buys.");
  }

  for (const id of cfg.linkedAccountIds) if (!/^\d{12}$/.test(id)) errors.push(`linkedAccountIds: '${id}' is not a 12-digit account ID.`);
  if (!between(cfg.reportLookbackDays, 1, 365)) errors.push('reportLookbackDays must be 1..365.');
  if (props.reportRetentionDays !== undefined && !between(props.reportRetentionDays, 1, 3650)) errors.push('reportRetentionDays must be 1..3650.');

  const email = props.notifications?.email;
  if (email) for (const a of email.addresses) if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a)) errors.push(`notifications.email: '${a}' is not an email address.`);
  for (const [name, c] of Object.entries(cfg.notifications)) {
    for (const e of c.events) if (!NOTIFICATION_EVENTS.includes(e)) errors.push(`notifications.${name}.events: unknown event '${e}'.`);
  }
  if (!/^[\w.:/=+\-@ ]{1,128}$/.test(cfg.managedTag.key) || !/^[\w.:/=+\-@ ]{0,256}$/.test(cfg.managedTag.value)) {
    errors.push('managedTag key/value contain characters AWS tags do not allow.');
  }
  for (const [name, s] of Object.entries(props.schedules ?? {})) {
    if (s && !/^(cron|rate|at)\(.+\)$/.test(s.expression)) errors.push(`schedules.${name}.expression must be cron(...), rate(...) or at(...).`);
  }
  if (props.managementAccountAccess && !/^arn:aws[\w-]*:iam::\d{12}:role\/.+/.test(props.managementAccountAccess.roleArn)) {
    errors.push('managementAccountAccess.roleArn must be an IAM role ARN.');
  }
  return errors;
}
