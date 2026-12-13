import { CoverageTarget, PROFILE_TARGETS } from './config';
import { percentile } from './stats';

export interface TargetInput {
  readonly target: CoverageTarget;
  /** Daily eligible spend (on-demand equivalent) over the baseline window. */
  readonly baselineDays: readonly number[];
  /** Percentile of `baselineDays` used by `fixed` targets (from the guardrail config). */
  readonly fixedPercentile: number;
  /** Discount vs on-demand (0..1) that a new plan of this type is expected to give. */
  readonly discount: number;
  /**
   * Mean daily spend already covered by any Savings Plan (on-demand equivalent) over the recent window.
   * Counting coverage from every plan type keeps EC2 Instance Savings Plans from being bought over.
   */
  readonly recentCoveredDaily: number;
  /** Commitment ($/h) of this type that recent coverage does not reflect yet: queued, or started inside the recent window. */
  readonly unreflectedHourly: number;
  /** Hourly commitment from the Cost Explorer recommendation, for `aws-recommendation` mode. */
  readonly recommendedHourly?: number;
}

export interface TargetResult {
  /** Target expressed as hourly commitment. */
  readonly targetHourly: number;
  readonly gapHourly: number;
  readonly explanation: string;
}

/**
 * Converts a coverage target into the hourly commitment still missing.
 * Coverage is measured in on-demand-equivalent dollars; commitment is priced at Savings Plans rates,
 * so on-demand gaps are scaled by (1 - discount).
 */
export function computeTarget(input: TargetInput): TargetResult {
  const { target, discount, unreflectedHourly } = input;
  if (target.mode === 'aws-recommendation') {
    // Cost Explorer accounts for active plans, not for queued or very recent ones.
    const rec = Math.max(0, input.recommendedHourly ?? 0);
    const gap = Math.max(0, rec - unreflectedHourly);
    return {
      targetHourly: rec,
      gapHourly: gap,
      explanation: `Cost Explorer recommends $${rec.toFixed(3)}/h; $${unreflectedHourly.toFixed(3)}/h is already queued or new => gap $${gap.toFixed(3)}/h.`,
    };
  }

  const { percent, baselinePercentile } =
    target.mode === 'fixed' ? { percent: target.percent, baselinePercentile: input.fixedPercentile } : PROFILE_TARGETS[target.profile];
  const baselineHourly = percentile(input.baselineDays, baselinePercentile) / 24;
  const targetOdHourly = baselineHourly * (percent / 100);
  const coveredOdHourly = input.recentCoveredDaily / 24;
  const targetHourly = targetOdHourly * (1 - discount);
  const gapHourly = Math.max(0, (targetOdHourly - coveredOdHourly) * (1 - discount) - unreflectedHourly);
  const label = target.mode === 'fixed' ? `fixed ${percent}% of p${baselinePercentile}` : `${target.profile} profile (${percent}% of p${baselinePercentile})`;
  return {
    targetHourly,
    gapHourly,
    explanation:
      `${label}: baseline $${baselineHourly.toFixed(3)}/h on-demand equivalent, target $${targetOdHourly.toFixed(3)}/h covered, ` +
      `currently $${coveredOdHourly.toFixed(3)}/h covered, $${unreflectedHourly.toFixed(3)}/h queued or new, ` +
      `${(discount * 100).toFixed(1)}% discount => gap $${gapHourly.toFixed(3)}/h commitment.`,
  };
}
