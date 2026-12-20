import { renderMessage } from '../campaigns/render';

// Message templates for the Meta WhatsApp Cloud API. Meta only delivers pre-approved templates (outside a
// 24-hour chat window), so each Special notification has one fixed template here: submit it from
// Settings → Meta Cloud API, and once Meta approves it the notification can switch to the Meta engine.
// Text stays factual and about the parent's own child (no offers, no promotion) so marks and fees qualify as UTILITY.

export type Use = 'marks_daily' | 'marks_weekly' | 'marks_batch' | 'marks_manual' | 'fees' | 'birthday';
export const USES: Use[] = ['marks_daily', 'marks_weekly', 'marks_batch', 'marks_manual', 'fees', 'birthday'];
export const USE_LABEL: Record<Use, string> = {
  marks_daily: 'Daily Marks Report', marks_weekly: 'Weekly Marks Report', marks_batch: 'Batch marks summaries', marks_manual: 'Marks (manual)', fees: 'Fee reminders', birthday: 'Birthday wishes',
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
  note?: string;
}

const MARKS_PARAMS: Param[] = [
  { expr: '{{student_name}}', example: 'Aarav Sharma' },
  // The body reads "…, class {{2}}.", so the fallback must read well after the word "class"
  { expr: '{{#if section}}{{section}}{{else}}{{class}}{{/if}}', example: '5TH A', fallback: 'not on record', max: 40 },
  { expr: '{{period}}', example: 'Marks added on 12 Dec 2026', fallback: 'Latest marks', max: 80 },
  { expr: '{{marks}}', example: 'Maths Unit Test (10 Dec): 18/20; Science Unit Test (11 Dec): 15/20', max: 600 },
  { expr: '{{total}} / {{max}} ({{percent}}%)', example: '33 / 40 (82.5%)' },
  { expr: '{{rank_line}}', example: 'Class rank: 3 of 32 in 5TH A', fallback: 'Class rank is shared once the whole class has been marked.', max: 160 },
];

export const TEMPLATES: Record<string, TemplateDef> = {
  gcm_marks_update: {
    name: 'gcm_marks_update', language: 'en', category: 'UTILITY',
    body: 'Dear Parent,\n\nThis is an academic update from the school for {{1}}, class {{2}}.\n\nUpdate: {{3}}\nMarks: {{4}}\nTotal: {{5}}\nRemarks: {{6}}\n\nPlease contact the class teacher if you have any question about these marks.',
    footer: 'GCM Convent School', params: MARKS_PARAMS,
  },
  gcm_marks_weekly: {
    name: 'gcm_marks_weekly', language: 'en', category: 'UTILITY',
    body: 'Dear Parent,\n\nThis is the weekly academic summary from the school for {{1}}, class {{2}}.\n\nWeek: {{3}}\nMarks: {{4}}\nTotal this week: {{5}}\nRemarks: {{6}}\n\nPlease contact the class teacher if you have any question about these marks.',
    footer: 'GCM Convent School', params: MARKS_PARAMS.map((p, i) => (i === 2 ? { ...p, example: '7 Dec 2026 – 13 Dec 2026', fallback: 'this week' } : p)),
  },
  // Batch schedules run weekly, every N days or monthly, so the wording names no period length
  gcm_marks_summary: {
    name: 'gcm_marks_summary', language: 'en', category: 'UTILITY',
    body: 'Dear Parent,\n\nThis is the marks summary from the school for {{1}}, class {{2}}.\n\nPeriod: {{3}}\nMarks: {{4}}\nTotal: {{5}}\nRemarks: {{6}}\n\nPlease contact the class teacher if you have any question about these marks.',
    footer: 'GCM Convent School', params: MARKS_PARAMS.map((p, i) => (i === 2 ? { ...p, example: '4 Dec 2026 – 17 Dec 2026', fallback: 'since the last summary' } : p)),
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
  marks_daily: 'gcm_marks_update', marks_manual: 'gcm_marks_update', marks_weekly: 'gcm_marks_weekly', marks_batch: 'gcm_marks_summary', fees: 'gcm_fee_reminder', birthday: 'gcm_birthday_wish',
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

/** What the parent will read — kept on the message so reports and previews show the real text. */
export function previewText(def: TemplateDef, params: string[]): string {
  const body = def.body.replace(/{{(\d+)}}/g, (_, n) => params[Number(n) - 1] ?? '');
  return def.footer ? `${body}\n\n${def.footer}` : body;
}

/** The create-template request Meta expects, with example values for the reviewers. */
export function createPayload(def: TemplateDef) {
  return {
    name: def.name, language: def.language, category: def.category, allow_category_change: false,
    components: [
      { type: 'BODY', text: def.body, example: { body_text: [def.params.map((p) => p.example)] } },
      ...(def.footer ? [{ type: 'FOOTER', text: def.footer }] : []),
    ],
  };
}
