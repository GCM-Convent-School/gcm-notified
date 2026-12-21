// When a batch schedule runs. Pure functions (no database, no clock unless passed in) so they are unit-tested.
// The date maths is the campaign scheduler's (occursOn / upcoming in campaigns/schedule.ts): a recurrence is
// turned into a RepeatSchedule, the same way fee reminders do it (feesSchedule in build.ts).

import { addDays, atLocal, localDay, occursOn, RepeatSchedule, upcoming, weekday } from '../campaigns/schedule';
import { hhmmToMinutes } from '../common/time';

export type Recurrence =
  | { mode: 'weekly'; days: number[] }                   // 0 = Sunday; e.g. [5] every Friday, [1, 4] Mon + Thu
  | { mode: 'every'; every: number; start: string }      // every N days counted from `start` (the first run)
  | { mode: 'monthly'; day: number | 'last' };           // day of the month; 31 = the month's last day in shorter months

export interface Timing { recurrence: Recurrence; time: string; skipHolidays: boolean }

export const CATCH_UP_MIN = 3 * 60;   // app was down at run time: still run within 3 hours, else the slot is missed
export const MAX_WINDOW_DAYS = 31;    // a summary never reaches back further than this

const isDay = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
export const isHm = (s: unknown): s is string => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);

/** Validates a recurrence from the dashboard. Throws Error with a readable message. */
export function cleanRecurrence(r: any, today: string): Recurrence {
  if (r?.mode === 'weekly') {
    const days = [...new Set((Array.isArray(r.days) ? r.days : []).map(Number).filter((d: number) => Number.isInteger(d) && d >= 0 && d <= 6))].sort() as number[];
    if (!days.length) throw new Error('Pick at least one day of the week');
    return { mode: 'weekly', days };
  }
  if (r?.mode === 'every') {
    const every = Math.round(Number(r.every));
    if (!(every >= 1 && every <= 90)) throw new Error('"Every N days" needs N between 1 and 90');
    return { mode: 'every', every, start: isDay(r.start) ? r.start : today };
  }
  if (r?.mode === 'monthly') {
    const day = r.day === 'last' ? 'last' : Math.round(Number(r.day));
    if (day !== 'last' && !(day >= 1 && day <= 31)) throw new Error('Choose a day of the month (1–31)');
    return { mode: 'monthly', day };
  }
  throw new Error('Choose how often it repeats');
}

/** As a campaign RepeatSchedule, so its occurrence maths is reused. */
export function toRepeat(t: Timing): RepeatSchedule {
  const r = t.recurrence;
  const base = { mode: 'repeat' as const, time: { type: 'exact' as const, at: t.time }, end: { type: 'never' as const }, skipHolidays: t.skipHolidays };
  if (r.mode === 'weekly') return { ...base, freq: 'days', days: r.days, startDate: '2000-01-01' };
  if (r.mode === 'every') return { ...base, freq: 'every', every: r.every, startDate: r.start };
  return { ...base, freq: 'monthly', monthDay: r.day, startDate: '2000-01-01' };
}

/** The next `count` run times strictly after `after` (holiday days are left out when skipHolidays). */
export function nextSlots(t: Timing, after: Date, holidays: Set<string>, count = 1): Date[] {
  return upcoming(toRepeat(t), after, count, holidays).map((r) => r.at!);
}
export const nextSlot = (t: Timing, after: Date, holidays: Set<string>): Date | null => nextSlots(t, after, holidays, 1)[0] ?? null;

/** The latest run time strictly before `before` (at most ~13 months back), or null if there is none (e.g. before the start date). */
export function previousSlot(t: Timing, before: Date, holidays: Set<string>): Date | null {
  const s = toRepeat(t);
  const min = hhmmToMinutes(t.time);
  for (let i = 0, day = localDay(before); i < 400; i++, day = addDays(day, -1)) {
    if (!occursOn(s, day, holidays)) continue;
    const at = atLocal(day, min);
    if (at < before) return at;
  }
  return null;
}

/** Whether `at` is still a run time of this timing (false after the recurrence or time was edited, or the day became a holiday). */
export function isSlot(t: Timing, at: Date, holidays: Set<string>): boolean {
  const day = localDay(at);
  return occursOn(toRepeat(t), day, holidays) && atLocal(day, hhmmToMinutes(t.time)).getTime() === at.getTime();
}

/** Longest normal gap between two runs, in days (a weekly Mon + Thu batch: 4). */
export function periodDays(r: Recurrence): number {
  if (r.mode === 'every') return r.every;
  if (r.mode === 'monthly') return 31;
  const d = r.days;
  return Math.max(...d.map((x, i) => (i + 1 < d.length ? d[i + 1] - x : d[0] + 7 - x)));
}

export const PREPARE_WINDOW_MIN = 120;   // a batch that prepares early keeps retrying for this long after its slot…
export const RETRY_EVERY_MIN = 15;       // …this often, and never past its send time

/** When a scheduled run's messages go out: for a batch that prepares early, the slot's day at the send time; null = straight away. */
export function sendAtFor(prepareTime: string | null, sendTime: string, slot: Date | null, now: Date): Date | null {
  if (!prepareTime || !slot) return null;
  const at = atLocal(localDay(slot), hhmmToMinutes(sendTime));
  return at > now ? at : null;
}

/** When to try a failed early preparation again: every 15 minutes for 2 hours after the slot, never past the send time. Null = give up. */
export function retryAt(prepareTime: string | null, sendTime: string, slot: Date | null, now: Date): Date | null {
  if (!prepareTime || !slot) return null;
  const end = Math.min(slot.getTime() + PREPARE_WINDOW_MIN * 60_000, atLocal(localDay(slot), hhmmToMinutes(sendTime)).getTime());
  const next = now.getTime() + RETRY_EVERY_MIN * 60_000;
  return next < end ? new Date(next) : null;
}

/** What the scheduler does with a schedule whose stored next slot is `slot`, at `now`. */
export function dueAction(t: Timing, slot: Date, now: Date, holidays: Set<string>): 'wait' | 'run' | 'missed' | 'stale' {
  if (slot > now) return 'wait';
  if (!isSlot(t, slot, holidays)) return 'stale';                    // edited or now a holiday: move on without sending
  return (now.getTime() - slot.getTime()) / 60_000 > CATCH_UP_MIN ? 'missed' : 'run';
}

/**
 * The Frappe time range a run covers (strings "YYYY-MM-DD HH:MM:SS", app timezone).
 * Normally from the end of the batch's last successful run, so a missed or failed run rolls into this one.
 * That is ignored when it is older than 31 days or than `activeSince` (the batch was switched off in between):
 * then the run covers since the previous scheduled slot (`floor`), or one period when there is none —
 * a paused batch never sends a huge backlog.
 */
export function batchWindow(now: string, lastUntil: string | null, floor: string | null, period: number, activeSince: string | null): { since: string; until: string } {
  const back = (n: number) => `${addDays(now.slice(0, 10), -n)}${now.slice(10)}`;
  const cap = back(MAX_WINDOW_DAYS);
  const oldest = activeSince && activeSince > cap ? activeSince : cap;
  const from = floor && floor < now ? (floor > cap ? floor : cap) : back(Math.min(period, MAX_WINDOW_DAYS));
  return { since: lastUntil && lastUntil >= oldest && lastUntil <= now ? lastUntil : from, until: now };
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const fmtDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const ordinal = (n: number) => `${n}${[11, 12, 13].includes(n % 100) ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;

/** "every Friday at 17:00", "every 14 days from 18 Dec 2026 at 17:00", "on the 1st of every month at 09:00". */
export function describe(t: Timing): string {
  const r = t.recurrence;
  const when = r.mode === 'weekly'
    ? r.days.length === 7 ? 'every day' : `every ${r.days.map((d) => DAY_NAMES[d]).join(', ').replace(/, ([^,]*)$/, ' and $1')}`
    : r.mode === 'every' ? `${r.every === 1 ? 'every day' : `every ${r.every} days`} from ${fmtDay(r.start)}${r.every % 7 === 0 ? ` (${DAY_NAMES[weekday(r.start)]}s)` : ''}`
      : r.day === 'last' ? 'on the last day of every month' : `on the ${ordinal(r.day)} of every month`;
  return `${when} at ${t.time}${t.skipHolidays ? ', not on holidays' : ''}`;
}
