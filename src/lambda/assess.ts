import { SavingsPlan } from '@aws-sdk/client-savingsplans';
import { PlanConfig, RuntimeConfig } from '../core/config';
import { evaluateGuardrails, GuardrailResult } from '../core/guardrails';
import { DailyCoverage, getUtilization, lastDays, UtilizationSummary } from '../clients/costexplorer';
import { plansOfType } from '../clients/savingsplans';

export interface Assessment {
  readonly guardrails: GuardrailResult;
  readonly utilization: UtilizationSummary;
  /** Discount used to size commitments: realized from existing plans, else the configured assumption. */
  readonly discount: number;
}

/** Utilization lookback for the safety floor and realized discount. */
const UTILIZATION_DAYS = 14;

/** Runs the guardrails for one plan type. Shared by the analyzer (before queuing) and executor (before buying). */
export async function assessPlan(
  cfg: RuntimeConfig,
  plan: PlanConfig,
  history: readonly DailyCoverage[],
  currentPlans: readonly SavingsPlan[],
  now: Date,
): Promise<Assessment> {
  // Only plans that have been active for the whole window give a fair utilization figure.
  const windowStart = now.getTime() - UTILIZATION_DAYS * 86_400_000;
  const mature = plansOfType(currentPlans, plan.planType).filter(
    (p) => p.state === 'active' && p.start && Date.parse(p.start) <= windowStart && p.savingsPlanArn,
  );
  const utilization = await getUtilization(lastDays(UTILIZATION_DAYS, now), mature.map((p) => p.savingsPlanArn!));
  const guardrails = evaluateGuardrails(
    { history: history.map((d) => ({ date: d.date, eligibleSpend: d.eligibleSpend })), utilizationPercent: utilization.utilizationPercent },
    cfg.guardrails,
  );
  const realized = utilization.realizedDiscount;
  const discount = realized !== undefined && realized > 0 && realized < 0.9 ? realized : plan.assumedDiscount;
  return { guardrails, utilization, discount };
}
