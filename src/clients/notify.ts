import { PublishCommand } from '@aws-sdk/client-sns';
import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { secrets, sns } from './aws';
import { ChannelRuntimeConfig, RuntimeConfig } from '../core/config';
import { Message, toPlainText, toSlack, toTeams } from '../core/format';
import { logger } from '../lambda/runtime';

const webhookCache = new Map<string, string>();

/** Reads a webhook URL from Secrets Manager. The secret is either the URL or JSON `{ "url": "..." }`. */
async function webhookUrl(secretArn: string): Promise<string> {
  const cached = webhookCache.get(secretArn);
  if (cached) return cached;
  const res = await secrets.send(new GetSecretValueCommand({ SecretId: secretArn }));
  const raw = (res.SecretString ?? '').trim();
  const url = raw.startsWith('{') ? (JSON.parse(raw) as { url?: string }).url ?? '' : raw;
  if (!/^https:\/\//.test(url)) throw new Error(`Secret ${secretArn} does not hold an https webhook URL.`);
  webhookCache.set(secretArn, url);
  return url;
}

async function postJson(url: string, body: unknown): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Webhook returned HTTP ${res.status}.`);
}

const wants = (c: ChannelRuntimeConfig, m: Message) => c.enabled && c.events.includes(m.event);

/**
 * Sends a message to every enabled channel subscribed to its event.
 * A failing channel is logged and does not stop the others; throws if every attempted channel failed.
 */
export async function notify(cfg: RuntimeConfig, m: Message): Promise<void> {
  const { email, slack, teams } = cfg.notifications;
  const sends: Array<[string, () => Promise<void>]> = [];
  if (wants(email, m) && process.env.TOPIC_ARN) {
    sends.push([
      'email',
      async () => {
        await sns.send(
          new PublishCommand({
            TopicArn: process.env.TOPIC_ARN,
            Subject: `[SP Autopilot] ${m.title}`.slice(0, 100),
            Message: toPlainText(m),
            MessageAttributes: { event: { DataType: 'String', StringValue: m.event } },
          }),
        );
      },
    ]);
  }
  if (wants(slack, m) && slack.secretArn) sends.push(['slack', async () => postJson(await webhookUrl(slack.secretArn!), toSlack(m))]);
  if (wants(teams, m) && teams.secretArn) sends.push(['teams', async () => postJson(await webhookUrl(teams.secretArn!), toTeams(m))]);
  if (sends.length === 0) return;

  const results = await Promise.allSettled(sends.map(([, fn]) => fn()));
  results.forEach((r, i) => {
    if (r.status === 'rejected') logger.error('Notification channel failed', { channel: sends[i][0], event: m.event, error: String(r.reason) });
  });
  if (results.every((r) => r.status === 'rejected')) throw new Error(`All notification channels failed for ${m.event}.`);
}
