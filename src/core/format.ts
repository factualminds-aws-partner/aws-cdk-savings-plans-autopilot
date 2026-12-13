import { NotificationEvent } from './config';

/** A channel-neutral message; each channel renders it in its own format. */
export interface Message {
  readonly event: NotificationEvent;
  readonly title: string;
  /** Short paragraphs. */
  readonly lines: readonly string[];
  /** Key/value facts shown as a list or table. */
  readonly facts?: ReadonlyArray<readonly [string, string]>;
}

const EMOJI: Record<NotificationEvent, string> = {
  INTENT_QUEUED: ':inbox_tray:',
  EXECUTION_REMINDER: ':alarm_clock:',
  PURCHASE_EXECUTED: ':white_check_mark:',
  INTENT_CANCELLED: ':no_entry_sign:',
  GUARDRAIL_HOLD: ':warning:',
  ERROR: ':rotating_light:',
  REPORT: ':bar_chart:',
};

export function toPlainText(m: Message): string {
  const facts = (m.facts ?? []).map(([k, v]) => `- ${k}: ${v}`);
  return [m.title, '', ...m.lines, ...(facts.length ? ['', ...facts] : [])].join('\n');
}

export function toSlack(m: Message): Record<string, unknown> {
  const blocks: unknown[] = [
    { type: 'header', text: { type: 'plain_text', text: m.title.slice(0, 150) } },
    ...m.lines.map((l) => ({ type: 'section', text: { type: 'mrkdwn', text: l } })),
  ];
  if (m.facts?.length) {
    // Slack allows at most 10 fields per section.
    for (let i = 0; i < m.facts.length; i += 10) {
      blocks.push({
        type: 'section',
        fields: m.facts.slice(i, i + 10).map(([k, v]) => ({ type: 'mrkdwn', text: `*${k}*\n${v}` })),
      });
    }
  }
  return { text: `${EMOJI[m.event]} ${m.title}`, blocks };
}

/** Microsoft Teams Workflows / incoming-webhook payload with an Adaptive Card. */
export function toTeams(m: Message): Record<string, unknown> {
  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          body: [
            { type: 'TextBlock', size: 'Medium', weight: 'Bolder', text: m.title, wrap: true },
            ...m.lines.map((l) => ({ type: 'TextBlock', text: l, wrap: true })),
            ...(m.facts?.length ? [{ type: 'FactSet', facts: m.facts.map(([title, value]) => ({ title, value })) }] : []),
          ],
        },
      },
    ],
  };
}
