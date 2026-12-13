/**
 * Cancel a pending purchase intent during its review window.
 *   npm run cancel-intent -- <intentId> "reason"
 * Sends the cancel event to the default EventBridge bus in AWS_REGION (the stack's region);
 * the executor marks the intent CANCELLED, deletes any plan queued in AWS, and notifies.
 */
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { userInfo } from 'node:os';
import { CANCEL_EVENT } from '../lib/savings-plans-autopilot';

async function main(): Promise<void> {
  const [intentId, reason = 'Cancelled via CLI'] = process.argv.slice(2);
  if (!intentId || !/^[0-9a-f-]{36}$/i.test(intentId)) {
    console.error('Usage: npm run cancel-intent -- <intentId> ["reason"]');
    process.exit(2);
  }
  const res = await new EventBridgeClient({}).send(
    new PutEventsCommand({
      Entries: [
        {
          Source: CANCEL_EVENT.source,
          DetailType: CANCEL_EVENT.detailType,
          Detail: JSON.stringify({ intentId, reason, cancelledBy: `cli:${userInfo().username}` }),
        },
      ],
    }),
  );
  if (res.FailedEntryCount) {
    console.error('EventBridge rejected the event:', JSON.stringify(res.Entries));
    process.exit(1);
  }
  console.log(`Cancel request sent for ${intentId}. Watch the INTENT_CANCELLED notification for confirmation.`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
