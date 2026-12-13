import { ReviewConfig } from './config';

export type IntentStatus =
  | 'PENDING_REVIEW'
  | 'EXECUTING'
  | 'EXECUTED'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'SKIPPED'
  | 'FAILED';

/** A purchase intent, as stored in DynamoDB. */
export interface PurchaseIntent {
  readonly intentId: string;
  readonly planType: string;
  readonly status: IntentStatus;
  readonly hourlyCommitment: number;
  readonly upfrontPaymentAmount?: string;
  readonly offeringId: string;
  readonly offeringDescription?: string;
  readonly termYears: number;
  readonly paymentOption: string;
  readonly currency: string;
  readonly rationale: string;
  readonly createdAt: string;
  readonly reviewDeadline: string;
  /** Idempotency key passed to `CreateSavingsPlan`. */
  readonly clientToken: string;
  /** Review mode at creation. Governs this intent even if the stack's mode changes later. */
  readonly reviewMode: 'stage' | 'aws-queue';
  /** `aws-queue` intents: ID of the plan queued in AWS with `purchaseTime` (recovered by tag if the write was lost). */
  readonly queuedSavingsPlanId?: string;
  /** When the INTENT_QUEUED notification was delivered. An intent nobody was told about is never executed. */
  readonly notifiedAt?: string;
  readonly reminderSent?: boolean;
  readonly savingsPlanId?: string;
  readonly cancelledBy?: string;
  readonly cancelReason?: string;
  readonly error?: string;
  /** Set once a cancellation has been fully handled (queued plan deleted, stakeholders notified). */
  readonly cancelProcessedAt?: string;
}

/** Intents not executed within this many hours after their deadline expire instead of executing late. */
export const MAX_EXECUTION_DELAY_HOURS = 48;
const HOUR_MS = 3_600_000;

export const reviewDeadline = (createdAt: Date, cfg: ReviewConfig): Date =>
  new Date(createdAt.getTime() + cfg.windowHours * HOUR_MS);

export type ReviewAction = 'WAIT' | 'REMIND' | 'EXECUTE' | 'EXPIRE' | 'NONE';

/**
 * What the executor should do with an intent now.
 * For `aws-queue` intents AWS performs the purchase at `purchaseTime`, so EXECUTE means "confirm and record".
 */
export function decideReviewAction(intent: PurchaseIntent, now: Date, cfg: ReviewConfig): ReviewAction {
  if (intent.status !== 'PENDING_REVIEW') return 'NONE';
  const deadline = new Date(intent.reviewDeadline).getTime();
  const t = now.getTime();
  if (t >= deadline + MAX_EXECUTION_DELAY_HOURS * HOUR_MS && intent.reviewMode === 'stage') return 'EXPIRE';
  if (t >= deadline) return 'EXECUTE';
  if (!intent.reminderSent && deadline - t <= cfg.reminderHours * HOUR_MS) return 'REMIND';
  return 'WAIT';
}
