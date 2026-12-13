import { PurchaseIntent } from '../../src/core/review-window';
import { resolveRuntimeConfig } from '../../lib/config/props';

jest.mock('../../src/clients/state');
jest.mock('../../src/clients/notify', () => ({ notify: jest.fn(async () => undefined) }));
jest.mock('../../src/clients/costexplorer', () => ({ getDailyCoverage: jest.fn(async () => ({ Compute: [] })), lastDays: () => ({ Start: '2026-11-01', End: '2026-12-01' }) }));
jest.mock('../../src/lambda/assess', () => ({ assessPlan: jest.fn(async () => ({ guardrails: { allow: true, reasons: [] } })) }));
jest.mock('../../src/clients/aws', () => ({ sp: { send: jest.fn(async () => ({ savingsPlans: [{ state: 'queued' }] })) } }));
jest.mock('../../src/clients/savingsplans', () => ({
  createSavingsPlan: jest.fn(async () => 'sp-new'),
  deleteQueuedSavingsPlan: jest.fn(async () => undefined),
  findPlanForIntent: jest.fn(async () => undefined),
  listCurrentPlans: jest.fn(async () => []),
  isDefiniteRejection: jest.requireActual('../../src/clients/savingsplans').isDefiniteRejection,
}));

import * as state from '../../src/clients/state';
import * as sps from '../../src/clients/savingsplans';
import { assessPlan } from '../../src/lambda/assess';
import { handler } from '../../src/lambda/executor';

const st = state as jest.Mocked<typeof state>;
const created = new Date(Date.now() - 80 * 3_600_000); // deadline (72h) already passed
const base: PurchaseIntent = {
  intentId: '00000000-0000-0000-0000-000000000001',
  planType: 'Compute',
  status: 'PENDING_REVIEW',
  reviewMode: 'stage',
  hourlyCommitment: 1,
  offeringId: 'off',
  termYears: 1,
  paymentOption: 'No Upfront',
  currency: 'USD',
  rationale: 'r',
  createdAt: created.toISOString(),
  reviewDeadline: new Date(created.getTime() + 72 * 3_600_000).toISOString(),
  clientToken: 'tok',
  notifiedAt: created.toISOString(),
};

async function run(intent: PurchaseIntent, props: Parameters<typeof resolveRuntimeConfig>[0]) {
  process.env.CONFIG = JSON.stringify(resolveRuntimeConfig(props));
  st.listIntentsByStatus.mockImplementation(async (s) => (s === 'PENDING_REVIEW' ? [intent] : []));
  st.transitionIntent.mockResolvedValue(true);
  return handler({}) as Promise<Record<string, string>>;
}

beforeEach(() => jest.clearAllMocks());

describe('executor', () => {
  it('buys a reviewed, notified stage intent once, with its clientToken', async () => {
    const r = await run(base, { purchaseEnabled: true });
    expect(r[base.intentId]).toBe('EXECUTED');
    expect(sps.createSavingsPlan).toHaveBeenCalledTimes(1);
    expect(sps.createSavingsPlan).toHaveBeenCalledWith(expect.objectContaining({ clientToken: 'tok', hourly: 1 }));
  });

  it('never buys in dry run', async () => {
    const r = await run(base, { purchaseEnabled: false });
    expect(r[base.intentId]).toBe('SKIPPED');
    expect(sps.createSavingsPlan).not.toHaveBeenCalled();
  });

  it('never buys an intent nobody was notified about', async () => {
    const r = await run({ ...base, notifiedAt: undefined }, { purchaseEnabled: true });
    expect(r[base.intentId]).toBe('SKIPPED');
    expect(sps.createSavingsPlan).not.toHaveBeenCalled();
  });

  it('skips when guardrails fail on fresh data', async () => {
    (assessPlan as jest.Mock).mockResolvedValueOnce({ guardrails: { allow: false, reasons: ['Usage drop'] } });
    const r = await run(base, { purchaseEnabled: true });
    expect(r[base.intentId]).toBe('SKIPPED');
    expect(sps.createSavingsPlan).not.toHaveBeenCalled();
  });

  it('does not buy when the intent was cancelled concurrently', async () => {
    process.env.CONFIG = JSON.stringify(resolveRuntimeConfig({ purchaseEnabled: true }));
    st.listIntentsByStatus.mockImplementation(async (s) => (s === 'PENDING_REVIEW' ? [base] : []));
    st.transitionIntent.mockResolvedValue(false);
    expect(((await handler({})) as Record<string, string>)[base.intentId]).toBe('CHANGED_CONCURRENTLY');
    expect(sps.createSavingsPlan).not.toHaveBeenCalled();
  });

  it('leaves the intent EXECUTING (not FAILED) on an ambiguous error', async () => {
    (sps.createSavingsPlan as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { name: 'TimeoutError' }));
    const r = await run(base, { purchaseEnabled: true });
    expect(r[base.intentId]).toBe('RETRY');
    expect(st.transitionIntent).not.toHaveBeenCalledWith(base.intentId, 'EXECUTING', 'FAILED', expect.anything());
  });

  it('marks FAILED on a definite rejection', async () => {
    (sps.createSavingsPlan as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('bad'), { name: 'ValidationException' }));
    const r = await run(base, { purchaseEnabled: true });
    expect(r[base.intentId]).toBe('FAILED');
  });

  it('aws-queue kill switch: deletes the queued plan when purchasing is disabled', async () => {
    const future = new Date(Date.now() + 10 * 3_600_000).toISOString();
    const r = await run({ ...base, reviewMode: 'aws-queue', queuedSavingsPlanId: 'sp-q', reviewDeadline: future }, { purchaseEnabled: false });
    expect(r[base.intentId]).toBe('SKIPPED');
    expect(sps.deleteQueuedSavingsPlan).toHaveBeenCalledWith('sp-q');
  });

  it('aws-queue: recovers a lost plan ID by tag and deletes it on a guardrail hold', async () => {
    (sps.findPlanForIntent as jest.Mock).mockResolvedValueOnce({ savingsPlanId: 'sp-tagged' });
    (assessPlan as jest.Mock).mockResolvedValueOnce({ guardrails: { allow: false, reasons: ['Usage spike'] } });
    const soon = new Date(Date.now() + 3 * 3_600_000).toISOString();
    const r = await run({ ...base, reviewMode: 'aws-queue', reviewDeadline: soon }, { purchaseEnabled: true, review: { mode: 'aws-queue' } });
    expect(r[base.intentId]).toBe('SKIPPED');
    expect(sps.deleteQueuedSavingsPlan).toHaveBeenCalledWith('sp-tagged');
  });
});
