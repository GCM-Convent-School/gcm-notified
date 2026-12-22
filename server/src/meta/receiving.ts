// "Do messages sent to the Meta numbers reach the Inbox?" — the checks behind Settings → Meta Cloud API → Receiving messages.
// Pure, so it is unit-tested; the calls to Meta are in meta.service.ts.

export const WEBHOOK_FIELDS = ['messages', 'message_template_status_update'];

export interface ReceivingFacts {
  hasSecret: boolean;
  webhookUrl: string;
  /** The app's webhook at Meta; null = not set up, undefined = could not be read. */
  callback?: { url: string; active: boolean; fields: string[] } | null;
  /** Whether the WhatsApp account passes its events to this app; undefined = could not be read. */
  accountSubscribed?: boolean;
  messageLastAt: Date | null;
}
export interface ReceivingStep { key: 'secret' | 'callback' | 'account' | 'message'; ok: boolean | null; label: string; detail: string }

/** Each step a parent's message needs, in order. ok: true = fine, false = to fix, null = not known yet. */
export function receivingSteps(f: ReceivingFacts): ReceivingStep[] {
  const cb = f.callback;
  const missing = cb ? WEBHOOK_FIELDS.filter((x) => !cb.fields.includes(x)) : [];
  const callbackOk = cb === undefined ? null : !!cb && cb.active && cb.url === f.webhookUrl && !missing.length;
  return [
    { key: 'secret', ok: f.hasSecret, label: 'App secret saved',
      detail: f.hasSecret ? '' : 'Without it every message from Meta is dropped, because the app cannot tell it really comes from Meta.' },
    { key: 'callback', ok: callbackOk, label: 'Meta knows where to send messages',
      detail: callbackOk ? '' : cb === undefined ? (f.hasSecret ? 'Could not be read from Meta.' : 'Checked once the App secret is saved.')
        : !cb ? 'No callback URL is set in the Meta app.' : cb.url !== f.webhookUrl ? `The Meta app sends to another address: ${cb.url}`
          : !cb.active ? 'The webhook is switched off at Meta.' : `Not subscribed to: ${missing.join(', ')}` },
    { key: 'account', ok: f.accountSubscribed ?? null, label: 'The WhatsApp account is linked to this Meta app',
      detail: f.accountSubscribed ? '' : f.accountSubscribed === undefined ? 'Could not be read from Meta.' : 'Its numbers do not pass their messages to this app yet.' },
    { key: 'message', ok: f.messageLastAt ? true : null, label: 'A real message has arrived',
      detail: f.messageLastAt ? '' : 'None yet. Meta delivers real messages only once the app is published (Meta app → Publish).' },
  ];
}
