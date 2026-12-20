import { test } from 'node:test';
import assert from 'node:assert/strict';
import { atLocal } from '../campaigns/schedule';
import { batchWindow, cleanRecurrence, describe, dueAction, isSlot, nextSlot, nextSlots, periodDays, previousSlot, Timing } from './recurrence';

process.env.APP_TIMEZONE = 'Asia/Kolkata';
const none = new Set<string>();
const ist = (day: string, hhmm: string) => atLocal(day, Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)));
const days = (ds: Date[]) => ds.map((d) => d.toISOString());

test('weekly: every Friday 17:00 — same day before the time, next week after it', () => {
  const t: Timing = { recurrence: { mode: 'weekly', days: [5] }, time: '17:00', skipHolidays: false };
  // Wed 16 Dec 2026 → Fri 18 Dec
  assert.equal(nextSlot(t, ist('2026-12-16', '09:00'), none)!.toISOString(), ist('2026-12-18', '17:00').toISOString());
  assert.equal(nextSlot(t, ist('2026-12-18', '16:59'), none)!.toISOString(), ist('2026-12-18', '17:00').toISOString());
  // exactly at the slot or after it → the next Friday
  assert.equal(nextSlot(t, ist('2026-12-18', '17:00'), none)!.toISOString(), ist('2026-12-25', '17:00').toISOString());
  assert.equal(ist('2026-12-18', '17:00').toISOString(), '2026-12-18T11:30:00.000Z');
});

test('weekly: Mon + Thu, holidays skipped only when asked', () => {
  const t: Timing = { recurrence: { mode: 'weekly', days: [1, 4] }, time: '09:30', skipHolidays: true };
  const hol = new Set(['2026-12-24']);   // Thursday
  assert.deepEqual(days(nextSlots(t, ist('2026-12-20', '12:00'), hol, 3)),
    days([ist('2026-12-21', '09:30'), ist('2026-12-28', '09:30'), ist('2026-12-31', '09:30')]));
  assert.deepEqual(days(nextSlots({ ...t, skipHolidays: false }, ist('2026-12-20', '12:00'), hol, 2)),
    days([ist('2026-12-21', '09:30'), ist('2026-12-24', '09:30')]));
});

test('every 14 days from a start date: first run on the start date, then every second week', () => {
  const t: Timing = { recurrence: { mode: 'every', every: 14, start: '2026-12-18' }, time: '17:00', skipHolidays: false };
  assert.deepEqual(days(nextSlots(t, ist('2026-12-01', '00:00'), none, 3)),
    days([ist('2026-12-18', '17:00'), ist('2027-01-01', '17:00'), ist('2027-01-15', '17:00')]));
  assert.equal(nextSlot(t, ist('2026-12-20', '10:00'), none)!.toISOString(), ist('2027-01-01', '17:00').toISOString());
  // a skipped holiday is not moved: the next run is the one after
  const hol = new Set(['2027-01-01']);
  assert.equal(nextSlot({ ...t, skipHolidays: true }, ist('2026-12-20', '10:00'), hol)!.toISOString(), ist('2027-01-15', '17:00').toISOString());
});

test('monthly: day 31 falls on the last day of short months; "last" too', () => {
  const t: Timing = { recurrence: { mode: 'monthly', day: 31 }, time: '08:00', skipHolidays: false };
  assert.deepEqual(days(nextSlots(t, ist('2027-01-31', '09:00'), none, 3)),
    days([ist('2027-02-28', '08:00'), ist('2027-03-31', '08:00'), ist('2027-04-30', '08:00')]));
  const last: Timing = { ...t, recurrence: { mode: 'monthly', day: 'last' } };
  assert.equal(nextSlot(last, ist('2028-02-01', '00:00'), none)!.toISOString(), ist('2028-02-29', '08:00').toISOString());
  const first: Timing = { ...t, recurrence: { mode: 'monthly', day: 1 } };
  assert.equal(nextSlot(first, ist('2026-12-20', '00:00'), none)!.toISOString(), ist('2027-01-01', '08:00').toISOString());
});

test('previousSlot finds the run before, honouring holidays and the start date', () => {
  const fri: Timing = { recurrence: { mode: 'weekly', days: [5] }, time: '17:00', skipHolidays: true };
  assert.equal(previousSlot(fri, ist('2026-12-18', '17:00'), none)!.toISOString(), ist('2026-12-11', '17:00').toISOString());
  assert.equal(previousSlot(fri, ist('2026-12-18', '17:01'), none)!.toISOString(), ist('2026-12-18', '17:00').toISOString());
  assert.equal(previousSlot(fri, ist('2026-12-18', '17:00'), new Set(['2026-12-11']))!.toISOString(), ist('2026-12-04', '17:00').toISOString());
  const every: Timing = { recurrence: { mode: 'every', every: 14, start: '2026-12-18' }, time: '17:00', skipHolidays: false };
  assert.equal(previousSlot(every, ist('2026-12-18', '17:00'), none), null);
  assert.equal(previousSlot(every, ist('2027-01-01', '17:00'), none)!.toISOString(), ist('2026-12-18', '17:00').toISOString());
});

test('dueAction: wait, run within 3 hours, missed after, stale when edited or a holiday', () => {
  const t: Timing = { recurrence: { mode: 'weekly', days: [5] }, time: '17:00', skipHolidays: true };
  const slot = ist('2026-12-18', '17:00');
  assert.equal(dueAction(t, slot, ist('2026-12-18', '16:59'), none), 'wait');
  assert.equal(dueAction(t, slot, ist('2026-12-18', '17:00'), none), 'run');
  assert.equal(dueAction(t, slot, ist('2026-12-18', '20:00'), none), 'run');
  assert.equal(dueAction(t, slot, ist('2026-12-18', '20:01'), none), 'missed');
  assert.equal(dueAction(t, slot, ist('2026-12-18', '17:05'), new Set(['2026-12-18'])), 'stale');
  assert.equal(dueAction({ ...t, time: '18:00' }, slot, ist('2026-12-18', '17:05'), none), 'stale');
  assert.equal(isSlot(t, slot, none), true);
});

test('cleanRecurrence validates and normalises', () => {
  assert.deepEqual(cleanRecurrence({ mode: 'weekly', days: [5, '1', 5, 9] }, '2026-12-20'), { mode: 'weekly', days: [1, 5] });
  assert.throws(() => cleanRecurrence({ mode: 'weekly', days: [] }, '2026-12-20'), /at least one day/);
  assert.deepEqual(cleanRecurrence({ mode: 'every', every: '14' }, '2026-12-20'), { mode: 'every', every: 14, start: '2026-12-20' });
  assert.throws(() => cleanRecurrence({ mode: 'every', every: 0 }, '2026-12-20'), /between 1 and 90/);
  assert.deepEqual(cleanRecurrence({ mode: 'monthly', day: 'last' }, '2026-12-20'), { mode: 'monthly', day: 'last' });
  assert.throws(() => cleanRecurrence({ mode: 'monthly', day: 32 }, '2026-12-20'), /day of the month/);
  assert.throws(() => cleanRecurrence({ mode: 'cron' }, '2026-12-20'), /how often/);
});

test('periodDays and describe', () => {
  assert.equal(periodDays({ mode: 'weekly', days: [5] }), 7);
  assert.equal(periodDays({ mode: 'weekly', days: [1, 4] }), 4);
  assert.equal(periodDays({ mode: 'every', every: 14, start: '2026-12-18' }), 14);
  assert.equal(periodDays({ mode: 'monthly', day: 1 }), 31);
  assert.equal(describe({ recurrence: { mode: 'weekly', days: [1, 4] }, time: '09:30', skipHolidays: false }), 'every Monday and Thursday at 09:30');
  assert.equal(describe({ recurrence: { mode: 'every', every: 14, start: '2026-12-18' }, time: '17:00', skipHolidays: true }),
    'every 14 days from 18 Dec 2026 (Fridays) at 17:00, not on holidays');
  assert.equal(describe({ recurrence: { mode: 'monthly', day: 1 }, time: '08:00', skipHolidays: false }), 'on the 1st of every month at 08:00');
});

test('batchWindow: since the last run; a missed run rolls in; a pause or a long gap does not send a backlog', () => {
  const now = '2027-01-01 17:00:05';
  const floor = '2026-12-18 17:00:00';   // the previous slot
  // normal: from the end of the last run
  assert.deepEqual(batchWindow(now, '2026-12-18 17:00:03', floor, 14, '2026-12-01 10:00:00'), { since: '2026-12-18 17:00:03', until: now });
  // the 18 Dec run was missed: the 4 Dec one still counts, so nothing is lost
  assert.equal(batchWindow(now, '2026-12-04 17:00:02', floor, 14, '2026-12-01 10:00:00').since, '2026-12-04 17:00:02');
  // switched off and on again after the last run: only since the previous slot
  assert.equal(batchWindow(now, '2026-12-04 17:00:02', floor, 14, '2026-12-20 09:00:00').since, floor);
  // never ran: the previous slot; none (first run of "every 14 days") → one period
  assert.equal(batchWindow(now, null, floor, 14, null).since, floor);
  assert.equal(batchWindow(now, null, null, 14, null).since, '2026-12-18 17:00:05');
  // never more than 31 days back
  assert.equal(batchWindow(now, '2026-10-01 17:00:00', '2026-10-01 17:00:00', 7, null).since, '2026-12-01 17:00:05');
  // a last run "in the future" (clock change) is ignored
  assert.equal(batchWindow(now, '2027-01-02 00:00:00', floor, 14, null).since, floor);
});
