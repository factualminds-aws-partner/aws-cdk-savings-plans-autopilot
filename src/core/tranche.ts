import { TrancheConfig } from './config';
import { floorCommitment } from './stats';

export interface TrancheInput {
  readonly gapHourly: number;
  /** Hourly commitment already active, queued, or pending review for this plan type. */
  readonly currentHourly: number;
  /** When the last purchase of this plan type was executed (or queued in AWS), if ever. */
  readonly lastPurchaseAt?: Date;
  readonly now: Date;
}

export type TrancheResult =
  | { readonly buy: true; readonly hourly: number; readonly explanation: string }
  | { readonly buy: false; readonly reason: string };

const DAY_MS = 86_400_000;

/** Sizes the next purchase: a fraction of the gap, clamped by per-run, increment, cap and cooling-off limits. */
export function sizeTranche(input: TrancheInput, cfg: TrancheConfig): TrancheResult {
  const { gapHourly, currentHourly, lastPurchaseAt, now } = input;

  if (lastPurchaseAt) {
    const daysSince = (now.getTime() - lastPurchaseAt.getTime()) / DAY_MS;
    if (daysSince < cfg.coolingOffDays) {
      return {
        buy: false,
        reason: `Cooling-off: last purchase ${daysSince.toFixed(1)} day(s) ago; waiting ${cfg.coolingOffDays} day(s) between purchases.`,
      };
    }
  }
  if (gapHourly < cfg.minHourlyIncrement) {
    return {
      buy: false,
      reason: `Coverage gap $${gapHourly.toFixed(3)}/h is below the minimum increment $${cfg.minHourlyIncrement}/h.`,
    };
  }
  const capRoom = cfg.hardCapTotalHourly - currentHourly;
  if (capRoom < cfg.minHourlyIncrement) {
    return {
      buy: false,
      reason: `Hard cap reached: $${currentHourly.toFixed(3)}/h committed of $${cfg.hardCapTotalHourly}/h allowed.`,
    };
  }

  const fraction = gapHourly * cfg.gapFraction;
  // A small gap fraction is rounded up to the minimum increment, never above the gap itself.
  const raw = Math.min(Math.max(fraction, cfg.minHourlyIncrement), gapHourly, cfg.maxHourlyPerRun, capRoom);
  const hourly = floorCommitment(raw);
  if (hourly < cfg.minHourlyIncrement || hourly <= 0) {
    return { buy: false, reason: `Tranche $${hourly.toFixed(3)}/h is below the minimum increment $${cfg.minHourlyIncrement}/h.` };
  }

  const limits: string[] = [];
  if (raw === cfg.maxHourlyPerRun) limits.push(`per-run max $${cfg.maxHourlyPerRun}/h`);
  if (raw === capRoom) limits.push(`hard cap $${cfg.hardCapTotalHourly}/h`);
  return {
    buy: true,
    hourly,
    explanation:
      `Buying $${hourly.toFixed(3)}/h of a $${gapHourly.toFixed(3)}/h gap (${(cfg.gapFraction * 100).toFixed(0)}% per run` +
      `${limits.length ? `, limited by ${limits.join(' and ')}` : ''}).`,
  };
}
