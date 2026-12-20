import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { UmMark, UmRanked } from '../upmark/upmark.service';
import { appTimeToDate, bandOf, buildStatement, DEFAULT_LINES, DEFAULT_RULES, monthParts, monthText, periodLabel, rankMove, sinceLabel, subjectLines, weekLabel } from './marks';

const rules = { minRanked: 5, minEnteredPct: 70, topPct: 70 };
const mark = (exam_id: number, subject: string, score: number | null, max = 20, extra: Partial<UmMark> = {}): UmMark => ({
  exam_id, date: '2026-12-10', category: 'Weekly Test', test: 'FA2', topic: '', subject,
  status: '', score, max, pct: score === null ? null : Math.round((score * 1000) / max) / 10, tag: null, ...extra,
});
const ranked = (o: Partial<UmRanked>): UmRanked => ({
  admission_no: 'ADM1', name: 'Aarav Sharma', class: 'Grade 8', section: 'A', avg_pct: 80, tag: null,
  tests: 4, absent_tests: 0, rank: 4, of: 35, percentile: 90, delta_pct: null, rank_delta: null, ...o,
});
const top = { band: 'top' as const, rank: 3, of: 35 };

test('bands: the top 70% see their rank, a tie at the cut-off stays on top, too few ranked or too little marked → nobody', () => {
  assert.deepEqual(bandOf(24, 34, undefined, rules), { band: 'top', rank: 24, of: 34 });      // ceil(34 × 0.7) = 24
  assert.deepEqual(bandOf(25, 34, undefined, rules), { band: 'bottom', rank: 25, of: 34 });
  assert.deepEqual(bandOf(1, 4, undefined, rules), { band: 'none' });                         // fewer than minRanked
  assert.deepEqual(bandOf(1, 35, { total: 35, withData: 20 }, rules), { band: 'none' });       // 57% of the class marked
  assert.deepEqual(bandOf(1, 35, { total: 35, withData: 25 }, rules).band, 'top');             // 71%
  assert.deepEqual(bandOf(null, 35, undefined, rules), { band: 'none' });
  assert.equal(DEFAULT_RULES.minRanked, 8);
});

test('rank movement uses UpMark\'s rank_delta (positive = moved up), only for students who see their rank', () => {
  assert.equal(rankMove({ band: 'top', rank: 4, of: 35 }, 2, 'last week'), '▲ up 2 places since last week (was 6th)');
  assert.equal(rankMove({ band: 'top', rank: 4, of: 35 }, -1, 'last week'), '▼ down 1 place since last week (was 3rd)');
  assert.equal(rankMove({ band: 'top', rank: 4, of: 35 }, 0, 'last week'), 'same as last week');
  assert.equal(rankMove({ band: 'top', rank: 4, of: 35 }, null, 'last week'), '');
  assert.equal(rankMove({ band: 'bottom', rank: 30, of: 35 }, 3, 'last week'), '');
  assert.equal(sinceLabel(7), 'last week');
  assert.equal(sinceLabel(30), 'last month');
});

test('monthly average: UpMark\'s band, the shift from the 30 days before, nothing when too thin', () => {
  assert.equal(monthText(ranked({ avg_pct: 84, delta_pct: 12 })), "84% (Excellent) — ▲ up 12% from last month's 72% (Average → Excellent)");
  assert.equal(monthText(ranked({ avg_pct: 60.4, delta_pct: -5.2 })), "60% (Average) — ▼ down 6% from last month's 66%");
  assert.equal(monthText(ranked({ avg_pct: 80.2, delta_pct: 0.3 })), '80% (Excellent) — same as last month');
  assert.equal(monthText(ranked({ avg_pct: 35, delta_pct: null })), '35% (Below average)');
  assert.equal(monthText(ranked({ tests: 2, absent_tests: 1 })), '');       // one test sat
  assert.equal(monthText(undefined), '');
  assert.equal(monthParts(ranked({ avg_pct: 84, delta_pct: 12 }))!.pct, 84);
});

test('subject lines: one test shows the score, several show the average, absent/excused are said, ranks only in the top band', () => {
  const lines = subjectLines([
    mark(1, 'Maths', 18), mark(2, 'Science', 16, 20, { date: '2026-12-08' }), mark(3, 'Science', 17, 20, { date: '2026-12-11' }),
    mark(4, 'Science', null, 20, { status: 'AB' }), mark(5, 'Hindi', null, 20, { status: 'EX' }),
  ], (s) => (s === 'Maths' ? top : { band: 'bottom' as const, rank: 30, of: 35 }));
  assert.deepEqual(lines.map((l) => l.line), [
    '• *Hindi* – FA2 (10 Dec): excused',
    '• *Maths* – FA2 (10 Dec): 18/20 (90%) · rank 3 of 35',
    '• *Science* – average 16.5/20 (83%) over 2 tests (absent in 1)',
  ]);
  assert.equal(lines[1].rank, 3);
  assert.equal(lines[2].rank, null);
  // different maxima: only the percentage
  assert.equal(subjectLines([mark(1, 'Maths', 18), mark(2, 'Maths', 40, 50)], () => ({ band: 'none' }))[0].line, '• *Maths* – average 85% over 2 tests');
});

test('statement: total leaves out excused tests, counts absent as zero, and carries class rank, movement and the month', () => {
  const b = buildStatement({
    adm: 'ADM1', name: 'Aarav Sharma', class: 'Grade 8',
    marks: [mark(1, 'Maths', 18), mark(2, 'Science', null, 20, { status: 'AB' }), mark(3, 'Hindi', null, 20, { status: 'EX' })],
    overall: ranked({ rank: 4, of: 35, rank_delta: 2 }),
    subjects: [{ subject: 'maths', avg_pct: 90, tests: 1, absent_tests: 0, tag: null, rank: 3, of: 35 }],
    month: ranked({ avg_pct: 84, delta_pct: 12 }),
  }, { rules, lines: DEFAULT_LINES, period: 'Tests held on 10 Dec 2026', since: 'last week', fill: { total: 35, withData: 35 } })!;
  assert.equal(b.vars.total, '18');
  assert.equal(b.vars.max, '40');
  assert.equal(b.vars.percent, '45');
  assert.equal(b.vars.rank_text, 'rank 4 of 35 in Grade 8, ▲ up 2 places since last week (was 6th)');
  assert.equal(b.vars.rank_line, '🏅 Class rank: *4* of 35 in Grade 8 — ▲ up 2 places since last week (was 6th)');
  assert.equal(b.vars.month_text, "84% (Excellent) — ▲ up 12% from last month's 72% (Average → Excellent)");
  assert.equal(b.vars.marks, '• *Hindi* – FA2 (10 Dec): excused\n• *Maths* – FA2 (10 Dec): 18/20 (90%) · rank 3 of 35\n• *Science* – FA2 (10 Dec): absent');
  assert.deepEqual(b.results, [{ name: '3|ADM1|Hindi', plan: '3' }, { name: '1|ADM1|Maths', plan: '1' }, { name: '2|ADM1|Science', plan: '2' }]);
});

test('statement: bottom band gets the encouragement note and no number; no marks → null; too little marked → no rank', () => {
  const o = { rules, lines: DEFAULT_LINES, period: 'p', since: 'last week' };
  const low = buildStatement({ adm: 'A', name: 'Riya Gupta', class: 'Grade 8', marks: [mark(1, 'Maths', 5)], overall: ranked({ rank: 33, of: 35, rank_delta: 1 }) }, o)!;
  assert.equal(low.vars.rank, '');
  assert.match(String(low.vars.rank_text), /^Riya's scores were below most of the class/);
  assert.equal(low.vars.rank_move, '');
  assert.equal(buildStatement({ adm: 'A', name: 'X', class: 'Grade 8', marks: [] }, o), null);
  const thin = buildStatement({ adm: 'A', name: 'X', class: 'Grade 8', marks: [mark(1, 'Maths', 18)], overall: ranked({ rank: 1, of: 35 }) }, { ...o, fill: { total: 35, withData: 10 } })!;
  assert.equal(thin.vars.rank_text, '');
  assert.equal(thin.standing.band, 'none');
});

test('dates: app-timezone times become exact moments; period and week labels', () => {
  assert.equal(appTimeToDate('2026-12-13 17:00:00').toISOString(), '2026-12-13T11:30:00.000Z');   // Asia/Kolkata, +05:30
  assert.equal(periodLabel('2026-12-10', '2026-12-10'), 'Tests held on 10 Dec 2026');
  assert.match(periodLabel('2026-12-07', '2026-12-13'), /^Tests held 7 Dec 2026 – 13 Dec 2026$/);
  assert.equal(weekLabel('2026-12-06 17:00:00', '2026-12-13 17:00:00'), '7 Dec 2026 – 13 Dec 2026');
});
