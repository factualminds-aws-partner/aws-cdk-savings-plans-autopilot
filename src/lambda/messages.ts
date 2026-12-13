import { RuntimeConfig } from '../core/config';
import { PurchaseIntent } from '../core/review-window';
import { notify } from '../clients/notify';

/** INTENT_QUEUED notification; sent by the analyzer and retried by the executor until delivered. */
export async function notifyQueued(cfg: RuntimeConfig, intent: PurchaseIntent): Promise<void> {
  await notify(cfg, {
    event: 'INTENT_QUEUED',
    title: `${intent.planType} Savings Plan purchase queued for review: $${intent.hourlyCommitment.toFixed(3)}/h`,
    lines: [
      intent.rationale,
      cfg.purchaseEnabled
        ? `It will be purchased after ${intent.reviewDeadline} unless cancelled.`
        : 'Dry run: purchaseEnabled is false, so it will not be purchased.',
      `Cancel: npm run cancel-intent -- ${intent.intentId} "reason"`,
    ],
    facts: [
      ['Intent', intent.intentId],
      ['Commitment', `$${intent.hourlyCommitment.toFixed(3)}/h (${intent.currency})`],
      ['Term / payment', `${intent.termYears}y / ${intent.paymentOption}`],
      ['Review deadline', intent.reviewDeadline],
      ['Mode', intent.reviewMode === 'aws-queue' ? `queued in AWS (${intent.queuedSavingsPlanId ?? 'ID pending'})` : 'staged'],
    ],
  });
}
