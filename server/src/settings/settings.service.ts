import { BadRequestException, Injectable } from '@nestjs/common';
import { Db } from '../db/db.service';
import type { RecipientMode } from '../campaigns/render';
import { cleanRule, NumberRule, PRIMARY_RULE } from '../contacts/rules';
import { checkTemplate } from '../campaigns/render';
import { DEFAULT_LINES, DEFAULT_RULES, Lines, RankRules } from '../oneclick/marks';

export interface SpeedPreset { delayMinMs: number; delayMaxMs: number; burstMin: number; burstMax: number; burstPauseMinMs: number; burstPauseMaxMs: number }

/** What a message is for. Decides which number(s) are used, speed, quiet hours and whether STOP is overridden. */
export interface MessageType {
  key: string; name: string; icon: string;
  rule: NumberRule;                 // own lists: default number rule (lists and people can override)
  school: RecipientMode;            // school (Frappe) students: which parent(s)
  speed: 'urgent' | 'normal' | 'safe';
  quietHours: boolean;              // respect quiet hours
  overrideOptOut: boolean;          // also send to people who replied STOP (emergencies only)
}

export interface AppSettings {
  quietHours: { enabled: boolean; start: string; end: string };
  speedPresets: Record<'urgent' | 'normal' | 'safe', SpeedPreset>;
  defaultMaxCap: number;
  primaryParent: 'father' | 'mother';
  optOutKeywords: string[];
  optOutReply: string;
  alerts: { adminPhone: string; email: string; whatsapp: boolean; emailEnabled: boolean };
  frappe: { academicYear: string; excludePrograms: string[]; syncEveryHours: number };
  autoPause: { failureRatePct: number; minSamples: number };
  privacy: { maskPhones: boolean; rehideSeconds: number };
  messageTypes: MessageType[];
  frequencyCap: { perDay: number };   // messages per person per day across all campaigns (0 = off; emergencies exempt)
  holidays: string[];                  // extra holidays (YYYY-MM-DD) on top of Frappe's Holiday List
  waCheck: { enabled: boolean; everyDays: number; perHour: number };   // background "is this number on WhatsApp?" check
  // public send API: requests per key per minute; queued API messages older than expireMinutes are dropped
  // (0 = never) and they go out at the pace of the `speed` preset, so a backlog never leaves in one burst
  api: { perMinute: number; expireMinutes: number; speed: 'urgent' | 'normal' | 'safe' };
  oneClick: { marks: { template: string }; fees: { template: string } };
  marksReport: MarksReportSettings;    // rank rules + lines for all marks messages, and the manual marks message (the Daily report is gone)
  feesReport: FeesReportSettings;      // scheduled fee reminders (message: oneClick.fees.template, shared with manual fees)
  birthdays: BirthdaySettings;         // birthday wishes to both parents, early in the morning of the birthday
  marksWeekly: MarksWeeklySettings;    // the old Weekly Marks Report (removed — batch schedules replace it); kept so saved settings still read
  inbox: InboxSettings;                // parents' WhatsApp replies: alerts, quick replies, automatic answers
  engines: Engines;                    // which engine sends each Special notification: WAHA (our numbers) or Meta Cloud API (approved templates)
  queue: QueueSettings;                // campaign messages that waited too long are dropped instead of sent late (API: api.expireMinutes)
  seededTypes: string[];               // default message types already added once (a removed one is not re-added)
}

export interface AutoReplyRule { keywords: string[]; reply: string }
export interface InboxSettings {
  alerts: boolean;                     // tell the admin (WhatsApp / email) about new replies
  alertEveryMinutes: number;           // at most one alert per this many minutes, listing what came in
  quickReplies: string[];              // one click in the reply box
  autoReply: { enabled: boolean; rules: AutoReplyRule[] };
  away: { enabled: boolean; start: string; end: string; days: number[]; text: string };   // office hours; outside them the away text goes out
  autoReplyEveryHours: number;         // one automatic answer per person per this many hours
  storageLimitMb: number;              // above this, old conversations are deleted: not useful → untagged → useful → still open
  autoCleanup: boolean;
}
export const DEFAULT_INBOX: InboxSettings = {
  alerts: false, alertEveryMinutes: 30,
  quickReplies: [
    'Thank you for your message. We will get back to you shortly.',
    'Noted, thank you.',
    'Please contact the school office at the earliest.',
  ],
  autoReply: { enabled: false, rules: [{ keywords: ['fees', 'fee'], reply: 'Thank you. For fee details please visit the school office between 9 am and 1 pm, or reply here and we will get back to you.' }] },
  away: { enabled: false, start: '08:00', end: '15:00', days: [1, 2, 3, 4, 5, 6], text: 'Thank you for your message. The school office is closed right now — we will reply during office hours.' },
  autoReplyEveryHours: 12,
  storageLimitMb: 150,
  autoCleanup: true,
};

export type Engine = 'waha' | 'meta';
export interface Engines { marks_batch: Engine; marks_manual: Engine; fees: Engine; birthday: Engine }
export const DEFAULT_ENGINES: Engines = { marks_batch: 'waha', marks_manual: 'waha', fees: 'waha', birthday: 'waha' };

/** The removed Weekly Marks Report's settings (no longer used). */
export interface MarksWeeklySettings {
  enabled: boolean;
  day: number;                         // 0 = Sunday
  time: string;                        // HH:MM, app timezone
  skipHolidays: boolean;
  template: string;
}

/** Marks messages: the rank rules and lines (all marks messages) and the manual marks message. The time/day fields belonged to the removed Daily Marks Report. */
export interface MarksReportSettings {
  enabled: boolean;
  time: string;                        // HH:MM, app timezone
  days: number[];                      // 0 = Sunday
  skipHolidays: boolean;
  startFrom: string;                   // Frappe datetime: the first run reads results added after this (set when first switched on)
  rules: RankRules;
  lines: Lines;
  template: string;
}

/** Fee reminders on a schedule: chosen weekdays, or every N days from a start date. Fathers only. */
export interface FeesReportSettings {
  enabled: boolean;
  time: string;                        // HH:MM, app timezone
  repeat: 'weekly' | 'every';
  days: number[];                      // weekly: 0 = Sunday
  every: number;                       // every N days, counted from startDate
  startDate: string;                   // YYYY-MM-DD (set when first switched on)
  skipHolidays: boolean;
  dueWithinDays: number | null;        // only fees due within this many days from the run (0 = overdue/due today); null = all outstanding
  minAmount: number;                   // skip students owing less than this (₹)
}

export interface QueueSettings {
  campaignMaxWaitHours: number;        // campaign messages, counted from when they were due (0 = never; daily limits can make them wait on purpose)
}

export interface BirthdaySettings {
  enabled: boolean;
  time: string;                        // HH:MM, app timezone — ignores quiet hours, so 00:01 wishes go out at midnight
  templates: string[];                 // 1–5 wishes; each child gets one, rotated so neighbours and siblings differ
}

// Variables: {{first_name}} {{student_name}} {{class}} {{section}} {{parent_name}} {{age}} {{age_th}} (age only when the DOB looks right)
export const BIRTHDAY_TEMPLATES = [
  `🎂 *Happy Birthday, {{first_name}}!* 🎉

Dear Parent,
The entire GCM Convent School family sends warm wishes to *{{student_name}}* on {{#if age_th}}this {{age_th}} birthday{{else}}this special day{{/if}}. May God bless {{first_name}} with a long, healthy and happy life, full of learning and laughter.

With love,
— GCM Convent School`,
  `🎉 Many happy returns of the day, *{{first_name}}*! 🎈

Today is all about you. We wish you a long life, good health and success in everything you do. Keep shining and keep smiling!

Warm wishes from your teachers and friends at GCM Convent School 🌟`,
  `Dear Parent,

Wishing *{{student_name}}* ({{class}}) a very Happy Birthday! 🎂
May this year bring {{first_name}} joy, wisdom and wonderful memories, and may {{first_name}} be blessed with a long and happy life.

— Team GCM Convent School`,
  `🌟 *Happy Birthday {{first_name}}!* 🌟

{{#if age}}{{age}} years of smiles — and many, many more to come!{{else}}Here's to many, many more happy years!{{/if}} May all your dreams come true, and may you be blessed with health, happiness and a long life.

Have a wonderful day! 🎁
— GCM Convent School`,
  `🎈 Happy Birthday, *{{first_name}}*! 🎈

On your special day, the whole GCM Convent School family prays for your long life, good health and a bright future. May you keep growing in knowledge and kindness every year.

Enjoy your day! 🎂`,
];

export const STATEMENT_TEMPLATE = `Dear Parent,

*{{student_name}}* ({{section}}) — {{period}}:

{{marks}}

*Total: {{total}} / {{max}} ({{percent}}%)*
{{rank_line}}
{{monthly_line}}

📄 Full score card: {{scorecard_link}}

— GCM Convent School`;

/** The manual marks message before subject-wise marks and the score card: still on it → the new default. */
const OLD_STATEMENT_TEMPLATE = `Dear Parent,

*{{student_name}}* ({{section}}) — {{period}}:

{{marks}}

*Total: {{total}} / {{max}} ({{percent}}%)*
{{rank_line}}

— GCM Convent School`;

export const MARKS_TEMPLATE = `Dear Parent,

*{{student_name}}* ({{class}}) — *{{exam}}* result:

{{marks}}

*Total: {{total}} / {{max}} ({{percent}}%)*

— GCM Convent School`;

export const WEEKLY_TEMPLATE = `Dear Parent,

Weekly marks summary of *{{student_name}}* ({{section}}) — {{period}}:

{{marks}}

*Total this week: {{total}} / {{max}} ({{percent}}%)*
{{rank_line}}

— GCM Convent School`;

export const FEES_TEMPLATE = `Dear Parent,

This is a gentle reminder that fees of *{{amount}}* are pending for *{{student_name}}* ({{class}}).

{{fee_list}}

Please pay at the school office at the earliest. Kindly ignore this message if already paid.

— GCM Convent School`;

export const DEFAULT_SETTINGS: AppSettings = {
  quietHours: { enabled: true, start: '22:00', end: '06:00' },
  speedPresets: {
    urgent: { delayMinMs: 1000, delayMaxMs: 3000, burstMin: 40, burstMax: 60, burstPauseMinMs: 30_000, burstPauseMaxMs: 60_000 },
    normal: { delayMinMs: 3000, delayMaxMs: 8000, burstMin: 25, burstMax: 40, burstPauseMinMs: 60_000, burstPauseMaxMs: 180_000 },
    safe: { delayMinMs: 8000, delayMaxMs: 20000, burstMin: 20, burstMax: 30, burstPauseMinMs: 120_000, burstPauseMaxMs: 300_000 },
  },
  defaultMaxCap: 1000,
  primaryParent: 'father',
  optOutKeywords: ['stop', 'unsubscribe'],
  optOutReply: 'You have been unsubscribed and will not receive further messages from this number.',
  alerts: { adminPhone: '', email: '', whatsapp: true, emailEnabled: true },
  frappe: { academicYear: '', excludePrograms: ['Dummy', 'Dummy class'], syncEveryHours: 6 },
  autoPause: { failureRatePct: 5, minSamples: 20 },
  privacy: { maskPhones: true, rehideSeconds: 30 },
  frequencyCap: { perDay: 3 },
  holidays: [],
  waCheck: { enabled: true, everyDays: 7, perHour: 200 },
  api: { perMinute: 60, expireMinutes: 30, speed: 'normal' },
  oneClick: { marks: { template: MARKS_TEMPLATE }, fees: { template: FEES_TEMPLATE } },
  birthdays: { enabled: false, time: '00:01', templates: BIRTHDAY_TEMPLATES },
  queue: { campaignMaxWaitHours: 0 },
  marksWeekly: { enabled: false, day: 6, time: '17:00', skipHolidays: false, template: WEEKLY_TEMPLATE },
  engines: DEFAULT_ENGINES,
  inbox: DEFAULT_INBOX,
  feesReport: { enabled: false, time: '10:00', repeat: 'weekly', days: [1], every: 7, startDate: '', skipHolidays: true, dueWithinDays: null, minAmount: 0 },
  marksReport: { enabled: false, time: '19:00', days: [1, 2, 3, 4, 5, 6], skipHolidays: true, startFrom: '', rules: DEFAULT_RULES, lines: DEFAULT_LINES, template: STATEMENT_TEMPLATE },
  seededTypes: ['notice', 'invitation', 'fees', 'greeting', 'reminder', 'sos', 'academic'],
  messageTypes: [
    { key: 'notice', name: 'Notice', icon: '📢', rule: PRIMARY_RULE, school: 'primary', speed: 'normal', quietHours: true, overrideOptOut: false },
    { key: 'invitation', name: 'Invitation', icon: '💌', rule: PRIMARY_RULE, school: 'primary', speed: 'normal', quietHours: true, overrideOptOut: false },
    { key: 'academic', name: 'Academic', icon: '📝', rule: PRIMARY_RULE, school: 'primary', speed: 'normal', quietHours: true, overrideOptOut: false },
    { key: 'fees', name: 'Fees', icon: '💰', rule: PRIMARY_RULE, school: 'primary', speed: 'normal', quietHours: true, overrideOptOut: false },
    { key: 'greeting', name: 'Greeting', icon: '🎉', rule: PRIMARY_RULE, school: 'primary', speed: 'safe', quietHours: true, overrideOptOut: false },
    { key: 'reminder', name: 'Reminder', icon: '⏰', rule: PRIMARY_RULE, school: 'primary', speed: 'normal', quietHours: true, overrideOptOut: false },
    { key: 'sos', name: 'SOS / Emergency', icon: '🚨', rule: { use: 'all' }, school: 'all', speed: 'urgent', quietHours: false, overrideOptOut: true },
  ],
};

const SCHOOL_MODES: RecipientMode[] = ['primary', 'father', 'mother', 'both', 'student', 'all'];
const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);

/** Validates edited message types; keeps keys stable so campaigns and list rules stay linked. */
export function cleanMessageTypes(list: unknown): MessageType[] {
  if (!Array.isArray(list) || !list.length) throw new BadRequestException('Keep at least one message type');
  const seen = new Set<string>();
  return list.slice(0, 30).map((raw: any) => {
    const name = String(raw?.name ?? '').trim().slice(0, 40);
    if (!name) throw new BadRequestException('Every message type needs a name');
    let key = slug(String(raw?.key || name)) || 'type';
    for (let i = 2; seen.has(key); i++) key = `${slug(String(raw?.key || name))}-${i}`;
    seen.add(key);
    return {
      key, name, icon: String(raw?.icon ?? '').trim().slice(0, 4) || '✉️',
      rule: cleanRule(raw?.rule) ?? PRIMARY_RULE,
      school: SCHOOL_MODES.includes(raw?.school) ? raw.school : 'primary',
      speed: ['urgent', 'normal', 'safe'].includes(raw?.speed) ? raw.speed : 'normal',
      quietHours: raw?.quietHours !== false,
      overrideOptOut: raw?.overrideOptOut === true,
    };
  });
}

@Injectable()
export class SettingsService {
  private cache: AppSettings | null = null;
  constructor(private readonly db: Db) {}

  async get(): Promise<AppSettings> {
    if (this.cache) return this.cache;
    const row = await this.db.one<{ value: Partial<AppSettings> }>(`select value from settings where key = 'app'`);
    const merged = deepMerge(DEFAULT_SETTINGS, row?.value ?? {}) as AppSettings;
    // Saved settings keep their own list of types: add new default types once (e.g. Academic), never re-add a removed one
    const seeded = new Set(row?.value?.seededTypes ?? ['notice', 'invitation', 'fees', 'greeting', 'reminder', 'sos']);
    for (const t of DEFAULT_SETTINGS.messageTypes) {
      if (!seeded.has(t.key) && !merged.messageTypes.some((x) => x.key === t.key)) merged.messageTypes.push(t);
    }
    merged.seededTypes = DEFAULT_SETTINGS.seededTypes;
    this.cache = merged;
    return this.cache;
  }

  async messageType(key: string | null | undefined): Promise<MessageType | null> {
    const s = await this.get();
    return s.messageTypes.find((t) => t.key === key) ?? null;
  }

  /** A type the app itself relies on (1-Click uses academic / fees): the saved one, else its default. */
  async builtInType(key: 'academic' | 'fees' | 'greeting'): Promise<MessageType> {
    return (await this.messageType(key)) ?? DEFAULT_SETTINGS.messageTypes.find((t) => t.key === key)!;
  }

  async update(patch: Partial<AppSettings>): Promise<AppSettings> {
    const next = deepMerge(await this.get(), patch) as AppSettings;
    next.optOutKeywords = next.optOutKeywords.map((k) => k.trim().toLowerCase()).filter(Boolean);
    next.messageTypes = cleanMessageTypes(next.messageTypes);
    next.frequencyCap = { perDay: Math.max(0, Math.min(50, Math.round(Number(next.frequencyCap?.perDay) || 0))) };
    next.waCheck = {
      enabled: next.waCheck?.enabled !== false,
      everyDays: Math.max(1, Math.min(90, Math.round(Number(next.waCheck?.everyDays) || 7))),
      perHour: Math.max(10, Math.min(1000, Math.round(Number(next.waCheck?.perHour) || 200))),
    };
    const exp = Number(next.api?.expireMinutes);
    next.api = {
      perMinute: Math.max(1, Math.min(600, Math.round(Number(next.api?.perMinute) || 60))),
      expireMinutes: Number.isFinite(exp) ? Math.max(0, Math.min(1440, Math.round(exp))) : 30,
      speed: (['urgent', 'normal', 'safe'] as const).includes(next.api?.speed as any) ? next.api.speed : 'normal',
    };
    for (const k of ['marks', 'fees'] as const) {
      const t = String(next.oneClick?.[k]?.template ?? '').trim();
      try { checkTemplate(t); } catch (e) { throw new BadRequestException(`${k === 'marks' ? 'Marks' : 'Fees'} message: ${(e as Error).message}`); }
      next.oneClick[k] = { template: t || (k === 'marks' ? MARKS_TEMPLATE : FEES_TEMPLATE) };
    }
    next.marksReport = cleanMarksReport(next.marksReport);
    next.feesReport = cleanFeesReport(next.feesReport);
    next.birthdays = cleanBirthdays(next.birthdays);
    const w = next.marksWeekly ?? DEFAULT_SETTINGS.marksWeekly;
    const wt = String(w.template ?? '').trim();
    try { checkTemplate(wt); } catch (e) { throw new BadRequestException(`Weekly marks message: ${(e as Error).message}`); }
    next.marksWeekly = {
      enabled: !!w.enabled, day: Math.max(0, Math.min(6, Math.round(Number(w.day)))) || 0,
      time: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(w.time)) ? w.time : '17:00', skipHolidays: !!w.skipHolidays, template: wt || WEEKLY_TEMPLATE,
    };
    next.inbox = cleanInbox(next.inbox);
    next.engines = Object.fromEntries(Object.keys(DEFAULT_ENGINES).map((k) => [k, (next.engines as any)?.[k] === 'meta' ? 'meta' : 'waha'])) as unknown as Engines;
    const hours = (v: unknown, d: number) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.max(0, Math.min(720, Math.round(Number(v)))) : d);
    next.queue = { campaignMaxWaitHours: hours(next.queue?.campaignMaxWaitHours, 0) };   // 0 = never
    next.holidays = [...new Set((next.holidays ?? []).map((d) => String(d).trim()).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
    await this.db.query(
      `insert into settings(key, value, updated_at) values ('app', $1, now())
       on conflict (key) do update set value = excluded.value, updated_at = now()`,
      [JSON.stringify(next)],
    );
    this.cache = next;
    return next;
  }
}

const clamp = (v: unknown, lo: number, hi: number, d: number) => Math.max(lo, Math.min(hi, Math.round(Number(v) || d)));

export function cleanMarksReport(m: any): MarksReportSettings {
  const time = /^([01]?\d|2[0-3]):[0-5]\d$/.test(String(m?.time)) ? String(m.time).padStart(5, '0') : '19:00';
  const days = [...new Set((Array.isArray(m?.days) ? m.days : []).map(Number).filter((d: number) => d >= 0 && d <= 6))].sort() as number[];
  const raw = String(m?.template ?? '').trim();
  const template = !raw || raw === OLD_STATEMENT_TEMPLATE ? STATEMENT_TEMPLATE : raw;
  const lines = { rankLine: String(m?.lines?.rankLine ?? '').trim() || DEFAULT_LINES.rankLine, bottomLine: String(m?.lines?.bottomLine ?? '').trim() || DEFAULT_LINES.bottomLine };
  for (const [what, t] of [['message', template], ['rank line', lines.rankLine], ['note', lines.bottomLine]]) {
    try { checkTemplate(t); } catch (e) { throw new BadRequestException(`Marks ${what}: ${(e as Error).message}`); }
  }
  return {
    enabled: false, time, days, skipHolidays: m?.skipHolidays !== false,
    startFrom: /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(String(m?.startFrom)) ? String(m.startFrom).slice(0, 19) : '',
    rules: {
      minRanked: clamp(m?.rules?.minRanked, 2, 100, DEFAULT_RULES.minRanked),
      minEnteredPct: clamp(m?.rules?.minEnteredPct, 0, 100, DEFAULT_RULES.minEnteredPct),
      topPct: clamp(m?.rules?.topPct, 1, 100, DEFAULT_RULES.topPct),
    },
    lines, template,
  };
}

export function cleanFeesReport(f: any): FeesReportSettings {
  const time = /^([01]?\d|2[0-3]):[0-5]\d$/.test(String(f?.time)) ? String(f.time).padStart(5, '0') : '10:00';
  const repeat = f?.repeat === 'every' ? 'every' : 'weekly';
  const days = [...new Set((Array.isArray(f?.days) ? f.days : []).map(Number).filter((d: number) => d >= 0 && d <= 6))].sort() as number[];
  if (f?.enabled && repeat === 'weekly' && !days.length) throw new BadRequestException('Fee reminders: pick at least one day');
  const due = f?.dueWithinDays;
  return {
    enabled: !!f?.enabled, time, repeat, days, every: clamp(f?.every, 1, 90, 7),
    startDate: /^\d{4}-\d{2}-\d{2}$/.test(String(f?.startDate)) ? String(f.startDate) : '',
    skipHolidays: f?.skipHolidays !== false,
    dueWithinDays: due === null || due === '' || due === undefined ? null : Math.max(0, Math.min(365, Math.round(Number(due) || 0))),
    minAmount: Math.max(0, Math.round(Number(f?.minAmount) || 0)),
  };
}

export function cleanBirthdays(b: any): BirthdaySettings {
  const time = /^([01]?\d|2[0-3]):[0-5]\d$/.test(String(b?.time)) ? String(b.time).padStart(5, '0') : '00:01';
  const templates = (Array.isArray(b?.templates) ? b.templates : BIRTHDAY_TEMPLATES)
    .map((t: unknown) => String(t ?? '').replace(/\r\n/g, '\n').trim()).filter(Boolean).slice(0, 5) as string[];
  if (!templates.length) throw new BadRequestException('Birthday wishes: keep at least one message');
  templates.forEach((t, i) => {
    try { checkTemplate(t); } catch (e) { throw new BadRequestException(`Birthday message ${i + 1}: ${(e as Error).message}`); }
  });
  return { enabled: !!b?.enabled, time, templates };
}

function deepMerge(base: any, patch: any): any {
  if (Array.isArray(base) || Array.isArray(patch) || typeof base !== 'object' || typeof patch !== 'object' || !base || !patch) {
    return patch === undefined ? base : patch;
  }
  const out: any = { ...base };
  for (const k of Object.keys(patch)) out[k] = deepMerge(base[k], patch[k]);
  return out;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
export function cleanInbox(x: Partial<InboxSettings> | undefined): InboxSettings {
  const d = DEFAULT_INBOX;
  const v = x ?? {};
  const text = (t: unknown, max = 1000) => String(t ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
  const away = { ...d.away, ...(v.away ?? {}) };
  return {
    alerts: !!v.alerts,
    alertEveryMinutes: Math.max(5, Math.min(1440, Math.round(Number(v.alertEveryMinutes) || d.alertEveryMinutes))),
    quickReplies: (Array.isArray(v.quickReplies) ? v.quickReplies : d.quickReplies).map((q) => text(q)).filter(Boolean).slice(0, 30),
    autoReply: {
      enabled: !!v.autoReply?.enabled,
      rules: (Array.isArray(v.autoReply?.rules) ? v.autoReply!.rules : d.autoReply.rules)
        .map((r) => ({ keywords: [...new Set((Array.isArray(r?.keywords) ? r.keywords : String(r?.keywords ?? '').split(',')).map((k) => text(k, 60).toLowerCase()).filter(Boolean))], reply: text(r?.reply) }))
        .filter((r) => r.keywords.length && r.reply).slice(0, 30),
    },
    away: {
      enabled: !!away.enabled, start: HHMM.test(String(away.start)) ? away.start : d.away.start, end: HHMM.test(String(away.end)) ? away.end : d.away.end,
      days: [...new Set((Array.isArray(away.days) ? away.days : d.away.days).map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort(),
      text: text(away.text) || d.away.text,
    },
    autoReplyEveryHours: Math.max(1, Math.min(168, Math.round(Number(v.autoReplyEveryHours) || d.autoReplyEveryHours))),
    storageLimitMb: Math.max(10, Math.min(100_000, Math.round(Number(v.storageLimitMb) || d.storageLimitMb))),
    autoCleanup: v.autoCleanup !== false,
  };
}
