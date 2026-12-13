import { DescribeSavingsPlansCommand } from '@aws-sdk/client-savingsplans';
import { PlanConfig, RuntimeConfig } from '../core/config';
import { decideReviewAction, PurchaseIntent } from '../core/review-window';
import { sp } from '../clients/aws';
import { getDailyCoverage, lastDays } from '../clients/costexplorer';
import { createSavingsPlan, deleteQueuedSavingsPlan, findPlanForIntent, isDefiniteRejection, listCurrentPlans } from '../clients/savingsplans';
import { getIntent, listIntentsByStatus, markReminderSent, setLastPurchase, transitionIntent, updateIntent } from '../clients/state';
import { notifyQueued } from './messages';
import { notify } from '../clients/notify';
import { assessPlan } from './assess';
import { errorMessage, loadConfig, logger } from './runtime';

/** Cancellation request, sent directly or as the `detail` of an EventBridge event. */
export interface CancelRequest {
  readonly intentId: string;
  readonly reason?: string;
  readonly cancelledBy?: string;
}
type ExecutorEvent = { action?: 'review' } | { action: 'cancel'; detail?: CancelRequest; intentId?: string } | { detail: CancelRequest; 'detail-type': string };

/** An EXECUTING intent untouched this long is retried with its original clientToken (idempotent). */
const STUCK_EXECUTING_MS = 15 * 60_000;

/**
 * Review / execution stage, and the cancellation handler.
 * - Scheduled run: send reminders, execute intents whose review window elapsed, finish cancellations.
 * - Cancel event: cancel one pending intent now.
 */
export async function handler(event: ExecutorEvent = {}): Promise<unknown> {
  const cfg = loadConfig();
  if ('detail' in event && event.detail?.intentId) return cancelIntent(cfg, event.detail);
  if ('action' in event && event.action === 'cancel' && event.intentId) return cancelIntent(cfg, { intentId: event.intentId });

  const now = new Date();
  const results: Record<string, string> = {};
  let failed = false;
  for (const intent of await listIntentsByStatus('PENDING_REVIEW')) {
    try {
      results[intent.intentId] = await review(cfg, intent, now);
    } catch (e) {
      failed = true;
      results[intent.intentId] = `ERROR: ${errorMessage(e)}`;
      logger.error('Review failed', { intentId: intent.intentId, error: errorMessage(e) });
    }
  }
  for (const intent of await listIntentsByStatus('EXECUTING')) {
    const updated = Date.parse((intent as PurchaseIntent & { updatedAt?: string }).updatedAt ?? intent.createdAt);
    if (now.getTime() - updated <= STUCK_EXECUTING_MS) continue;
    const plan = cfg.plans.find((p) => p.planType === intent.planType);
    if (!cfg.purchaseEnabled || !plan?.enabled) {
      // A plan may or may not exist; check by tag before giving up.
      const existing = await findPlanForIntent(intent.intentId);
      await transitionIntent(intent.intentId, 'EXECUTING', existing ? 'EXECUTED' : 'SKIPPED', existing ? { savingsPlanId: existing.savingsPlanId } : { error: 'Purchasing disabled before the retry.' });
      results[intent.intentId] = existing ? 'EXECUTED' : 'SKIPPED';
      continue;
    }
    results[intent.intentId] = await execute(cfg, intent, true);
  }
  for (const intent of await listIntentsByStatus('CANCELLED', lastDays(30, now).Start)) {
    if (!intent.cancelProcessedAt) results[intent.intentId] = await finishCancellation(cfg, intent);
  }
  logger.info('Review run complete', { results });
  if (failed) throw new Error('One or more intents failed review; see logs.');
  return results;
}

async function review(cfg: RuntimeConfig, intent: PurchaseIntent, now: Date): Promise<string> {
  const plan = cfg.plans.find((p) => p.planType === intent.planType);
  const allowed = cfg.purchaseEnabled && plan?.enabled === true;
  const toDeadline = Date.parse(intent.reviewDeadline) - now.getTime();

  if (intent.reviewMode === 'aws-queue') {
    const queuedId = await resolveQueuedPlanId(intent);
    // Kill switch: purchasing or this plan type was turned off after the plan was queued in AWS.
    if (!allowed) {
      if (queuedId) await deleteIfQueued(queuedId);
      await skip(cfg, intent, `Purchasing is disabled for ${intent.planType}; the queued plan was removed.`, false);
      return 'SKIPPED';
    }
    if (toDeadline > 0) {
      if (!intent.notifiedAt) await retryQueuedNotification(cfg, intent);
      // Re-check on every run in the last reminderHours: AWS buys at purchaseTime without asking again.
      if (toDeadline <= cfg.review.reminderHours * 3_600_000 && plan) {
        const hold = (await recheckGuardrails(cfg, plan, now)) ?? (intent.notifiedAt ? undefined : 'Nobody was notified about this intent.');
        if (hold) {
          if (queuedId) await deleteIfQueued(queuedId);
          await skip(cfg, intent, hold);
          return 'SKIPPED';
        }
      }
    }
  }

  const action = decideReviewAction(intent, now, cfg.review);
  switch (action) {
    case 'WAIT':
    case 'NONE':
      if (intent.reviewMode === 'stage' && !intent.notifiedAt) await retryQueuedNotification(cfg, intent);
      return action;
    case 'REMIND':
      await notify(cfg, {
        event: 'EXECUTION_REMINDER',
        title: `${intent.planType} purchase of $${intent.hourlyCommitment.toFixed(3)}/h executes at ${intent.reviewDeadline}`,
        lines: [intent.rationale, `Cancel: npm run cancel-intent -- ${intent.intentId} "reason"`],
        facts: [['Intent', intent.intentId]],
      });
      await markReminderSent(intent.intentId);
      return 'REMINDED';
    case 'EXPIRE':
      await transitionIntent(intent.intentId, 'PENDING_REVIEW', 'EXPIRED', { error: 'Review deadline passed too long ago.' });
      await notify(cfg, {
        event: 'INTENT_CANCELLED',
        title: `${intent.planType} intent expired without purchase`,
        lines: [`Intent ${intent.intentId} was not executed within the allowed delay after ${intent.reviewDeadline}.`],
      });
      return 'EXPIRED';
    case 'EXECUTE':
      if (intent.reviewMode === 'aws-queue') return confirmQueued(cfg, intent);
      if (!cfg.purchaseEnabled) {
        await skip(cfg, intent, 'Dry run: purchaseEnabled is false.', false);
        return 'SKIPPED';
      }
      if (!plan?.enabled) {
        await skip(cfg, intent, `Plan type ${intent.planType} is no longer enabled.`);
        return 'SKIPPED';
      }
      if (!intent.notifiedAt) {
        await skip(cfg, intent, 'The INTENT_QUEUED notification was never delivered, so nobody had a chance to review it.');
        return 'SKIPPED';
      }
      {
        const hold = await recheckGuardrails(cfg, plan, now);
        if (hold) {
          await skip(cfg, intent, hold);
          return 'SKIPPED';
        }
      }
      if (!(await transitionIntent(intent.intentId, 'PENDING_REVIEW', 'EXECUTING'))) return 'CHANGED_CONCURRENTLY';
      return execute(cfg, intent, false);
  }
}

async function retryQueuedNotification(cfg: RuntimeConfig, intent: PurchaseIntent): Promise<void> {
  try {
    await notifyQueued(cfg, intent);
    await updateIntent(intent.intentId, { notifiedAt: new Date().toISOString() });
    (intent as { notifiedAt?: string }).notifiedAt = new Date().toISOString();
  } catch (e) {
    logger.error('INTENT_QUEUED notification retry failed', { intentId: intent.intentId, error: errorMessage(e) });
  }
}

/** The AWS-queued plan for an intent: the stored ID, or one found by its IntentId tag (then stored). */
async function resolveQueuedPlanId(intent: PurchaseIntent): Promise<string | undefined> {
  if (intent.queuedSavingsPlanId) return intent.queuedSavingsPlanId;
  const found = (await findPlanForIntent(intent.intentId))?.savingsPlanId;
  if (found) {
    await updateIntent(intent.intentId, { queuedSavingsPlanId: found });
    (intent as { queuedSavingsPlanId?: string }).queuedSavingsPlanId = found;
    logger.warn('Recovered queued plan ID by tag', { intentId: intent.intentId, savingsPlanId: found });
  }
  return found;
}

/** Deletes a plan only while it is still queued. Returns its state. */
async function deleteIfQueued(savingsPlanId: string): Promise<string | undefined> {
  const res = await sp.send(new DescribeSavingsPlansCommand({ savingsPlanIds: [savingsPlanId] }));
  const state = res.savingsPlans?.[0]?.state;
  if (state === 'queued') await deleteQueuedSavingsPlan(savingsPlanId);
  return state;
}

/** Guardrails again with fresh data: usage may have dropped during the review window. Returns the hold reason, if any. */
async function recheckGuardrails(cfg: RuntimeConfig, plan: PlanConfig, now: Date): Promise<string | undefined> {
  const g = cfg.guardrails;
  const history = await getDailyCoverage(lastDays(g.baselineLookbackDays + g.recentDays, now), cfg.linkedAccountIds);
  const a = await assessPlan(cfg, plan, history[plan.planType], await listCurrentPlans(), now);
  return a.guardrails.allow ? undefined : a.guardrails.reasons.join(' ');
}

async function skip(cfg: RuntimeConfig, intent: PurchaseIntent, reason: string, hold = true): Promise<void> {
  if (!(await transitionIntent(intent.intentId, 'PENDING_REVIEW', 'SKIPPED', { error: reason }))) return;
  logger.warn('Intent skipped', { intentId: intent.intentId, reason });
  await notify(cfg, {
    event: hold ? 'GUARDRAIL_HOLD' : 'INTENT_CANCELLED',
    title: `${intent.planType} purchase of $${intent.hourlyCommitment.toFixed(3)}/h not executed`,
    lines: [reason],
    facts: [['Intent', intent.intentId]],
  });
}

/** Buys the plan. `clientToken` makes a retry after a crash return the same plan instead of buying twice. */
async function execute(cfg: RuntimeConfig, intent: PurchaseIntent, retry: boolean): Promise<string> {
  let savingsPlanId: string;
  try {
    savingsPlanId = await createSavingsPlan({
      offeringId: intent.offeringId,
      hourly: intent.hourlyCommitment,
      upfrontPaymentAmount: intent.upfrontPaymentAmount,
      clientToken: intent.clientToken,
      tags: { [cfg.managedTag.key]: cfg.managedTag.value, IntentId: intent.intentId },
    });
  } catch (e) {
    const definite = isDefiniteRejection(e);
    // Ambiguous errors leave the intent EXECUTING; the next run retries with the same clientToken.
    if (definite) await transitionIntent(intent.intentId, 'EXECUTING', 'FAILED', { error: errorMessage(e) });
    logger.error('Purchase failed', { intentId: intent.intentId, error: errorMessage(e), willRetry: !definite });
    await notify(cfg, {
      event: 'ERROR',
      title: `${intent.planType} Savings Plan purchase ${definite ? 'failed' : 'did not complete; retrying'}`,
      lines: [errorMessage(e)],
      facts: [['Intent', intent.intentId]],
    });
    return definite ? 'FAILED' : 'RETRY';
  }
  // From here the plan exists. If a step below throws, the intent stays EXECUTING and the retry,
  // reusing the clientToken, gets the same plan back and finishes these steps.
  await setLastPurchase(intent.planType, new Date(), intent.intentId);
  await transitionIntent(intent.intentId, 'EXECUTING', 'EXECUTED', { savingsPlanId, executedAt: new Date().toISOString() });
  logger.info('Savings Plan purchased', { intentId: intent.intentId, savingsPlanId, retry });
  await notify(cfg, {
    event: 'PURCHASE_EXECUTED',
    title: `${intent.planType} Savings Plan purchased: $${intent.hourlyCommitment.toFixed(3)}/h`,
    lines: [intent.rationale],
    facts: [
      ['Savings Plan ID', savingsPlanId],
      ['Term / payment', `${intent.termYears}y / ${intent.paymentOption}`],
      ['Intent', intent.intentId],
    ],
  }).catch((e) => logger.error('PURCHASE_EXECUTED notification failed', { intentId: intent.intentId, error: errorMessage(e) }));
  return 'EXECUTED';
}

/** aws-queue mode: AWS bought (or will buy) the plan at purchaseTime; record what happened. */
async function confirmQueued(cfg: RuntimeConfig, intent: PurchaseIntent): Promise<string> {
  const id = await resolveQueuedPlanId(intent);
  if (!id) {
    await transitionIntent(intent.intentId, 'PENDING_REVIEW', 'FAILED', { error: 'No plan was queued in AWS for this intent.' });
    await notify(cfg, { event: 'ERROR', title: `${intent.planType} intent has no queued plan in AWS`, lines: [`Intent ${intent.intentId}: nothing was bought.`] });
    return 'FAILED';
  }
  const res = await sp.send(new DescribeSavingsPlansCommand({ savingsPlanIds: [id] }));
  const state = res.savingsPlans?.[0]?.state;
  if (state === 'queued') return 'WAIT_AWS';
  if (state === 'active' || state === 'payment-pending') {
    if (!(await transitionIntent(intent.intentId, 'PENDING_REVIEW', 'EXECUTED', { savingsPlanId: id }))) {
      return 'CHANGED_CONCURRENTLY';
    }
    await setLastPurchase(intent.planType, new Date(), intent.intentId);
    await notify(cfg, {
      event: 'PURCHASE_EXECUTED',
      title: `${intent.planType} Savings Plan active: $${intent.hourlyCommitment.toFixed(3)}/h`,
      lines: [intent.rationale],
      facts: [['Savings Plan ID', id], ['Intent', intent.intentId]],
    });
    return 'EXECUTED';
  }
  await transitionIntent(intent.intentId, 'PENDING_REVIEW', 'FAILED', { error: `Queued plan is in state ${state ?? 'unknown'}.` });
  await notify(cfg, {
    event: 'ERROR',
    title: `${intent.planType} queued Savings Plan did not activate`,
    lines: [`Plan ${id} is in state ${state ?? 'unknown'}.`],
  });
  return 'FAILED';
}

/** Cancels a pending intent (operator request), then deletes any AWS-queued plan and notifies. */
async function cancelIntent(cfg: RuntimeConfig, req: CancelRequest): Promise<string> {
  const ok = await transitionIntent(req.intentId, 'PENDING_REVIEW', 'CANCELLED', {
    cancelledBy: req.cancelledBy ?? 'operator',
    cancelReason: req.reason ?? 'Cancelled by operator.',
  });
  const intent = await getIntent(req.intentId);
  if (!ok) {
    logger.warn('Cancel ignored: intent not pending review', { intentId: req.intentId, status: intent?.status });
    return `NOT_CANCELLABLE: ${intent?.status ?? 'NOT_FOUND'}`;
  }
  return finishCancellation(cfg, intent!);
}

/** Idempotent: also picks up intents an operator set to CANCELLED directly in DynamoDB. */
async function finishCancellation(cfg: RuntimeConfig, intent: PurchaseIntent): Promise<string> {
  const queuedId = intent.reviewMode === 'aws-queue' ? await resolveQueuedPlanId(intent) : undefined;
  if (queuedId) {
    const state = await deleteIfQueued(queuedId);
    if (state && state !== 'queued' && state !== 'queued-deleted') {
      // Too late: AWS already bought it. Surface loudly; the plan may still be returnable in the console.
      await notify(cfg, {
        event: 'ERROR',
        title: `${intent.planType} intent cancelled after AWS purchased the plan`,
        lines: [`Plan ${queuedId} is ${state}. Check whether it can still be returned (ReturnSavingsPlan).`],
      });
    }
  }
  await transitionIntent(intent.intentId, 'CANCELLED', 'CANCELLED', { cancelProcessedAt: new Date().toISOString() });
  await notify(cfg, {
    event: 'INTENT_CANCELLED',
    title: `${intent.planType} purchase of $${intent.hourlyCommitment.toFixed(3)}/h cancelled`,
    lines: [intent.cancelReason ?? 'Cancelled by operator.'],
    facts: [
      ['Intent', intent.intentId],
      ['Cancelled by', intent.cancelledBy ?? 'unknown'],
    ],
  });
  return 'CANCELLED';
}
