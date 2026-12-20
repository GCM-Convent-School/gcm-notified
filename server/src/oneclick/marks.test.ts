import { test } from 'node:test';
import assert from 'node:assert/strict';
import { averageRanks, buildStatements, DEFAULT_LINES, DEFAULT_RULES, gradeScale, incompleteTests, monthText, rankMove, Result, shiftFrappeTime, sinceLabel, standings } from './marks';

const res = (student: string, plan: string, total: number, max = 20, extra: Partial<Result> = {}): Result => ({
  name: `${student}-${plan}`, student, student_name: `${student} Kumar`, assessment_plan: plan, course: plan === 'P1' ? 'Maths' : 'English',
  assessment_group: 'FA1', student_group: '7TH A', total_score: total, maximum_score: max, creation: '2026-10-30 10:00:00', ...extra,
});
const section = (scores: number[], plan = 'P1') => scores.map((s, i) => res(`S${i + 1}`, plan, s));

test('equal scores share a rank (1, 2, 2, 4) and a tie at the cut-off stays on top', () => {
  // 10 students, top 70% = 7 → ranks 1..7 top; S7 and S8 tie at rank 7 → both top
  const st = standings(section([20, 18, 18, 15, 14, 13, 12, 12, 5, 3]), ['P1'], 10, DEFAULT_RULES);
  assert.deepEqual([1, 2, 3, 4].map((i) => st.get(`S${i}`)!.rank), [1, 2, 2, 4]);
  assert.equal(st.get('S7')!.band, 'top');
  assert.equal(st.get('S8')!.band, 'top');
  assert.equal(st.get('S8')!.rank, 7);
  assert.equal(st.get('S9')!.band, 'bottom');
  assert.equal(st.get('S10')!.of, 10);
});

test('no rank for anyone when too few students are ranked', () => {
  const small = standings(section([20, 18, 15, 12, 10]), ['P1'], 5, DEFAULT_RULES);       // 5 < 8
  assert.ok([...small.values()].every((s) => s.band === 'none'));
  const half = standings(section([20, 18, 15, 12, 10, 9, 8, 7, 6]), ['P1'], 20, DEFAULT_RULES); // 9 of 20 < 70%
  assert.ok([...half.values()].every((s) => s.band === 'none'));
});

test('absent (zero) students get marks but no rank, and are left out of the ranking', () => {
  const st = standings(section([20, 18, 15, 12, 10, 9, 8, 7, 6, 0]), ['P1'], 10, DEFAULT_RULES);
  assert.equal(st.get('S10')!.band, 'none');
  assert.equal(st.get('S10')!.reason, 'absent');
  assert.equal(st.get('S1')!.of, 9);
});

test('several tests: score for the day is total over total; absent in one test → not ranked', () => {
  const cohort = [...section([10, 20, 15, 15, 15, 15, 15, 15]), ...section([20, 0, 15, 15, 15, 15, 15, 15], 'P2')];
  const st = standings(cohort, ['P1', 'P2'], 8, { ...DEFAULT_RULES, minRanked: 5 });
  assert.equal(st.get('S2')!.band, 'none');
  assert.equal(st.get('S1')!.rank, 1);   // 10 + 20 = 30/40, same as 15 + 15 → shared rank 1
  assert.equal(st.get('S3')!.rank, 1);
});

test('statement: lists the tests, total and the right line per band', () => {
  const cohort = section([20, 18, 17, 16, 15, 14, 13, 12, 5, 3]);
  const out = buildStatements({ items: cohort, cohort, sectionSizes: new Map([['7TH A', 10]]), rules: DEFAULT_RULES, lines: DEFAULT_LINES, period: 'Marks added on 30 Oct 2026' });
  const top = out.get('S2')!;
  assert.equal(top.vars.marks, '• *Maths* – FA1: 18/20 (90%) · rank 2 of 10');
  assert.equal(top.vars.rank_line, '🏅 Class rank: *2* of 10 in 7TH A');
  assert.equal(top.summary, '18/20 · 90% · #2/10');
  const bottom = out.get('S10')!;
  assert.match(String(bottom.vars.rank_line), /^S10's scores were below most of the class/);
  assert.equal(bottom.vars.rank, '');
});

test('statement shows the test date when Frappe gives it', () => {
  const cohort = section([20, 18, 17, 16, 15, 14, 13, 12]).map((r) => ({ ...r, held_on: '2026-10-24' }));
  const out = buildStatements({ items: cohort, cohort, sectionSizes: new Map([['7TH A', 8]]), rules: DEFAULT_RULES, lines: DEFAULT_LINES, period: 'x' });
  assert.equal(out.get('S1')!.vars.marks, '• *Maths* – FA1 (24 Oct): 20/20 (100%) · rank 1 of 8');
});

test('incomplete tests and Frappe time shifting', () => {
  const inc = incompleteTests(section([20, 18, 15]), new Map([['7TH A', 10]]), 70);
  assert.deepEqual(inc.get('P1'), { name: 'Maths – FA1', section: '7TH A', entered: 3, size: 10 });
  assert.equal(incompleteTests(section([20, 18, 15]), new Map([['7TH A', 4]]), 70).size, 0);
  assert.equal(shiftFrappeTime('2026-11-01 01:02:03.123', -1), '2026-10-31 01:02:03');
});

test('a subject with several tests shows the average, ranked on those tests; absent in one → average of the rest, no subject rank', () => {
  const maths2 = (scores: number[]) => scores.map((s, i) => res(`S${i + 1}`, 'P3', s, 20, { course: 'Maths', assessment_group: 'Weekly Test' }));
  const cohort = [...section([20, 18, 17, 16, 15, 14, 13, 12]), ...maths2([16, 15, 0, 16, 15, 14, 13, 12])];
  const out = buildStatements({ items: cohort, cohort, sectionSizes: new Map([['7TH A', 8]]), rules: { ...DEFAULT_RULES, minRanked: 5 }, lines: DEFAULT_LINES, period: 'x' });
  assert.equal(out.get('S1')!.vars.marks, '• *Maths* – average 18/20 (90%) over 2 tests · rank 1 of 7');
  // With the default rules 7 ranked students are too few: no subject rank at all
  const strict = buildStatements({ items: cohort, cohort, sectionSizes: new Map([['7TH A', 8]]), rules: DEFAULT_RULES, lines: DEFAULT_LINES, period: 'x' });
  assert.equal(strict.get('S1')!.vars.marks, '• *Maths* – average 18/20 (90%) over 2 tests');
  assert.equal(out.get('S3')!.vars.marks, '• *Maths* – average 17/20 (85%) over 1 tests (absent in 1)');
  const s2 = out.get('S2')!.vars.subjects as { subject: string; tests: number; pct: number; rank: number }[];
  assert.deepEqual(s2.map((x) => [x.subject, x.tests, x.pct, x.rank]), [['Maths', 2, 83, 2]]);
  // Two subjects: one line each, alphabetical; different maximum marks → the average is a percentage
  const eng = section([40, 30, 20, 25, 35, 30, 30, 30], 'P2').map((r) => ({ ...r, maximum_score: 50 }));
  const sci = section([10, 9, 8, 7, 6, 5, 4, 3], 'P4').map((r) => ({ ...r, course: 'English', maximum_score: 10 }));
  const both = buildStatements({ items: [...eng, ...sci], cohort: [...eng, ...sci], sectionSizes: new Map([['7TH A', 8]]), rules: DEFAULT_RULES, lines: DEFAULT_LINES, period: 'x' });
  assert.equal(both.get('S1')!.vars.marks, '• *English* – average 90% over 2 tests · rank 1 of 8');
});

test('class rank moves: the line says how many places since the previous period, only when the rank is shown', () => {
  assert.equal(rankMove({ band: 'top', rank: 4, of: 30 }, { band: 'top', rank: 6, of: 30 }, 'last week'), '▲ up 2 places since last week (was 6th)');
  assert.equal(rankMove({ band: 'top', rank: 3, of: 30 }, { band: 'bottom', rank: 2, of: 30 }, 'last week'), '▼ down 1 place since last week (was 2nd)');
  assert.equal(rankMove({ band: 'top', rank: 3, of: 30 }, { band: 'top', rank: 3, of: 28 }, 'last week'), 'same as last week');
  assert.equal(rankMove({ band: 'bottom', rank: 25, of: 30 }, { band: 'top', rank: 11, of: 30 }, 'last week'), '');
  assert.equal(rankMove({ band: 'top', rank: 3, of: 30 }, { band: 'none' }, 'last week'), '');
  assert.deepEqual([7, 8, 14, 30, 45].map(sinceLabel), ['last week', 'last week', 'the fortnight before', 'last month', 'the 45 days before']);

  const cohort = section([20, 18, 17, 16, 15, 14, 13, 12, 5, 3]);
  const progress = new Map([['S2', { before: { band: 'top' as const, rank: 5, of: 10 }, monthNow: { pct: 84, tests: 4 }, monthBefore: { pct: 78, tests: 3 } }]]);
  const out = buildStatements({ items: cohort, cohort, sectionSizes: new Map([['7TH A', 10]]), rules: DEFAULT_RULES, lines: DEFAULT_LINES, period: 'x', progress,
    gradeOf: (p) => (p >= 90 ? 'A' : p >= 75 ? 'B' : 'C'), since: 'last week' });
  const v = out.get('S2')!.vars;
  assert.equal(v.rank_line, '🏅 Class rank: *2* of 10 in 7TH A — ▲ up 3 places since last week (was 5th)');
  assert.equal(v.rank_text, 'rank 2 of 10 in 7TH A, ▲ up 3 places since last week (was 5th)');
  assert.equal(v.monthly_line, "📈 Monthly average: *84%* (grade B) — ▲ up 6% from last month's 78%");
  assert.equal(v.month_text, "84% (grade B) — ▲ up 6% from last month's 78%");
  // A custom rank line that places {{rank_move}} itself is not appended to again
  const custom = buildStatements({ items: cohort, cohort, sectionSizes: new Map([['7TH A', 10]]), rules: DEFAULT_RULES, period: 'x', progress, since: 'last week',
    lines: { ...DEFAULT_LINES, rankLine: 'Rank {{rank}}/{{of}} ({{rank_move}})' } });
  assert.equal(custom.get('S2')!.vars.rank_line, 'Rank 2/10 (▲ up 3 places since last week (was 5th))');
  // Without history: no movement, no monthly line
  assert.equal(out.get('S1')!.vars.rank_line, '🏅 Class rank: *1* of 10 in 7TH A');
  assert.equal(out.get('S1')!.vars.monthly_line, '');
});

test('monthly average: grade from Frappe\'s own grades, the shift from the month before, nothing when too thin', () => {
  const graded = [res('A', 'P1', 18, 20, { grade: 'A' }), res('B', 'P1', 15, 20, { grade: 'B' }), res('C', 'P1', 10, 20, { grade: 'C' }), res('D', 'P1', 19, 20, { grade: 'A' })];
  const g = gradeScale(graded);   // A from 90%, B from 75%, C below
  assert.deepEqual([95, 90, 89.9, 75, 74, 0].map(g), ['A', 'A', 'B', 'B', 'C', 'C']);
  assert.equal(gradeScale([res('A', 'P1', 18, 20, { grade: 'A' })])(50), null);   // one grade seen: can't tell the bands
  assert.equal(monthText({ pct: 91.4, tests: 3 }, { pct: 82, tests: 2 }, g), "91% (grade A) — ▲ up 9% from last month's 82% (grade B → A)");
  assert.equal(monthText({ pct: 70, tests: 2 }, { pct: 76, tests: 5 }, g), "70% (grade C) — ▼ down 6% from last month's 76% (grade B → C)");
  assert.equal(monthText({ pct: 80.2, tests: 2 }, { pct: 79.8, tests: 2 }, g), '80% (grade B) — same as last month');
  assert.equal(monthText({ pct: 80, tests: 2 }, { pct: 60, tests: 1 }, g), '80% (grade B)');
  assert.equal(monthText({ pct: 80, tests: 1 }, undefined, g), '');
});

test('long-run rank (score card): average of tests sat, only for students who sat most of them', () => {
  const p1 = section([20, 18, 16, 14, 12, 10, 8, 6]), p2 = section([10, 20, 16, 14, 12, 10, 8, 0], 'P2'), p3 = section([20, 20, 16, 14, 12, 10, 8, 0], 'P3');
  const st = averageRanks([...p1, ...p2, ...p3], ['P1', 'P2', 'P3'], 8, { ...DEFAULT_RULES, minRanked: 5 });
  assert.equal(st.get('S2')!.rank, 1);      // 90, 100, 100
  assert.equal(st.get('S1')!.rank, 2);      // 100, 50, 100
  assert.equal(st.get('S8')!.band, 'none'); // sat 1 of 3
});
