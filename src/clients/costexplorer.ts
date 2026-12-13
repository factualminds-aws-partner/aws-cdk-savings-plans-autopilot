import {
  Expression,
  GetCostAndUsageCommand,
  GetDimensionValuesCommand,
  GetSavingsPlansCoverageCommand,
  GetSavingsPlansPurchaseRecommendationCommand,
  GetSavingsPlansUtilizationCommand,
  PaymentOption as CePaymentOption,
  SupportedSavingsPlansType,
  TermInYears,
} from '@aws-sdk/client-cost-explorer';
import { ce } from './aws';
import { PaymentOption, PlanType } from '../core/config';
import { planTypeForService } from '../core/service-map';

export interface DateRange {
  readonly Start: string;
  readonly End: string;
}

/** Date range of `days` complete days ending yesterday (Cost Explorer `End` is exclusive). */
export function lastDays(days: number, now = new Date()): DateRange {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const start = new Date(end.getTime() - days * 86_400_000);
  return { Start: start.toISOString().slice(0, 10), End: end.toISOString().slice(0, 10) };
}

const linkedFilter = (accounts: readonly string[]): Expression | undefined =>
  accounts.length ? { Dimensions: { Key: 'LINKED_ACCOUNT', Values: [...accounts] } } : undefined;

const num = (v?: string): number => (v ? Number(v) : 0);

export interface DailyCoverage {
  readonly date: string;
  readonly eligibleSpend: number;
  readonly coveredSpend: number;
  readonly onDemandCost: number;
}

/** SERVICE dimension values seen in the range, grouped by the plan type that can cover them. */
async function servicesByPlanType(range: DateRange, linkedAccountIds: readonly string[]): Promise<Record<PlanType, string[]>> {
  const out: Record<PlanType, string[]> = { Compute: [], Database: [], SageMaker: [] };
  let NextPageToken: string | undefined;
  do {
    const res = await ce.send(
      new GetDimensionValuesCommand({
        TimePeriod: range,
        Dimension: 'SERVICE',
        Context: 'COST_AND_USAGE',
        Filter: linkedFilter(linkedAccountIds),
        NextPageToken,
      }),
    );
    for (const d of res.DimensionValues ?? []) {
      const type = d.Value ? planTypeForService(d.Value) : undefined;
      if (type) out[type].push(d.Value!);
    }
    NextPageToken = res.NextPageToken;
  } while (NextPageToken);
  return out;
}

/**
 * Daily Savings Plans coverage per plan type. `GetSavingsPlansCoverage` rejects `Granularity` together with
 * `GroupBy`, so each plan type gets its own DAILY query filtered to the services it covers.
 * `eligibleSpend` is covered + uncovered spend in on-demand-equivalent dollars; `coveredSpend` counts
 * coverage from any plan type (including EC2 Instance Savings Plans).
 */
export async function getDailyCoverage(
  range: DateRange,
  linkedAccountIds: readonly string[],
): Promise<Record<PlanType, DailyCoverage[]>> {
  const services = await servicesByPlanType(range, linkedAccountIds);
  const dates: string[] = [];
  for (let t = Date.parse(range.Start); t < Date.parse(range.End); t += 86_400_000) {
    dates.push(new Date(t).toISOString().slice(0, 10));
  }

  const out = {} as Record<PlanType, DailyCoverage[]>;
  for (const type of Object.keys(services) as PlanType[]) {
    const byDate = new Map<string, { e: number; c: number; o: number }>();
    if (services[type].length) {
      const serviceFilter: Expression = { Dimensions: { Key: 'SERVICE', Values: services[type] } };
      const linked = linkedFilter(linkedAccountIds);
      let NextToken: string | undefined;
      do {
        const res = await ce.send(
          new GetSavingsPlansCoverageCommand({
            TimePeriod: range,
            Granularity: 'DAILY',
            Filter: linked ? { And: [linked, serviceFilter] } : serviceFilter,
            NextToken,
          }),
        );
        for (const row of res.SavingsPlansCoverages ?? []) {
          const date = row.TimePeriod?.Start;
          if (!date) continue;
          const day = byDate.get(date) ?? { e: 0, c: 0, o: 0 };
          day.e += num(row.Coverage?.TotalCost);
          day.c += num(row.Coverage?.SpendCoveredBySavingsPlans);
          day.o += num(row.Coverage?.OnDemandCost);
          byDate.set(date, day);
        }
        NextToken = res.NextToken;
      } while (NextToken);
    }
    // Days without rows count as zero spend, not as missing data.
    out[type] = dates.map((date) => {
      const d = byDate.get(date);
      return { date, eligibleSpend: d?.e ?? 0, coveredSpend: d?.c ?? 0, onDemandCost: d?.o ?? 0 };
    });
  }
  return out;
}

export interface UtilizationSummary {
  readonly utilizationPercent?: number;
  readonly netSavings: number;
  readonly onDemandCostEquivalent: number;
  readonly totalCommitment: number;
  readonly unusedCommitment: number;
  /** Realized discount vs on-demand (0..1), when there was covered usage. */
  readonly realizedDiscount?: number;
}

/** Aggregate utilization and savings of the given plans. Returns empty figures when `arns` is empty. */
export async function getUtilization(range: DateRange, arns: readonly string[]): Promise<UtilizationSummary> {
  if (arns.length === 0) return { netSavings: 0, onDemandCostEquivalent: 0, totalCommitment: 0, unusedCommitment: 0 };
  const res = await ce.send(
    new GetSavingsPlansUtilizationCommand({
      TimePeriod: range,
      Filter: { Dimensions: { Key: 'SAVINGS_PLAN_ARN', Values: [...arns] } },
    }),
  );
  const t = res.Total;
  const od = num(t?.Savings?.OnDemandCostEquivalent);
  const net = num(t?.Savings?.NetSavings);
  const total = num(t?.Utilization?.TotalCommitment);
  return {
    utilizationPercent: total > 0 ? num(t?.Utilization?.UtilizationPercentage) : undefined,
    netSavings: net,
    onDemandCostEquivalent: od,
    totalCommitment: total,
    unusedCommitment: num(t?.Utilization?.UnusedCommitment),
    realizedDiscount: od > 0 ? (net + num(t?.Utilization?.UnusedCommitment)) / od : undefined,
  };
}

const CE_TYPE: Record<PlanType, SupportedSavingsPlansType> = {
  Compute: 'COMPUTE_SP',
  Database: 'DATABASE_SP',
  SageMaker: 'SAGEMAKER_SP',
};
const CE_PAYMENT: Record<PaymentOption, CePaymentOption> = {
  'No Upfront': 'NO_UPFRONT',
  'Partial Upfront': 'PARTIAL_UPFRONT',
  'All Upfront': 'ALL_UPFRONT',
};

/** Hourly commitment recommended by Cost Explorer for the payer account scope. */
export async function getRecommendedHourly(
  planType: PlanType,
  termYears: 1 | 3,
  paymentOption: PaymentOption,
  lookback: 'SEVEN_DAYS' | 'THIRTY_DAYS' | 'SIXTY_DAYS',
): Promise<number> {
  const res = await ce.send(
    new GetSavingsPlansPurchaseRecommendationCommand({
      SavingsPlansType: CE_TYPE[planType],
      TermInYears: (termYears === 1 ? 'ONE_YEAR' : 'THREE_YEARS') as TermInYears,
      PaymentOption: CE_PAYMENT[paymentOption],
      LookbackPeriodInDays: lookback,
      AccountScope: 'PAYER',
    }),
  );
  return num(res.SavingsPlansPurchaseRecommendation?.SavingsPlansPurchaseRecommendationSummary?.HourlyCommitmentToPurchase);
}

/** Total amortized cost for the range, for report context. */
export async function getTotalAmortizedCost(range: DateRange, linkedAccountIds: readonly string[]): Promise<number> {
  const res = await ce.send(
    new GetCostAndUsageCommand({
      TimePeriod: range,
      Granularity: 'MONTHLY',
      Metrics: ['AmortizedCost'],
      Filter: linkedFilter(linkedAccountIds),
    }),
  );
  return (res.ResultsByTime ?? []).reduce((s, r) => s + num(r.Total?.AmortizedCost?.Amount), 0);
}
