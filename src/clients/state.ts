import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { ddb } from './aws';
import { IntentStatus, PurchaseIntent } from '../core/review-window';

/**
 * Single-table layout:
 * - Intent:        pk=INTENT#<id>        sk=INTENT          (GSI byStatus: status / createdAt)
 * - Last purchase: pk=PLAN#<type>        sk=LAST_PURCHASE
 * - Analysis run:  pk=RUN#<date>         sk=<planType>      (expires via TTL)
 * - Report:        pk=REPORT             sk=<generatedAt>
 */
const table = (): string => {
  const t = process.env.TABLE_NAME;
  if (!t) throw new Error('TABLE_NAME is not set.');
  return t;
};
export const STATUS_INDEX = 'byStatus';
const intentKey = (id: string) => ({ pk: `INTENT#${id}`, sk: 'INTENT' });

export async function putIntent(intent: PurchaseIntent): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: table(),
      Item: { ...intentKey(intent.intentId), ...intent },
      ConditionExpression: 'attribute_not_exists(pk)',
    }),
  );
}

export async function getIntent(intentId: string): Promise<PurchaseIntent | undefined> {
  const res = await ddb.send(new GetCommand({ TableName: table(), Key: intentKey(intentId), ConsistentRead: true }));
  return res.Item as PurchaseIntent | undefined;
}

export async function listIntentsByStatus(status: IntentStatus, sinceIso?: string): Promise<PurchaseIntent[]> {
  const items: PurchaseIntent[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const res = await ddb.send(
      new QueryCommand({
        TableName: table(),
        IndexName: STATUS_INDEX,
        KeyConditionExpression: sinceIso ? '#s = :s AND createdAt >= :since' : '#s = :s',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: sinceIso ? { ':s': status, ':since': sinceIso } : { ':s': status },
        ExclusiveStartKey,
      }),
    );
    items.push(...((res.Items ?? []) as PurchaseIntent[]));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

/**
 * Moves an intent from one status to another only if it is still in `from`.
 * Returns false when another actor changed it first (e.g. an operator cancelled it).
 */
export async function transitionIntent(
  intentId: string,
  from: IntentStatus,
  to: IntentStatus,
  extra: Record<string, unknown> = {},
): Promise<boolean> {
  return updateIntent(intentId, { ...extra, status: to }, from);
}

/** Sets fields on an intent; with `expectedStatus`, only while it is still in that status. */
export async function updateIntent(intentId: string, extra: Record<string, unknown>, expectedStatus?: IntentStatus): Promise<boolean> {
  const fields = { ...extra, updatedAt: new Date().toISOString() };
  const names: Record<string, string> = expectedStatus ? { '#from': 'status' } : {};
  const values: Record<string, unknown> = expectedStatus ? { ':from': expectedStatus } : {};
  const sets = Object.entries(fields).map(([k, v], i) => {
    names[`#f${i}`] = k;
    values[`:v${i}`] = v;
    return `#f${i} = :v${i}`;
  });
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: table(),
        Key: intentKey(intentId),
        UpdateExpression: `SET ${sets.join(', ')}`,
        ConditionExpression: expectedStatus ? '#from = :from' : 'attribute_exists(pk)',
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    );
    return true;
  } catch (e) {
    if (e instanceof ConditionalCheckFailedException) return false;
    throw e;
  }
}

export async function markReminderSent(intentId: string): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: table(),
      Key: intentKey(intentId),
      UpdateExpression: 'SET reminderSent = :t',
      ExpressionAttributeValues: { ':t': true },
    }),
  );
}

export async function getLastPurchase(planType: string): Promise<Date | undefined> {
  const res = await ddb.send(new GetCommand({ TableName: table(), Key: { pk: `PLAN#${planType}`, sk: 'LAST_PURCHASE' } }));
  return res.Item?.at ? new Date(res.Item.at as string) : undefined;
}

export async function setLastPurchase(planType: string, at: Date, intentId: string): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: table(),
      Item: { pk: `PLAN#${planType}`, sk: 'LAST_PURCHASE', at: at.toISOString(), intentId },
    }),
  );
}

const RUN_TTL_DAYS = 400;
export async function putRunRecord(planType: string, record: Record<string, unknown>, now = new Date()): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: table(),
      Item: {
        pk: `RUN#${now.toISOString().slice(0, 10)}`,
        sk: `${planType}#${now.toISOString()}`,
        ...record,
        expiresAt: Math.floor(now.getTime() / 1000) + RUN_TTL_DAYS * 86400,
      },
    }),
  );
}

export async function putReportSummary(generatedAt: string, summary: Record<string, unknown>): Promise<void> {
  await ddb.send(new PutCommand({ TableName: table(), Item: { pk: 'REPORT', sk: generatedAt, ...summary } }));
}
