import { randomUUID } from 'node:crypto';
import { PlanConfig, RuntimeConfig } from '../core/config';
import { computeTarget } from '../core/coverage-target';
import { sizeTranche } from '../core/tranche';
import { PurchaseIntent, reviewDeadline } from '../core/review-window';
import { getDailyCoverage, getRecommendedHourly, lastDays, DailyCoverage } from '../clients/costexplorer';
import { createSavingsPlan, findOffering, isDefiniteRejection, listCurrentPlans, plansOfType, sumCommitment, upfrontAmount } from '../clients/savingsplans';
import { getLastPurchase, listIntentsByStatus, putIntent, putRunRecord, transitionIntent, updateIntent } from '../clients/state';
import { notifyQueued } from './messages';
import { notify } from '../clients/notify';
import { assessPlan } from './assess';
import { errorMessage, loadConfig, logger } from './runtime';
import { SavingsPlan } from '@aws-sdk/client-savingsplans';

type Outcome = { planType: string; result: 'QUEUED' | 'HOLD' | 'SKIP' | 'ERROR'; detail: string };

/**
 * Analysis / queuing stage. For each enabled plan type: check guardrails, size a tranche toward the
 * coverage target, and stage a purchase intent for review. Never buys immediately.
 */
export async function handler(): Promise<{ outcomes: Outcome[] }> {
  const cfg = loadConfig();
  const now = new Date();
  const g = cfg.guardrails;
  const history = await getDailyCoverage(lastDays(g.baselineLookbackDays + g.recentDays, now), cfg.linkedAccountIds);
  const currentPlans = await listCurrentPlans();
  const pending = [...(await listIntentsByStatus('PENDING_REVIEW')), ...(await listIntentsByStatus('EXECUTING'))];

  const outcomes: Outcome[] = [];
  for (const plan of cfg.plans.filter((p) => p.enabled)) {
    try {
      outcomes.push(await analyzePlan(cfg, plan, history[plan.planType], currentPlans, pending, now));
    } catch (e) {
      logger.error('Analysis failed', { planType: plan.planType, error: errorMessage(e) });
      outcomes.push({ planType: plan.planType, result: 'ERROR', detail: errorMessage(e) });
      await notify(cfg, {
        event: 'ERROR',
        title: `${plan.planType} analysis failed`,
        lines: [errorMessage(e)],
      }).catch((ne) => logger.error('Error notification failed', { error: errorMessage(ne) }));
    }
  }
  logger.info('Analysis complete', { outcomes });
  if (outcomes.some((o) => o.result === 'ERROR')) {
    throw new Error(`Analysis failed for: ${outcomes.filter((o) => o.result === 'ERROR').map((o) => o.planType).join(', ')}`);
  }
  return { outcomes };
}

async function analyzePlan(
  cfg: RuntimeConfig,
  plan: PlanConfig,
  history: DailyCoverage[],
  currentPlans: SavingsPlan[],
  pending: PurchaseIntent[],
  now: Date,
): Promise<Outcome> {
  const log = logger.createChild({ persistentKeys: { planType: plan.planType } });
  const record = async (o: Outcome, extra: Record<string, unknown> = {}) => {
    await putRunRecord(plan.planType, { result: o.result, detail: o.detail, ...extra }, now);
    log.info('Plan analyzed', { ...o, ...extra });
    return o;
  };

  const open = pending.filter((i) => i.planType === plan.planType);
  if (open.length) {
    return record({ planType: plan.planType, result: 'SKIP', detail: `Intent ${open[0].intentId} is still ${open[0].status}; one intent at a time.` });
  }

  const assessment = await assessPlan(cfg, plan, history, currentPlans, now);
  const metrics = { ...assessment.guardrails.metrics, discount: assessment.discount };
  if (!assessment.guardrails.allow) {
    const o = await record({ planType: plan.planType, result: 'HOLD', detail: assessment.guardrails.reasons.join(' ') }, { metrics });
    await notify(cfg, {
      event: 'GUARDRAIL_HOLD',
      title: `${plan.planType} purchase held by guardrails`,
      lines: assessment.guardrails.reasons,
      facts: [
        ['Recent mean', `$${metrics.recentMean.toFixed(2)}/day`],
        ['Baseline median', `$${metrics.baselineMedian.toFixed(2)}/day`],
        ['Utilization', metrics.utilizationPercent === undefined ? 'n/a' : `${metrics.utilizationPercent.toFixed(1)}%`],
      ],
    });
    return o;
  }

  const ofType = plansOfType(currentPlans, plan.planType);
  const currentHourly = sumCommitment(ofType);
  const recentStart = now.getTime() - cfg.guardrails.recentDays * 86_400_000;
  const unreflectedHourly = sumCommitment(
    ofType.filter((p) => p.state !== 'active' || (p.start !== undefined && Date.parse(p.start) >= recentStart)),
  );
  const recent = history.slice(-cfg.guardrails.recentDays);
  const target = computeTarget({
    target: plan.target,
    baselineDays: history.slice(0, -cfg.guardrails.recentDays).map((d) => d.eligibleSpend),
    fixedPercentile: cfg.guardrails.baselinePercentile,
    discount: assessment.discount,
    recentCoveredDaily: recent.reduce((s, d) => s + d.coveredSpend, 0) / Math.max(1, recent.length),
    unreflectedHourly,
    recommendedHourly:
      plan.target.mode === 'aws-recommendation'
        ? await getRecommendedHourly(plan.planType, plan.termYears, plan.paymentOption, plan.target.lookback ?? 'THIRTY_DAYS')
        : undefined,
  });
  const tranche = sizeTranche(
    { gapHourly: target.gapHourly, currentHourly, lastPurchaseAt: await getLastPurchase(plan.planType), now },
    plan.tranche,
  );
  if (!tranche.buy) {
    return record({ planType: plan.planType, result: 'SKIP', detail: tranche.reason }, { metrics, target });
  }

  const offering = await findOffering(plan);
  const deadline = reviewDeadline(now, cfg.review);
  const hourly = tranche.hourly;
  const queueInAws = cfg.review.mode === 'aws-queue' && cfg.purchaseEnabled;
  const intent: PurchaseIntent = {
    intentId: randomUUID(),
    planType: plan.planType,
    status: 'PENDING_REVIEW',
    reviewMode: queueInAws ? 'aws-queue' : 'stage',
    hourlyCommitment: hourly,
    upfrontPaymentAmount: upfrontAmount(hourly, plan.termYears, plan.paymentOption),
    offeringId: offering.offeringId!,
    offeringDescription: offering.description,
    termYears: plan.termYears,
    paymentOption: plan.paymentOption,
    currency: plan.currency,
    rationale: `${target.explanation} ${tranche.explanation}`,
    createdAt: now.toISOString(),
    reviewDeadline: deadline.toISOString(),
    clientToken: randomUUID(),
  };

  // Persist first, so a plan queued in AWS always has a record that can cancel it.
  await putIntent(intent);
  let queuedSavingsPlanId: string | undefined;
  if (queueInAws) {
    try {
      // AWS holds the plan in "queued" state until purchaseTime; DeleteQueuedSavingsPlan cancels it.
      queuedSavingsPlanId = await createSavingsPlan({
        offeringId: intent.offeringId,
        hourly,
        upfrontPaymentAmount: intent.upfrontPaymentAmount,
        clientToken: intent.clientToken,
        purchaseTime: deadline,
        tags: { [cfg.managedTag.key]: cfg.managedTag.value, IntentId: intent.intentId },
      });
    } catch (e) {
      if (isDefiniteRejection(e)) {
        await transitionIntent(intent.intentId, 'PENDING_REVIEW', 'FAILED', { error: errorMessage(e) });
        throw e;
      }
      // Ambiguous (timeout, 5xx): the plan may exist. The executor finds it by its IntentId tag.
      log.warn('Queue result unknown; executor will reconcile by tag', { intentId: intent.intentId, error: errorMessage(e) });
    }
    // If this write is lost, the executor recovers the ID by tag as well.
    if (queuedSavingsPlanId) await updateIntent(intent.intentId, { queuedSavingsPlanId });
  }

  try {
    await notifyQueued(cfg, { ...intent, queuedSavingsPlanId });
    await updateIntent(intent.intentId, { notifiedAt: new Date().toISOString() });
  } catch (e) {
    // The executor retries this notification and never executes an intent nobody was told about.
    log.error('INTENT_QUEUED notification failed', { intentId: intent.intentId, error: errorMessage(e) });
  }
  return record({ planType: plan.planType, result: 'QUEUED', detail: intent.intentId }, { metrics, target, hourly });
}
