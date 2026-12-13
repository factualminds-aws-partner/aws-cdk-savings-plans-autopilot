import { GuardrailConfig } from './config';
import { mean, percentile } from './stats';

export interface DailySpend {
  /** ISO date (YYYY-MM-DD). */
  readonly date: string;
  /** Savings-Plans-eligible spend that day, on-demand equivalent (covered + uncovered). */
  readonly eligibleSpend: number;
}

export interface GuardrailInput {
  /** Daily eligible spend, oldest first, ending with the most recent complete day. */
  readonly history: readonly DailySpend[];
  /** Utilization percent of existing plans of this type, or undefined when there are none. */
  readonly utilizationPercent?: number;
}

export interface GuardrailResult {
  readonly allow: boolean;
  /** Human-readable reasons the purchase was blocked or deferred. Empty when allowed. */
  readonly reasons: string[];
  readonly metrics: {
    readonly baselineMedian: number;
    readonly baselinePercentileValue: number;
    readonly recentMean: number;
    readonly spikeRatio: number;
    readonly dropFraction: number;
    readonly utilizationPercent?: number;
  };
}

/**
 * Deterministic checks run before queuing and again before executing a purchase.
 * The baseline is the history before the recent window, so a spike or drop does not pollute its own baseline.
 */
export function evaluateGuardrails(input: GuardrailInput, cfg: GuardrailConfig): GuardrailResult {
  const reasons: string[] = [];
  const days = input.history.map((d) => d.eligibleSpend);
  const recent = days.slice(-cfg.recentDays);
  const baseline = days.slice(-(cfg.baselineLookbackDays + cfg.recentDays), -cfg.recentDays);

  const baselineMedian = percentile(baseline, 50);
  const baselinePercentileValue = percentile(baseline, cfg.baselinePercentile);
  const recentMean = mean(recent);
  const spikeRatio = baselineMedian > 0 ? recentMean / baselineMedian : 0;
  const dropFraction = baselineMedian > 0 ? Math.max(0, 1 - recentMean / baselineMedian) : 0;

  if (days.length < cfg.minDataDays) {
    reasons.push(`Only ${days.length} day(s) of usage data; at least ${cfg.minDataDays} are required.`);
  }
  if (baselineMedian <= 0) {
    reasons.push('No eligible usage in the baseline window; nothing to commit against.');
  }
  if (baselineMedian > 0 && spikeRatio > cfg.maxSpikeRatio) {
    reasons.push(
      `Usage spike: last ${recent.length}-day mean $${recentMean.toFixed(2)}/day is ${spikeRatio.toFixed(2)}x ` +
        `the baseline median $${baselineMedian.toFixed(2)}/day (limit ${cfg.maxSpikeRatio}x). Deferring until usage settles.`,
    );
  }
  if (baselineMedian > 0 && dropFraction > cfg.maxDropFraction) {
    reasons.push(
      `Usage drop: last ${recent.length}-day mean $${recentMean.toFixed(2)}/day is ${(dropFraction * 100).toFixed(1)}% ` +
        `below the baseline median $${baselineMedian.toFixed(2)}/day (limit ${(cfg.maxDropFraction * 100).toFixed(0)}%).`,
    );
  }
  if (input.utilizationPercent !== undefined && input.utilizationPercent < cfg.minUtilizationPercent) {
    reasons.push(
      `Existing Savings Plans utilization ${input.utilizationPercent.toFixed(1)}% is below the ` +
        `${cfg.minUtilizationPercent}% safety floor; buying more would add waste.`,
    );
  }

  return {
    allow: reasons.length === 0,
    reasons,
    metrics: {
      baselineMedian,
      baselinePercentileValue,
      recentMean,
      spikeRatio,
      dropFraction,
      utilizationPercent: input.utilizationPercent,
    },
  };
}
