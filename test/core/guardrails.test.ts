import { evaluateGuardrails } from '../../src/core/guardrails';
import { GuardrailConfig } from '../../src/core/config';

const cfg: GuardrailConfig = {
  baselineLookbackDays: 30,
  recentDays: 7,
  baselinePercentile: 25,
  maxSpikeRatio: 1.3,
  maxDropFraction: 0.25,
  minUtilizationPercent: 90,
  minDataDays: 30,
};
const series = (baseline: number, recent: number) =>
  [...Array(30).fill(baseline), ...Array(7).fill(recent)].map((v, i) => ({ date: `d${i}`, eligibleSpend: v }));

describe('evaluateGuardrails', () => {
  it('allows steady usage with healthy utilization', () => {
    const r = evaluateGuardrails({ history: series(100, 105), utilizationPercent: 98 }, cfg);
    expect(r.allow).toBe(true);
    expect(r.reasons).toEqual([]);
  });

  it('defers during a usage spike', () => {
    const r = evaluateGuardrails({ history: series(100, 150) }, cfg);
    expect(r.allow).toBe(false);
    expect(r.reasons.join()).toMatch(/Usage spike.*1\.50x/);
  });

  it('blocks after a sudden drop', () => {
    const r = evaluateGuardrails({ history: series(100, 60) }, cfg);
    expect(r.allow).toBe(false);
    expect(r.reasons.join()).toMatch(/Usage drop.*40\.0%/);
  });

  it('blocks when utilization is below the floor', () => {
    const r = evaluateGuardrails({ history: series(100, 100), utilizationPercent: 80 }, cfg);
    expect(r.allow).toBe(false);
    expect(r.reasons.join()).toMatch(/utilization 80\.0%/);
  });

  it('ignores utilization when there are no plans', () => {
    expect(evaluateGuardrails({ history: series(100, 100) }, cfg).allow).toBe(true);
  });

  it('blocks with too little data or no usage', () => {
    expect(evaluateGuardrails({ history: series(100, 100).slice(-10) }, cfg).reasons.join()).toMatch(/day\(s\) of usage data/);
    expect(evaluateGuardrails({ history: series(0, 0) }, cfg).reasons.join()).toMatch(/No eligible usage/);
  });

  it('keeps the spike out of its own baseline', () => {
    const r = evaluateGuardrails({ history: series(100, 1000) }, cfg);
    expect(r.metrics.baselineMedian).toBe(100);
  });
});
