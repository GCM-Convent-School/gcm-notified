// Marks statements: one message per student, built from UpMark's approved marks and its numbers.
//
// UpMark works out averages and class-wide ranks (ties share a rank) and the change since the period before;
// this file only decides what is fair to show and writes the lines. Used by batch schedules and manual marks.
// Pure functions only — fetching lives in marks.service.ts, sending in schedules.service.ts / oneclick.service.ts.

import { addDays } from '../campaigns/schedule';
import type { UmMark, UmRanked, UmSubject } from '../upmark/upmark.service';
import { fmtDate, num, StudentVars } from './build';

export interface RankRules {
  minRanked: number;       // at least this many students must be ranked in the class…
  minEnteredPct: number;   // …and at least this share of the class marked, otherwise no rank line for anyone
  topPct: number;          // top share that sees its rank; the rest get the encouragement note
}
export const DEFAULT_RULES: RankRules = { minRanked: 8, minEnteredPct: 70, topPct: 70 };

export type Band = 'top' | 'bottom' | 'none';
export interface Standing { band: Band; rank?: number; of?: number }
/** How much of the class has marks in the period: too little and no rank is fair. */
export interface ClassFill { total: number; withData: number }

/** Which band a rank falls in: the top `topPct` see their number; too few ranked → nobody does. A tie at the cut-off stays on top. */
export function bandOf(rank: number | null | undefined, of: number | null | undefined, fill: ClassFill | undefined, rules: RankRules): Standing {
  if (!rank || !of) return { band: 'none' };
  if (of < rules.minRanked || (fill && fill.total && fill.withData * 100 < fill.total * rules.minEnteredPct)) return { band: 'none' };
  return { band: rank <= Math.ceil((of * rules.topPct) / 100) ? 'top' : 'bottom', rank, of };
}

export interface Lines { rankLine: string; bottomLine: string }
export const DEFAULT_LINES: Lines = {
  rankLine: '🏅 Class rank: *{{rank}}* of {{of}} in {{section}}',
  bottomLine: "{{first_name}}'s scores were below most of the class. Please spend some time revising these topics at home.",
};
const fill = (t: string, v: Record<string, string | number>) => t.replace(/{{\s*(\w+)\s*}}/g, (_, k) => String(v[k] ?? ''));

/** "last week" for a 7-day period: what the rank movement is compared with. */
export function sinceLabel(days: number): string {
  if (days <= 8) return 'last week';
  if (days >= 12 && days <= 16) return 'the fortnight before';
  if (days >= 25 && days <= 35) return 'last month';
  return `the ${Math.round(days)} days before`;
}

export const ordinal = (n: number) => { const s = ['th', 'st', 'nd', 'rd'], v = n % 100; return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`; };

/**
 * "▲ up 2 places since last week (was 6th)". UpMark's `rank_delta` is positive when the student moved up,
 * so the earlier rank is rank + rank_delta. Only for students who see their rank.
 */
export function rankMove(now: Standing, rankDelta: number | null | undefined, label: string): string {
  if (now.band !== 'top' || !now.rank || rankDelta === null || rankDelta === undefined) return '';
  if (!rankDelta) return `same as ${label}`;
  const n = Math.abs(rankDelta);
  return `${rankDelta > 0 ? '▲ up' : '▼ down'} ${n} place${n === 1 ? '' : 's'} since ${label} (was ${ordinal(now.rank + rankDelta)})`;
}

/** UpMark's performance bands (its own grading): Excellent from 75%, Below average under 40%. */
export const bandName = (pct: number) => (pct >= 75 ? 'Excellent' : pct < 40 ? 'Below average' : 'Average');

export const MIN_MONTH_TESTS = 2;   // fewer tests than this in 30 days is too thin to call an average
/**
 * The last 30 days against the 30 before, from UpMark's 30-day class summary (its `delta_pct` is the change):
 * "84% (Excellent) — ▲ up 12% from last month's 72% (Average → Excellent)".
 */
export function monthParts(m: UmRanked | undefined) {
  if (!m || m.avg_pct === null || m.tests - m.absent_tests < MIN_MONTH_TESTS) return null;
  const pct = Math.round(m.avg_pct), grade = bandName(m.avg_pct);
  let shift = '';
  if (m.delta_pct !== null && m.delta_pct !== undefined) {
    const beforePct = m.avg_pct - m.delta_pct, q = Math.round(beforePct), d = pct - q, gb = bandName(beforePct);
    const change = gb !== grade ? ` (${gb} → ${grade})` : '';
    shift = d ? `${d > 0 ? '▲ up' : '▼ down'} ${Math.abs(d)}% from last month's ${q}%${change}` : 'same as last month';
  }
  return { pct, grade, shift };
}
export function monthText(m: UmRanked | undefined): string {
  const p = monthParts(m);
  return p ? `${p.pct}% (${p.grade})${p.shift ? ` — ${p.shift}` : ''}` : '';
}

const shortDate = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const mean = (l: number[]) => l.reduce((a, b) => a + b, 0) / (l.length || 1);
const scored = (m: UmMark) => m.status === '' && m.score !== null;
export const testLabel = (m: Pick<UmMark, 'test' | 'category'>) => m.test || m.category || 'Test';
/** The key a sent mark is remembered by (so manual sends can leave out what already went). */
export const markKey = (adm: string, m: Pick<UmMark, 'exam_id' | 'subject'>) => `${m.exam_id}|${adm}|${m.subject}`;

/** One "• Maths – …" line per subject: the score, or the average when the subject had several tests; its rank when shown. */
export function subjectLines(marks: UmMark[], rank: (subject: string) => Standing) {
  const by = new Map<string, UmMark[]>();
  for (const m of marks) by.set(m.subject, [...(by.get(m.subject) ?? []), m]);
  return [...by].sort((a, b) => a[0].localeCompare(b[0])).map(([subject, tests]) => {
    tests.sort((a, b) => a.date.localeCompare(b.date));
    const sat = tests.filter(scored);
    const absent = tests.filter((m) => m.status === 'AB').length, excused = tests.filter((m) => m.status === 'EX').length;
    const st = rank(subject);
    const ranked = st.band === 'top' ? ` · rank ${st.rank} of ${st.of}` : '';
    let what: string, pct: number | null = null;
    if (tests.length === 1) {
      const m = tests[0];
      const label = `${testLabel(m)}${m.date ? ` (${shortDate(m.date)})` : ''}`;
      pct = sat.length ? Math.round(m.pct ?? (100 * m.score!) / m.max) : null;
      what = sat.length ? `${label}: ${num(m.score!)}/${num(m.max)} (${pct}%)` : `${label}: ${m.status === 'EX' ? 'excused' : 'absent'}`;
    } else if (!sat.length) {
      what = `${tests.length} tests: ${excused === tests.length ? 'excused' : 'absent'}`;
    } else {
      pct = Math.round(mean(sat.map((m) => m.pct ?? (100 * m.score!) / m.max)));
      const max = sat[0].max;
      const avg = sat.every((m) => m.max === max) ? `${num(Math.round(mean(sat.map((m) => m.score!)) * 10) / 10)}/${num(max)} (${pct}%)` : `${pct}%`;
      const missed = [absent ? `absent in ${absent}` : '', excused ? `excused in ${excused}` : ''].filter(Boolean).join(', ');
      what = `average ${avg} over ${sat.length} test${sat.length === 1 ? '' : 's'}${missed ? ` (${missed})` : ''}`;
    }
    return { line: `• *${subject}* – ${what}${ranked}`, subject, tests: tests.length, pct, rank: st.band === 'top' ? st.rank! : null, of: st.band === 'top' ? st.of! : null };
  });
}

export interface StudentMarks {
  adm: string; name: string; class: string;
  marks: UmMark[];              // the tests this message covers
  overall?: UmRanked;           // the student's line in UpMark's class summary for the period
  subjects?: UmSubject[];       // the student's subjects for the period, with ranks
  month?: UmRanked;             // the student's line in the 30-day class summary
}
export interface StatementOptions { rules: RankRules; lines: Lines; period: string; since: string; fill?: ClassFill }

export type Built = StudentVars & { standing: Standing; results: { name: string; plan: string }[] };

/**
 * One statement: subject-wise marks (averaged when a subject had several tests) with subject ranks, the total,
 * the class rank and how it moved, the monthly average — or the encouragement note, or no rank at all.
 * Null when the student has no marks in these tests.
 */
export function buildStatement(s: StudentMarks, o: StatementOptions): Built | null {
  if (!s.marks.length) return null;
  const list = [...s.marks].sort((a, b) => a.date.localeCompare(b.date) || a.subject.localeCompare(b.subject));
  const st = bandOf(s.overall?.rank, s.overall?.of, o.fill, o.rules);
  const counted = list.filter((m) => m.status !== 'EX');            // excused tests don't count towards the total
  const total = counted.reduce((a, m) => a + (scored(m) ? m.score! : 0), 0);
  const max = counted.reduce((a, m) => a + m.max, 0);
  const percent = max ? Math.round((total / max) * 1000) / 10 : 0;
  const first = s.name.split(/\s+/)[0] || 'Your child';
  const move = rankMove(st, s.overall?.rank_delta, o.since);
  const v = { rank: st.rank ?? '', of: st.of ?? '', section: s.class, class: s.class, first_name: first, rank_move: move };
  let rankLine = '';
  if (st.band === 'top') {
    rankLine = fill(o.lines.rankLine, v);
    if (move && !/{{\s*rank_move\s*}}/.test(o.lines.rankLine)) rankLine += ` — ${move}`;
  } else if (st.band === 'bottom') rankLine = fill(o.lines.bottomLine, v);
  const rankText = st.band === 'top' ? `rank ${st.rank} of ${st.of} in ${s.class}${move ? `, ${move}` : ''}` : st.band === 'bottom' ? rankLine : '';
  const month = monthText(s.month);
  const subjRank = new Map((s.subjects ?? []).map((x) => [x.subject.toLowerCase(), x]));
  const subjects = subjectLines(list, (subject) => { const x = subjRank.get(subject.toLowerCase()); return bandOf(x?.rank, x?.of, o.fill, o.rules); });
  return {
    standing: st,
    results: list.map((m) => ({ name: markKey(s.adm, m), plan: String(m.exam_id) })),
    summary: `${num(total)}/${num(max)} · ${percent}%${st.band === 'top' ? ` · #${st.rank}/${st.of}` : st.band === 'bottom' ? ` · bottom ${100 - o.rules.topPct}%` : ''}`,
    vars: {
      period: o.period, exam: o.period, marks: subjects.map((x) => x.line).join('\n'),
      total: num(total), max: num(max), percent: String(percent), test_count: String(new Set(list.map((m) => m.exam_id)).size),
      // Only the top band ever sees a number, even if a custom template uses {{rank}} directly
      rank: st.band === 'top' ? String(st.rank) : '', rank_of: st.band === 'top' ? String(st.of) : '', rank_line: rankLine,
      rank_move: move, rank_text: rankText,
      monthly_line: month ? `📈 Monthly average: ${month.replace(/^(\d+%)/, '*$1*')}` : '', month_text: month,
      month_avg: monthParts(s.month) ? String(monthParts(s.month)!.pct) : '',
      subjects: subjects.map(({ line: _l, ...x }) => x),
      tests: list.map((m) => ({ name: `${m.subject} – ${testLabel(m)}`, date: m.date ? shortDate(m.date) : '', score: scored(m) ? num(m.score!) : m.status, max: num(m.max) })),
    },
  };
}

/** "Tests held on 30 Oct 2026" / "Tests held 24 Oct – 30 Oct 2026" */
export function periodLabel(from: string, to: string): string {
  return from === to ? `Tests held on ${fmtDate(from)}` : `Tests held ${fmtDate(from)} – ${fmtDate(to)}`;
}

/** "2026-10-31 19:00:00" in the app timezone. */
export function frappeNow(d = new Date()): string {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: process.env.APP_TIMEZONE || 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(d).reduce<Record<string, string>>((o, x) => ({ ...o, [x.type]: x.value }), {});
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** An app-timezone time ("2026-10-31 19:00:00") as an exact moment, for UpMark's RFC 3339 filters. */
export function appTimeToDate(t: string): Date {
  const guess = new Date(`${t.slice(0, 19).replace(' ', 'T')}Z`);
  // The app timezone's offset at that moment: format the guess there and see how far off it reads
  const shown = new Date(`${frappeNow(guess).replace(' ', 'T')}Z`);
  return new Date(guess.getTime() - (shown.getTime() - guess.getTime()));
}

/** "7 Dec 2026 – 13 Dec 2026" — the days a summary covers (a run at 17:00 last Saturday covers from Sunday). */
export function weekLabel(since: string, until: string): string {
  const a = addDays(since.slice(0, 10), since.slice(11, 19) >= '12:00:00' ? 1 : 0);
  const b = until.slice(0, 10);
  return a >= b ? fmtDate(b) : `${fmtDate(a)} – ${fmtDate(b)}`;
}
