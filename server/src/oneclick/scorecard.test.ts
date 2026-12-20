import '../common/__fixtures__/test-env';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_LINES, DEFAULT_RULES, Result } from './marks';
import { renderCard, scorecard } from './scorecard.service';

// Section 7TH A, 10 students; S1 is the child whose card this is.
const r = (student: string, plan: string, course: string, total: number, creation: string, extra: Partial<Result> = {}): Result => ({
  name: `${student}-${plan}`, student, student_name: `${student} Kumar`, assessment_plan: plan, course, assessment_group: 'Weekly Test',
  student_group: '7TH A', total_score: total, maximum_score: 20, creation, held_on: creation.slice(0, 10),
  grade: total >= 18 ? 'A' : total >= 15 ? 'B' : 'C', ...extra,
});
const test10 = (plan: string, course: string, creation: string, scores: number[]) => scores.map((s, i) => r(`S${i + 1}`, plan, course, s, creation));

const cohort = [
  ...test10('M1', 'Maths', '2026-11-10 10:00:00', [12, 20, 19, 18, 17, 16, 15, 14, 13, 11]),    // S1: 6th of 10 (two weeks before)
  ...test10('M2', 'Maths', '2026-12-15 10:00:00', [19, 20, 17, 16, 15, 14, 13, 12, 11, 10]),    // S1: 2nd (latest week)
  ...test10('E1', 'English', '2026-12-08 10:00:00', [15, 20, 19, 18, 17, 16, 14, 13, 12, 11]),  // S1: 6th (the week before)
  ...test10('E2', 'English', '2026-12-16 10:00:00', [0, 20, 19, 18, 17, 16, 14, 13, 12, 11]),   // S1 absent
];
const card = () => scorecard({
  student: { frappeId: 'S1', name: 'S1 Kumar', className: '7TH', section: '7TH A' },
  mine: cohort.filter((x) => x.student === 'S1'), cohort, sectionSize: 10, rules: DEFAULT_RULES, lines: DEFAULT_LINES, now: '2026-12-20 18:00:00',
});

test('score card: every test newest first, with its rank; absent tests marked and left out of averages', () => {
  const c = card();
  assert.deepEqual(c.tests.map((t) => [t.date, t.subject, t.pct, t.rank, t.absent]), [
    ['2026-12-16', 'English', null, null, true],
    ['2026-12-15', 'Maths', 95, '2 of 10', false],
    ['2026-12-08', 'English', 75, '6 of 10', false],
    ['2026-11-10', 'Maths', 60, null, false],      // 9th of 10: below the top 70%, so no number
  ]);
  assert.deepEqual(c.subjects.map((s) => [s.subject, s.tests, s.absent, s.avg, s.best, s.latest]), [
    ['English', 2, 1, 75, 75, 'absent'],
    ['Maths', 2, 0, 78, 95, '19/20'],
  ]);
  assert.equal(c.overall.avg, 77);     // (60 + 95 + 75) / 3, the absent test left out
  assert.equal(c.overall.tests, 4);
  assert.equal(c.overall.grade, 'B');   // learnt from Frappe's grades: A from 90%, B from 75%
});

test('score card: class rank on the latest week, how it moved since the week before, and the last 30 days', () => {
  const c = card();
  // Latest week (marks added 9–16 Dec): Maths M2 + English E2 → S1 absent in E2 → not ranked that week
  assert.equal(c.week!.rank, null);
  assert.equal(c.week!.to, '2026-12-16');
  // Last 30 days (20 Nov – 20 Dec): 95 and 75 → 85; the 30 before: 60 alone is too thin to compare
  assert.deepEqual(c.month, { pct: 85, grade: 'B', shift: '', tests: 2 });
  assert.deepEqual(c.months.map((m) => [m.month, m.avg, m.tests]), [['Dec 2026', 85, 2], ['Nov 2026', 60, 1]]);
});

test('score card: rank movement when the child sat every test of both weeks', () => {
  const sat = cohort.filter((x) => x.assessment_plan !== 'E2');
  const c = scorecard({ student: { frappeId: 'S1', name: 'S1 Kumar', className: '7TH', section: '7TH A' },
    mine: sat.filter((x) => x.student === 'S1'), cohort: sat, sectionSize: 10, rules: DEFAULT_RULES, lines: DEFAULT_LINES, now: '2026-12-20 18:00:00' });
  assert.equal(c.week!.rank, '2 of 10');
  assert.equal(c.week!.move, '▲ up 4 places since the week before (was 6th)');
});

test('score card page: escapes everything from the records, and never shows another child', () => {
  const c = card();
  c.student.name = '<script>alert(1)</script>';
  c.subjects[0].subject = '<img src=x onerror=alert(1)>';
  const html = renderCard(c, '20 Dec 2026');
  assert.ok(!html.includes('<script>alert') && !html.includes('<img src=x'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!/S2 Kumar|S3 Kumar/.test(html));
  assert.ok(html.includes('name="robots" content="noindex,nofollow"'));
});
