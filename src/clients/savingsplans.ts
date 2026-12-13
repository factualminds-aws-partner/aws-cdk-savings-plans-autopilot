import {
  CreateSavingsPlanCommand,
  DeleteQueuedSavingsPlanCommand,
  DescribeSavingsPlansCommand,
  DescribeSavingsPlansOfferingsCommand,
  SavingsPlan,
  SavingsPlanOffering,
} from '@aws-sdk/client-savingsplans';
import { sp } from './aws';
import { PlanConfig, PlanType, termSeconds } from '../core/config';

/** Plans of all types that are active, queued, or awaiting payment. */
export async function listCurrentPlans(): Promise<SavingsPlan[]> {
  const plans: SavingsPlan[] = [];
  let nextToken: string | undefined;
  do {
    const res = await sp.send(
      new DescribeSavingsPlansCommand({ states: ['active', 'queued', 'payment-pending'], nextToken }),
    );
    plans.push(...(res.savingsPlans ?? []));
    nextToken = res.nextToken;
  } while (nextToken);
  return plans;
}

export const plansOfType = (plans: readonly SavingsPlan[], type: PlanType): SavingsPlan[] =>
  plans.filter((p) => p.savingsPlanType === type);

export const sumCommitment = (plans: readonly SavingsPlan[]): number =>
  plans.reduce((s, p) => s + Number(p.commitment ?? 0), 0);

/** The offering matching the plan's type, term, payment option and currency. Throws when none exists. */
export async function findOffering(plan: PlanConfig): Promise<SavingsPlanOffering> {
  const res = await sp.send(
    new DescribeSavingsPlansOfferingsCommand({
      planTypes: [plan.planType],
      durations: [termSeconds(plan.termYears)],
      paymentOptions: [plan.paymentOption],
      currencies: [plan.currency],
    }),
  );
  const offering = res.searchResults?.find((o) => o.offeringId);
  if (!offering?.offeringId) {
    throw new Error(
      `No ${plan.planType} Savings Plan offering for ${plan.termYears}y / ${plan.paymentOption} / ${plan.currency}.`,
    );
  }
  return offering;
}

/**
 * Upfront amount for `CreateSavingsPlan`. Only Partial Upfront takes it (50% of total value);
 * All Upfront is charged in full by AWS and No Upfront has none.
 */
export function upfrontAmount(hourly: number, termYears: 1 | 3, paymentOption: string): string | undefined {
  if (paymentOption !== 'Partial Upfront') return undefined;
  return (Math.round(hourly * termYears * 8760 * 0.5 * 100) / 100).toFixed(2);
}

export async function createSavingsPlan(args: {
  offeringId: string;
  hourly: number;
  upfrontPaymentAmount?: string;
  clientToken: string;
  purchaseTime?: Date;
  tags: Record<string, string>;
}): Promise<string> {
  const res = await sp.send(
    new CreateSavingsPlanCommand({
      savingsPlanOfferingId: args.offeringId,
      commitment: args.hourly.toFixed(3),
      upfrontPaymentAmount: args.upfrontPaymentAmount,
      purchaseTime: args.purchaseTime,
      clientToken: args.clientToken,
      tags: args.tags,
    }),
  );
  if (!res.savingsPlanId) throw new Error('CreateSavingsPlan returned no savingsPlanId.');
  return res.savingsPlanId;
}

export async function deleteQueuedSavingsPlan(savingsPlanId: string): Promise<void> {
  await sp.send(new DeleteQueuedSavingsPlanCommand({ savingsPlanId }));
}

/** The plan this app created for an intent, found by its `IntentId` tag; used when the ID was never stored. */
export async function findPlanForIntent(intentId: string): Promise<SavingsPlan | undefined> {
  return (await listCurrentPlans()).find((p) => p.tags?.IntentId === intentId);
}

/**
 * True when AWS definitely rejected the request, so no plan was created.
 * Timeouts, throttling and 5xx are ambiguous: the plan may exist, and a retry with the same clientToken settles it.
 */
export function isDefiniteRejection(e: unknown): boolean {
  const name = (e as { name?: string })?.name ?? '';
  return ['ValidationException', 'AccessDeniedException', 'ServiceQuotaExceededException', 'ResourceNotFoundException'].includes(name);
}
