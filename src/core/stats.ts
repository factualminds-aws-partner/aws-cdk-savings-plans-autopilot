/** Linear-interpolated percentile (0..100) of a numeric series. Returns 0 for an empty series. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (Math.min(Math.max(p, 0), 100) / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

export function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((s, v) => s + v, 0) / values.length;
}

/** Round down to the $0.001/h granularity `CreateSavingsPlan` accepts, so a tranche never exceeds its bound. */
export const floorCommitment = (hourly: number): number => Math.floor(hourly * 1000 + 1e-9) / 1000;
