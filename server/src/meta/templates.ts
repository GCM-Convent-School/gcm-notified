import { renderMessage } from '../campaigns/render';

// Message templates for the Meta WhatsApp Cloud API. Meta only delivers pre-approved templates (outside a
// 24-hour chat window), so each Special notification has one fixed template here: submit it from
// Settings → Meta Cloud API, and once Meta approves it the notification can switch to the Meta engine.
// Text stays factual and about the parent's own child (no offers, no promotion) so marks and fees qualify as UTILITY.

export type Use = 'marks_batch' | 'marks_manual' | 'fees' | 'birthday';
export const USES: Use[] = ['marks_batch', 'marks_manual', 'fees', 'birthday'];
export const USE_LABEL: Record<Use, string> = {
  marks_batch: 'Marks summaries (batch schedules)', marks_manual: 'Marks (manual)', fees: 'Fee reminders', birthday: 'Birthday wishes',
};

export interface Param {
  expr: string;          // filled from the same variables as the WAHA message, e.g. "{{student_name}}"
  example: string;       // shown to Meta's reviewers
  fallback?: string;     // Meta refuses empty parameters
  max?: number;
}
export interface TemplateDef {
  name: string; language: string; category: 'UTILITY' | 'MARKETING';
  body: string; footer?: string; params: Param[];
  /** A link button whose last part is filled per message: `${PUBLIC_URL}${path}<value>` (Meta allows the variable only at the end). */
  button?: { text: string; path: string; param: Param };
  note?: string;
}

/** The dashboard's public address (PUBLIC_URL): link buttons point here. */
export const publicBase = () => (process.env.PUBLIC_URL || 'http://localhost:3000').replace(/\/$/, '');

export const TEMPLATES: Record<string, TemplateDef> = {
  // Batch summaries and manual marks: subject-wise marks with ranks, the class rank and its movement, the
  // monthly average, and a button to the child's full score card. Factual and about the parent's own child: UTILITY.
  gcm_marks_report: {
    name: 'gcm_marks_report', language: 'en', category: 'UTILITY',
    body: 'Dear Parent,\n\nThis is the marks report from the school for {{1}}, class {{2}}.\n\nPeriod: {{3}}\nSubject-wise marks: {{4}}\nTotal: {{5}}\nClass standing: {{6}}\nMonthly average: {{7}}\n\nTap "View score card" below for the full report card. Please contact the class teacher if you have any question about these marks.',
    footer: 'GCM Convent School',
    params: [
      { expr: '{{student_name}}', example: 'Aarav Sharma' },
      // The body reads "…, class {{2}}.", so the fallback must read well after the word "class"
      { expr: '{{#if section}}{{section}}{{else}}{{class}}{{/if}}', example: '5TH A', fallback: 'not on record', max: 40 },
      { expr: '{{period}}', example: '7 Dec 2026 – 13 Dec 2026', fallback: 'latest marks', max: 80 },
      { expr: '{{marks}}', example: 'Maths – FA2 (10 Dec): 18/20 (90%) · rank 3 of 64; Science – average 16.5/20 (83%) over 2 tests · rank 5 of 64', max: 600 },
      { expr: '{{total}} / {{max}} ({{percent}}%)', example: '34.5 / 40 (86%)' },
      { expr: '{{rank_text}}', example: 'rank 4 of 64 in 5TH, ▲ up 2 places since last week (was 6th)', fallback: 'shared once the whole class has been marked', max: 200 },
      { expr: '{{month_text}}', example: "84% (Excellent) — ▲ up 12% from last month's 72% (Average → Excellent)", fallback: 'shown once a few tests have been marked this month', max: 160 },
    ],
    button: { text: 'View score card', path: '/s/', param: { expr: '{{scorecard_token}}', example: 'k3Jd8sLq0pXa2mNv7RtY4wZe' } },
  },
  gcm_fee_reminder: {
    name: 'gcm_fee_reminder', language: 'en', category: 'UTILITY',
    body: 'Dear Parent,\n\nThis is a reminder that fees of {{1}} are pending for {{2}}, class {{3}}.\nDetails: {{4}}\nEarliest due date: {{5}}\n\nPlease pay at the school office at the earliest. Kindly ignore this message if already paid.',
    footer: 'GCM Convent School',
    params: [
      { expr: '{{amount}}', example: '₹6,000' },
      { expr: '{{student_name}}', example: 'Aarav Sharma' },
      { expr: '{{class}}', example: '5TH', fallback: 'not on record', max: 40 },
      { expr: '{{fee_list}}', example: 'Tuition fee Term 2: ₹4,500; Transport fee Dec: ₹1,500', max: 600 },
      { expr: '{{due_date}}', example: '10 Dec 2026', fallback: 'as per the fee schedule' },
    ],
  },
  // Meta files greetings under MARKETING. Worded as a factual note from the child's school record (no offer,
  // no promotion) it has the best chance as UTILITY; if Meta still re-classifies it, the status shows here.
  gcm_birthday_wish: {
    name: 'gcm_birthday_wish', language: 'en', category: 'UTILITY',
    body: 'Dear Parent,\n\nAs per the school record, today is the birthday of {{1}}, class {{2}}. The class teacher and the school send their best wishes for good health and a long, happy life.\n\nThis is an automated message from the school office.',
    footer: 'GCM Convent School',
    params: [{ expr: '{{student_name}}', example: 'Aarav Sharma' }, { expr: '{{#if section}}{{section}}{{else}}{{class}}{{/if}}', example: '5TH A', fallback: 'not on record', max: 40 }],
    note: 'Submitted as UTILITY with factual wording. Meta often counts any birthday greeting as MARKETING — if it is rejected or re-classified, keep birthdays on WAHA.',
  },
  // Inbox: after 24 hours only a template can reach a parent. This one answers what they asked.
  gcm_reply_followup: {
    name: 'gcm_reply_followup', language: 'en', category: 'UTILITY',
    body: 'Dear Parent,\n\nThis is the school office replying to your recent WhatsApp message.\n\n{{1}}\n\nYou can reply to this message if you have any further question.',
    footer: 'GCM Convent School',
    params: [{ expr: '{{reply}}', example: 'The fee receipt for Term 2 is ready. Please collect it from the accounts office between 9 am and 1 pm.', max: 876 }],   // 1024 minus the fixed text
    note: 'For the Inbox: answering a parent more than 24 hours after they wrote.',
  },
};

export const TEMPLATE_FOR: Record<Use, string> = {
  marks_batch: 'gcm_marks_report', marks_manual: 'gcm_marks_report', fees: 'gcm_fee_reminder', birthday: 'gcm_birthday_wish',
};

/**
 * A parameter as Meta accepts it: one line (no new lines or tabs, never more than 4 spaces in a row), not empty.
 * Lists ("• Maths: 18/20" on separate lines) become "Maths: 18/20; Science: 15/20".
 */
export function cleanParam(raw: string, fallback = '-', max = 300): string {
  let s = String(raw ?? '')
    .split(/\r?\n/).map((l) => l.replace(/^\s*[•·\-*]\s+/, '').trim()).filter(Boolean).join('; ')
    .replace(/\t/g, ' ').replace(/ {2,}/g, ' ').trim();
  if (!s) s = fallback;
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

/** Meta refuses a template message whose filled-in body is longer than this (error 132005). The footer is separate. */
export const MAX_BODY = 1024;

/** Length of the body once its {{n}} slots are filled, counted the way Meta counts (characters, not bytes). */
export function filledLength(body: string, params: string[]): number {
  return [...body.replace(/{{\s*(\d+)\s*}}/g, (_, n) => params[Number(n) - 1] ?? '')].length;
}

/** The parameter values for one recipient, from the same variables the WAHA message uses. */
export function fillParams(def: TemplateDef, vars: Record<string, unknown>): string[] {
  const out = def.params.map((p) => cleanParam(renderMessage(p.expr, vars), p.fallback, p.max));
  // Too long for Meta: shorten the long list (marks, fee items) rather than have the whole message refused
  const over = filledLength(def.body, out) - MAX_BODY;
  if (over > 0) {
    const i = def.params.reduce((best, p, j) => (p.max && (best < 0 || p.max > (def.params[best].max ?? 0)) ? j : best), -1);
    if (i >= 0) out[i] = cleanParam(out[i], def.params[i].fallback, Math.max(20, [...out[i]].length - over));
  }
  return out;
}

/** The per-message end of the link button (e.g. the score card code), or null when the template has none. */
export function fillButton(def: TemplateDef, vars: Record<string, unknown>): string | null {
  return def.button ? cleanParam(renderMessage(def.button.param.expr, vars), 'none', 200) : null;
}

/** What the parent will read — kept on the message so reports and previews show the real text (and the button's link). */
export function previewText(def: TemplateDef, params: string[], button?: string | null): string {
  const body = def.body.replace(/{{(\d+)}}/g, (_, n) => params[Number(n) - 1] ?? '');
  const text = def.footer ? `${body}\n\n${def.footer}` : body;
  return def.button ? `${text}\n\n🔗 ${def.button.text}: ${publicBase()}${def.button.path}${button ?? ''}` : text;
}

/** The create-template request Meta expects, with example values for the reviewers. */
export function createPayload(def: TemplateDef, base = publicBase()) {
  const components: { type: string; text?: string; example?: { body_text: string[][] }; buttons?: unknown[] }[] = [
    { type: 'BODY', text: def.body, example: { body_text: [def.params.map((p) => p.example)] } },
    ...(def.footer ? [{ type: 'FOOTER', text: def.footer }] : []),
  ];
  if (def.button) {
    components.push({ type: 'BUTTONS', buttons: [{
      type: 'URL', text: def.button.text, url: `${base}${def.button.path}{{1}}`, example: [`${base}${def.button.path}${def.button.param.example}`],
    }] });
  }
  return { name: def.name, language: def.language, category: def.category, allow_category_change: false, components };
}
