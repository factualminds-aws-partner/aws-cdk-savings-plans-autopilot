import { resolveRuntimeConfig } from '../lib/config/props';

describe('resolveRuntimeConfig', () => {
  it('applies safe defaults', () => {
    const cfg = resolveRuntimeConfig({});
    expect(cfg.purchaseEnabled).toBe(false);
    expect(cfg.plans.filter((p) => p.enabled).map((p) => p.planType)).toEqual(['Compute']);
    expect(cfg.review).toEqual({ mode: 'stage', windowHours: 72, reminderHours: 24 });
    expect(cfg.notifications.email.enabled).toBe(false);
  });

  it('merges partial tranche settings with defaults', () => {
    const cfg = resolveRuntimeConfig({ plans: { Compute: { tranche: { maxHourlyPerRun: 3 } } } });
    expect(cfg.plans[0].tranche).toMatchObject({ maxHourlyPerRun: 3, minHourlyIncrement: 0.1, hardCapTotalHourly: 50 });
  });

  it.each([
    [{ plans: { Compute: { enabled: false } } }, /at least one plan type/],
    [{ plans: { Database: { enabled: true, termYears: 3 as const } } }, /Database Savings Plans are offered only as 1 year, No Upfront/],
    [{ plans: { Compute: { target: { mode: 'fixed' as const, percent: 150 } } } }, /target.percent/],
    [{ plans: { Compute: { tranche: { gapFraction: 0 } } } }, /gapFraction/],
    [{ plans: { Compute: { tranche: { maxHourlyPerRun: 100 } } } }, /hardCapTotalHourly must be >= maxHourlyPerRun/],
    [{ guardrails: { maxSpikeRatio: 0.9 } }, /maxSpikeRatio/],
    [{ review: { windowHours: 10, reminderHours: 12 } }, /reminderHours/],
    [{ linkedAccountIds: ['123'] }, /12-digit/],
    [{ review: { mode: 'aws-queue' as const, reminderHours: 0 } }, /at least 2 in 'aws-queue'/],
    [{ notifications: { email: { addresses: ['nope'] } } }, /not an email/],
    [{ schedules: { analysis: { expression: '0 8 * * *' } } }, /cron\(\.\.\.\)/],
    [{ managementAccountAccess: { roleArn: 'role/x' } }, /IAM role ARN/],
  ])('rejects invalid config %#', (props, message) => {
    expect(() => resolveRuntimeConfig(props)).toThrow(message);
  });

  it('reports every problem at once', () => {
    expect(() => resolveRuntimeConfig({ guardrails: { maxSpikeRatio: 0.5, maxDropFraction: 2 } })).toThrow(/maxSpikeRatio[\s\S]*maxDropFraction/);
  });
});
