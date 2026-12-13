import { computeTarget } from '../../src/core/coverage-target';
import { percentile } from '../../src/core/stats';

const days = Array.from({ length: 10 }, (_, i) => (i + 1) * 24); // $1..$10 per hour
const base = { baselineDays: days, fixedPercentile: 50, discount: 0.2, recentCoveredDaily: 0, unreflectedHourly: 0 };

describe('percentile', () => {
  it('interpolates', () => {
    expect(percentile([1, 2, 3, 4], 50)).toBe(2.5);
    expect(percentile([], 50)).toBe(0);
    expect(percentile([5], 90)).toBe(5);
  });
});

describe('computeTarget', () => {
  it('fixed target: gap is uncovered target spend at Savings Plans rates', () => {
    // p50 = $5.5/h; 50% => $2.75/h covered target; $1/h covered now => $1.75 OD gap x 0.8 = 1.4
    const r = computeTarget({ ...base, target: { mode: 'fixed', percent: 50 }, recentCoveredDaily: 24 });
    expect(r.targetHourly).toBeCloseTo(2.2);
    expect(r.gapHourly).toBeCloseTo(1.4);
  });

  it('subtracts commitment that coverage does not reflect yet', () => {
    const r = computeTarget({ ...base, target: { mode: 'fixed', percent: 50 }, recentCoveredDaily: 24, unreflectedHourly: 1 });
    expect(r.gapHourly).toBeCloseTo(0.4);
  });

  it('counts coverage from other plan types (e.g. EC2 Instance SPs)', () => {
    const r = computeTarget({ ...base, target: { mode: 'fixed', percent: 50 }, recentCoveredDaily: 3 * 24 });
    expect(r.gapHourly).toBe(0);
  });

  it('profile target uses its own percentile', () => {
    const r = computeTarget({ ...base, target: { mode: 'profile', profile: 'conservative' }, fixedPercentile: 99, discount: 0 });
    // p10 = 1.9/h; 60% => 1.14
    expect(r.targetHourly).toBeCloseTo(1.14);
    expect(r.gapHourly).toBeCloseTo(1.14);
  });

  it('aws-recommendation subtracts queued or new commitment', () => {
    const r = computeTarget({ ...base, target: { mode: 'aws-recommendation' }, recommendedHourly: 1.5, unreflectedHourly: 0.5 });
    expect(r).toMatchObject({ gapHourly: 1, targetHourly: 1.5 });
  });
});
