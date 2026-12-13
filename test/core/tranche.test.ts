import { sizeTranche } from '../../src/core/tranche';
import { TrancheConfig } from '../../src/core/config';

const cfg: TrancheConfig = { maxHourlyPerRun: 5, minHourlyIncrement: 0.1, gapFraction: 0.5, hardCapTotalHourly: 20, coolingOffDays: 14 };
const now = new Date('2026-12-01T00:00:00Z');

describe('sizeTranche', () => {
  it('buys a fraction of the gap', () => {
    expect(sizeTranche({ gapHourly: 4, currentHourly: 0, now }, cfg)).toMatchObject({ buy: true, hourly: 2 });
  });

  it('caps the tranche at maxHourlyPerRun', () => {
    const r = sizeTranche({ gapHourly: 40, currentHourly: 0, now }, cfg);
    expect(r).toMatchObject({ buy: true, hourly: 5 });
    expect(r.buy && r.explanation).toContain('per-run max');
  });

  it('never exceeds the hard cap', () => {
    expect(sizeTranche({ gapHourly: 10, currentHourly: 18.5, now }, cfg)).toMatchObject({ buy: true, hourly: 1.5 });
  });

  it('skips when the hard cap is reached', () => {
    const r = sizeTranche({ gapHourly: 10, currentHourly: 19.95, now }, cfg);
    expect(r.buy).toBe(false);
    expect(!r.buy && r.reason).toMatch(/Hard cap/);
  });

  it('skips a gap below the minimum increment', () => {
    expect(sizeTranche({ gapHourly: 0.05, currentHourly: 0, now }, cfg)).toMatchObject({ buy: false });
  });

  it('rounds a small fraction up to the minimum increment, but not above the gap', () => {
    expect(sizeTranche({ gapHourly: 0.15, currentHourly: 0, now }, cfg)).toMatchObject({ buy: true, hourly: 0.1 });
  });

  it('respects the cooling-off period', () => {
    const r = sizeTranche({ gapHourly: 4, currentHourly: 0, lastPurchaseAt: new Date('2026-11-25T00:00:00Z'), now }, cfg);
    expect(r.buy).toBe(false);
    expect(!r.buy && r.reason).toMatch(/Cooling-off/);
    expect(sizeTranche({ gapHourly: 4, currentHourly: 0, lastPurchaseAt: new Date('2026-11-10T00:00:00Z'), now }, cfg).buy).toBe(true);
  });

  it('rounds down to $0.001 granularity', () => {
    expect(sizeTranche({ gapHourly: 1.23456, currentHourly: 0, now }, { ...cfg, gapFraction: 1 })).toMatchObject({ hourly: 1.234 });
  });
});
