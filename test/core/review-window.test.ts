import { decideReviewAction, MAX_EXECUTION_DELAY_HOURS, PurchaseIntent, reviewDeadline } from '../../src/core/review-window';
import { ReviewConfig } from '../../src/core/config';

const cfg: ReviewConfig = { mode: 'stage', windowHours: 72, reminderHours: 24 };
const created = new Date('2026-12-01T00:00:00Z');
const intent: PurchaseIntent = {
  intentId: 'i',
  planType: 'Compute',
  status: 'PENDING_REVIEW',
  hourlyCommitment: 1,
  offeringId: 'o',
  termYears: 1,
  paymentOption: 'No Upfront',
  currency: 'USD',
  rationale: 'r',
  createdAt: created.toISOString(),
  reviewDeadline: reviewDeadline(created, cfg).toISOString(),
  clientToken: 't',
  reviewMode: 'stage',
};
const at = (h: number) => new Date(created.getTime() + h * 3_600_000);

describe('decideReviewAction', () => {
  it('waits, reminds, then executes', () => {
    expect(decideReviewAction(intent, at(1), cfg)).toBe('WAIT');
    expect(decideReviewAction(intent, at(50), cfg)).toBe('REMIND');
    expect(decideReviewAction({ ...intent, reminderSent: true }, at(50), cfg)).toBe('WAIT');
    expect(decideReviewAction(intent, at(72), cfg)).toBe('EXECUTE');
  });

  it('never acts on cancelled or finished intents', () => {
    for (const status of ['CANCELLED', 'EXECUTED', 'EXECUTING', 'SKIPPED'] as const) {
      expect(decideReviewAction({ ...intent, status }, at(100), cfg)).toBe('NONE');
    }
  });

  it('expires stale staged intents instead of buying late', () => {
    expect(decideReviewAction(intent, at(72 + MAX_EXECUTION_DELAY_HOURS), cfg)).toBe('EXPIRE');
    // In aws-queue mode AWS already bought it; the executor must still record the outcome.
    expect(decideReviewAction({ ...intent, reviewMode: 'aws-queue' }, at(72 + MAX_EXECUTION_DELAY_HOURS), cfg)).toBe('EXECUTE');
  });
});
