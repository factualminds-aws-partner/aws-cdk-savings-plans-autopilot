import { PutObjectCommand } from '@aws-sdk/client-s3';
import { PLAN_TYPES } from '../core/config';
import { IntentStatus, PurchaseIntent } from '../core/review-window';
import { s3 } from '../clients/aws';
import { getDailyCoverage, getTotalAmortizedCost, getUtilization, lastDays } from '../clients/costexplorer';
import { listCurrentPlans, plansOfType, sumCommitment } from '../clients/savingsplans';
import { listIntentsByStatus, putReportSummary } from '../clients/state';
import { notify } from '../clients/notify';
import { loadConfig, logger } from './runtime';

const pct = (n?: number) => (n === undefined ? 'n/a' : `${n.toFixed(1)}%`);
const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Reporting stage: coverage, utilization, savings, commitments and recent actions, saved to S3 + DynamoDB and sent out. */
export async function handler(): Promise<{ key: string }> {
  const cfg = loadConfig();
  const now = new Date();
  const range = lastDays(cfg.reportLookbackDays, now);
  const [coverage, plans, totalCost] = await Promise.all([
    getDailyCoverage(range, cfg.linkedAccountIds),
    listCurrentPlans(),
    getTotalAmortizedCost(range, cfg.linkedAccountIds),
  ]);

  const byType = [];
  for (const type of PLAN_TYPES) {
    const days = coverage[type];
    const eligible = days.reduce((s, d) => s + d.eligibleSpend, 0);
    const covered = days.reduce((s, d) => s + d.coveredSpend, 0);
    const ofType = plansOfType(plans, type);
    const util = await getUtilization(range, ofType.filter((p) => p.state === 'active' && p.savingsPlanArn).map((p) => p.savingsPlanArn!));
    byType.push({
      planType: type,
      enabled: cfg.plans.some((p) => p.planType === type && p.enabled),
      eligibleSpend: eligible,
      coveredSpend: covered,
      coveragePercent: eligible > 0 ? (covered / eligible) * 100 : undefined,
      utilizationPercent: util.utilizationPercent,
      netSavings: util.netSavings,
      unusedCommitment: util.unusedCommitment,
      activeHourly: sumCommitment(ofType.filter((p) => p.state === 'active')),
      queuedHourly: sumCommitment(ofType.filter((p) => p.state === 'queued')),
    });
  }

  const statuses: IntentStatus[] = ['PENDING_REVIEW', 'EXECUTING', 'EXECUTED', 'CANCELLED', 'SKIPPED', 'EXPIRED', 'FAILED'];
  const recent: PurchaseIntent[] = (
    await Promise.all(statuses.map((s) => listIntentsByStatus(s, `${range.Start}T00:00:00.000Z`)))
  )
    .flat()
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const report = {
    generatedAt: now.toISOString(),
    period: range,
    totalAmortizedCost: totalCost,
    purchaseEnabled: cfg.purchaseEnabled,
    planTypes: byType,
    intents: recent.map((i) => ({
      intentId: i.intentId,
      planType: i.planType,
      status: i.status,
      hourlyCommitment: i.hourlyCommitment,
      createdAt: i.createdAt,
      reviewDeadline: i.reviewDeadline,
      savingsPlanId: i.savingsPlanId,
      note: i.error ?? i.cancelReason,
    })),
  };

  const key = `reports/${now.toISOString().slice(0, 10).replace(/-/g, '/')}/report-${now.toISOString()}.json`;
  await s3.send(
    new PutObjectCommand({
      Bucket: process.env.REPORTS_BUCKET,
      Key: key,
      Body: JSON.stringify(report, null, 2),
      ContentType: 'application/json',
    }),
  );
  const totalSavings = byType.reduce((s, t) => s + t.netSavings, 0);
  await putReportSummary(report.generatedAt, {
    s3Key: key,
    period: range,
    totalNetSavings: totalSavings,
    planTypes: byType.map((t) => ({ planType: t.planType, coveragePercent: t.coveragePercent, utilizationPercent: t.utilizationPercent })),
  });

  await notify(cfg, {
    event: 'REPORT',
    title: `Savings Plans report ${range.Start} to ${range.End}`,
    lines: [
      `Net savings ${usd(totalSavings)} on ${usd(totalCost)} amortized spend. ${cfg.purchaseEnabled ? '' : 'Purchasing is disabled (dry run).'}`.trim(),
      ...byType
        .filter((t) => t.enabled || t.activeHourly > 0)
        .map(
          (t) =>
            `${t.planType}: coverage ${pct(t.coveragePercent)}, utilization ${pct(t.utilizationPercent)}, ` +
            `savings ${usd(t.netSavings)}, active $${t.activeHourly.toFixed(3)}/h, queued $${t.queuedHourly.toFixed(3)}/h`,
        ),
      recent.length
        ? `Recent actions: ${recent.slice(0, 10).map((i) => `${i.planType} $${i.hourlyCommitment.toFixed(3)}/h ${i.status}`).join('; ')}`
        : 'No purchase intents in this period.',
    ],
    facts: [['Snapshot', `s3://${process.env.REPORTS_BUCKET}/${key}`]],
  });
  logger.info('Report generated', { key });
  return { key };
}
