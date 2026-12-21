import { test } from 'node:test';
import assert from 'node:assert/strict';
import { delayOn, isExcluded, PLAN_DAYS, planBatches, planWarnings, preferredDay } from './batchplan';
import { retryAt, sendAtFor } from './recurrence';
import { atLocal } from '../campaigns/schedule';

const none = [0, 0, 0, 0, 0, 0, 0];
const approvedOn = (weekday: number, n = 6) => none.map((_, i) => (i === weekday ? n : 0));
const SIZES: [string, number][] = [['1ST', 95], ['2ND', 90], ['3RD', 88], ['4TH', 92], ['5TH', 85], ['6TH', 80], ['7TH', 110], ['8TH', 105], ['9TH', 120], ['10TH', 115], ['11TH', 70], ['12TH', 65]];

test('pre-primary classes are left out, whatever they are called', () => {
  for (const n of ['Nursery', 'PRE-NURSERY', 'LKG', 'L.K.G.', 'UKG A', 'ukg']) assert.equal(isExcluded(n), true, n);
  for (const n of ['1ST', 'Grade 8', '12TH', 'Class 10']) assert.equal(isExcluded(n), false, n);
  assert.equal(isExcluded('Playgroup', ['Playgroup']), true);
});

test('preferred day: the day after most approvals, Monday after a Saturday or Sunday; no pattern → none', () => {
  assert.equal(preferredDay(approvedOn(4)), 5);   // approved Thursday → Friday
  assert.equal(preferredDay(approvedOn(6)), 1);   // Saturday → Monday (no Sunday sends)
  assert.equal(preferredDay(approvedOn(0)), 1);   // Sunday → Monday
  assert.equal(preferredDay([0, 1, 0, 0, 0, 0, 0]), null);
  assert.equal(delayOn(5, 5), 0);
  assert.equal(delayOn(5, 1), 3);
  assert.equal(delayOn(null, 3), 0);
});

test('12 classes over Monday–Saturday: every class on exactly one day, each day about 150–200 students', () => {
  const days = planBatches(SIZES.map(([name, students]) => ({ name, students, approvals: none })));
  assert.deepEqual(days.map((d) => d.day), PLAN_DAYS);
  const all = days.flatMap((d) => d.classes);
  assert.equal(all.length, 12);
  assert.equal(new Set(all).size, 12);
  for (const d of days) assert.ok(d.students >= 150 && d.students <= 210, `${d.day}: ${d.students}`);
  assert.deepEqual(planWarnings(days), []);
});

test('classes lean towards the day after their tests are approved, without breaking the balance', () => {
  // Senior classes approve on Thursday → prefer Friday; the rest have no pattern
  const days = planBatches(SIZES.map(([name, students]) => ({ name, students, approvals: ['9TH', '10TH'].includes(name) ? approvedOn(4) : none })));
  const friday = days.find((d) => d.day === 5)!;
  assert.ok(friday.classes.includes('9TH') || friday.classes.includes('10TH'), friday.classes.join());
  for (const d of days) assert.ok(d.students >= 150 && d.students <= 240, `${d.day}: ${d.students}`);
});

test('students of existing batches count towards their day', () => {
  const days = planBatches(SIZES.slice(0, 10).map(([name, students]) => ({ name, students, approvals: none })), { 1: 185 });
  const monday = days.find((d) => d.day === 1)!;
  assert.ok(monday.students - monday.fixed <= 30, `Monday got ${monday.students - monday.fixed} more`);
});

test('a school too big for 200 a day says so', () => {
  const days = planBatches(SIZES.map(([name, students]) => ({ name, students: students * 2, approvals: none })));
  assert.match(planWarnings(days)[0], /more than 200 on average/);
});

test('prepared at 01:00, sent at 05:00; a failed preparation retries every 15 minutes until 03:00', () => {
  const slot = atLocal('2026-12-21', 60);          // Monday 01:00 IST
  assert.equal(sendAtFor('01:00', '05:00', slot, slot)!.toISOString(), atLocal('2026-12-21', 300).toISOString());
  assert.equal(sendAtFor(null, '05:00', slot, slot), null);                       // prepares and sends together
  assert.equal(sendAtFor('01:00', '05:00', null, slot), null);                    // "Run now" sends straight away
  assert.equal(sendAtFor('01:00', '05:00', slot, atLocal('2026-12-21', 310)), null);   // prepared late: send now
  assert.equal(retryAt('01:00', '05:00', slot, atLocal('2026-12-21', 62))!.toISOString(), atLocal('2026-12-21', 77).toISOString());
  assert.equal(retryAt('01:00', '05:00', slot, atLocal('2026-12-21', 170)), null);     // 02:50 + 15 min is past 03:00
  assert.equal(retryAt(null, '05:00', slot, slot), null);
  assert.equal(retryAt('04:30', '05:00', atLocal('2026-12-21', 270), atLocal('2026-12-21', 272))!.getTime(), atLocal('2026-12-21', 287).getTime());
  assert.equal(retryAt('04:30', '05:00', atLocal('2026-12-21', 270), atLocal('2026-12-21', 290)), null);   // never past the send time
});
