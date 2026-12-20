// Marks statements: one message per student covering a set of tests, with a fair section rank.
//
// Used by batch schedules (everything marked since the batch's last run), manual marks and the score card page.
// Pure functions only — fetching from Frappe and sending live in marks.service.ts / schedules.service.ts / scorecard.service.ts.

import { addDays } from '../campaigns/schedule';
import { fmtDate, num, StudentVars } from './build';

/** One submitted Assessment Result from Frappe (one student, one test). */
export interface Result {
  name: string; student: string; student_name?: string | null; assessment_plan: string; assessment_group?: string | null;
  course?: string | null; student_group?: string | null; program?: string | null;
  total_score?: number | null; maximum_score?: number | null; creation: string; amended_from?: string | null; comment?: string | null;
  held_on?: string | null;   // the test's date (Assessment Plan schedule_date) when Frappe lets us read it
  grade?: string | null;     // Frappe's grade for this result (from the school's grading scale)
}

export interface RankRules {
  minRanked: number;       // at least this many students must be ranked in the section…
  minEnteredPct: number;   // …and at least this share of the section, otherwise no rank line for anyone
  topPct: number;          // top share that sees its rank; the rest get the encouragement note
}
export const DEFAULT_RULES: RankRules = { minRanked: 8, minEnteredPct: 70, topPct: 70 };

export type Band = 'top' | 'bottom' | 'none';
export interface Standing { band: Band; rank?: number; of?: number; reason?: string }


const score = (r: Result) => Number(r.total_score ?? 0);
const maxOf = (r: Result) => Number(r.maximum_score ?? 0);
export const pctOf = (r: Result) => (maxOf(r) ? (score(r) / maxOf(r)) * 100 : 0);
const mean = (l: number[]) => l.reduce((a, b) => a + b, 0) / (l.length || 1);
/** A zero (or a comment saying absent) counts as absent: the marks are shown, but the student is not ranked. */
export const isAbsent = (r: Result) => !(score(r) > 0) || /absent|\bab\b/i.test(String(r.comment ?? ''));
export const testName = (r: Result) => [r.course, r.assessment_group].filter(Boolean).join(' – ') || r.assessment_plan;
export const subjectOf = (r: Result) => r.course || r.assessment_plan;

/** Equal values share a rank (1, 2, 2, 4); the top `topPct` see their number, the rest the note. Too few ranked → nobody. */
function band(ranked: { student: string; pct: number }[], size: number, rules: RankRules, out: Map<string, Standing>) {
  if (ranked.length < rules.minRanked || ranked.length * 100 < size * rules.minEnteredPct) {
    for (const r of ranked) out.set(r.student, { band: 'none', reason: `only ${ranked.length} of ${size} ranked` });
    return out;
  }
  ranked.sort((a, b) => b.pct - a.pct);
  const cut = Math.ceil((ranked.length * rules.topPct) / 100);
  let rank = 0;
  ranked.forEach((r, i) => {
    if (i === 0 || Math.abs(r.pct - ranked[i - 1].pct) > 1e-9) rank = i + 1;
    // A tie at the cut-off stays on top: equal scores are always treated the same
    out.set(r.student, { band: rank <= cut ? 'top' : 'bottom', rank, of: ranked.length });
  });
  return out;
}

/**
 * Section rank of every student for the tests in `plans`, against everyone in the same section
 * who sat all of those tests (absent in any → not ranked). Equal scores share a rank (1, 2, 2, 4).
 * The whole section gets no rank when too few were ranked to be fair.
 */
export function standings(cohort: Result[], plans: string[], sectionSize: number, rules: RankRules): Map<string, Standing> {
  const want = new Set(plans);
  const by = new Map<string, Result[]>();
  for (const r of cohort) if (want.has(r.assessment_plan)) by.set(r.student, [...(by.get(r.student) ?? []), r]);
  const ranked: { student: string; pct: number }[] = [];
  const out = new Map<string, Standing>();
  for (const [student, list] of by) {
    const sat = new Set(list.filter((r) => !isAbsent(r)).map((r) => r.assessment_plan));
    if (sat.size < want.size) { out.set(student, { band: 'none', reason: 'absent' }); continue; }
    const max = list.reduce((a, r) => a + maxOf(r), 0);
    ranked.push({ student, pct: max ? list.reduce((a, r) => a + score(r), 0) / max : 0 });
  }
  return band(ranked, Math.max(sectionSize, by.size), rules, out);
}

/**
 * Rank on the average percentage over a long stretch (the score card: a subject all term, or every test).
 * Nobody sits every test over months, so a student is ranked when they sat at least `minSatPct`% of them.
 */
export function averageRanks(cohort: Result[], plans: string[], sectionSize: number, rules: RankRules, minSatPct = 75): Map<string, Standing> {
  const want = new Set(plans);
  const by = new Map<string, number[]>();
  const out = new Map<string, Standing>();
  for (const r of cohort) {
    if (!want.has(r.assessment_plan)) continue;
    if (!by.has(r.student)) by.set(r.student, []);
    if (!isAbsent(r) && maxOf(r)) by.get(r.student)!.push(pctOf(r));
  }
  const need = Math.max(1, Math.ceil((want.size * minSatPct) / 100));
  const ranked: { student: string; pct: number }[] = [];
  for (const [student, l] of by) {
    if (l.length >= need) ranked.push({ student, pct: mean(l) });
    else out.set(student, { band: 'none', reason: 'too few tests' });
  }
  return band(ranked, Math.max(sectionSize, by.size), rules, out);
}

/**
 * Each student's section rank on the tests they have in `items`, per `group` (the whole set, or per subject):
 * keyed "student|group". Students with the same tests in the same section share one ranking.
 */
export function rankGroups(items: Result[], cohort: Result[], sizes: Map<string, number>, rules: RankRules, group: (r: Result) => string = () => ''): Map<string, Standing> {
  const by = new Map<string, Result[]>();
  for (const r of items) { const k = `${r.student}|${group(r)}`; by.set(k, [...(by.get(k) ?? []), r]); }
  const peers = new Map<string, Result[]>();
  for (const r of cohort) { const k = r.student_group ?? ''; peers.set(k, [...(peers.get(k) ?? []), r]); }
  const cache = new Map<string, Map<string, Standing>>();
  const out = new Map<string, Standing>();
  for (const [k, list] of by) {
    const section = list[0].student_group ?? '';
    const plans = [...new Set(list.map((r) => r.assessment_plan))].sort();
    const ck = `${section}|${plans.join(',')}`;
    if (!cache.has(ck)) cache.set(ck, standings(peers.get(section) ?? [], plans, sizes.get(section) ?? 0, rules));
    out.set(k, cache.get(ck)!.get(list[0].student) ?? { band: 'none' });
  }
  return out;
}

export interface Lines { rankLine: string; bottomLine: string }
export const DEFAULT_LINES: Lines = {
  rankLine: '🏅 Class rank: *{{rank}}* of {{of}} in {{section}}',
  bottomLine: "{{first_name}}'s scores were below most of the class. Please spend some time revising these topics at home.",
};
const fill = (t: string, v: Record<string, string | number>) => t.replace(/{{\s*(\w+)\s*}}/g, (_, k) => String(v[k] ?? ''));

// ---------- progress: rank movement and the monthly average ----------

/** How the previous period is named: "since last week". */
export function sinceLabel(days: number): string {
  if (days <= 8) return 'last week';
  if (days >= 12 && days <= 16) return 'the fortnight before';
  if (days >= 25 && days <= 35) return 'last month';
  return `the ${Math.round(days)} days before`;
}
export const ordinal = (n: number) => { const s = ['th', 'st', 'nd', 'rd'], v = n % 100; return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`; };

/** "▲ up 2 places since last week (was 6th)" — only for a rank the parent sees. */
export function rankMove(now: Standing, before: Standing | undefined, label: string): string {
  if (now.band !== 'top' || !now.rank || !before?.rank) return '';
  const d = before.rank - now.rank;
  if (!d) return `same as ${label}`;
  const n = Math.abs(d);
  return `${d > 0 ? '▲ up' : '▼ down'} ${n} place${n === 1 ? '' : 's'} since ${label} (was ${ordinal(before.rank)})`;
}

export interface Avg { pct: number; tests: number }
/** Average percentage of the tests each student sat (absences left out) among results added in (from, to]. */
export function averages(results: Result[], from: string, to: string): Map<string, Avg> {
  const acc = new Map<string, number[]>();
  for (const r of results) {
    const t = r.creation.slice(0, 19);
    if (isAbsent(r) || !maxOf(r) || !(t > from && t <= to)) continue;
    acc.set(r.student, [...(acc.get(r.student) ?? []), pctOf(r)]);
  }
  return new Map([...acc].map(([st, l]) => [st, { pct: mean(l), tests: l.length }]));
}

/**
 * Grade for a percentage, learnt from Frappe's own grades on these results (the API user can't read the
 * Grading Scale): each grade starts at the lowest percentage that got it. Null when it can't be told.
 */
export function gradeScale(results: Result[]): (pct: number) => string | null {
  const min = new Map<string, number>();
  for (const r of results) if (r.grade && maxOf(r)) min.set(r.grade, Math.min(min.get(r.grade) ?? Infinity, pctOf(r)));
  const bands = [...min].sort((a, b) => b[1] - a[1]);
  if (bands.length < 2) return () => null;
  return (pct) => (bands.find(([, m]) => pct + 1e-9 >= m) ?? bands[bands.length - 1])[0];
}

export const MIN_MONTH_TESTS = 2;   // fewer tests than this in a month is too thin to call an average
/** The last 30 days against the 30 before: the average, its grade and the shift ("▲ up 6% from last month's 78% (grade C → B)"). */
export function monthParts(now: Avg | undefined, before: Avg | undefined, gradeOf: (p: number) => string | null) {
  if (!now || now.tests < MIN_MONTH_TESTS) return null;
  const pct = Math.round(now.pct), grade = gradeOf(now.pct);
  let shift = '';
  if (before && before.tests >= MIN_MONTH_TESTS) {
    const q = Math.round(before.pct), gb = gradeOf(before.pct), d = pct - q;
    const change = grade && gb && grade !== gb ? ` (grade ${gb} → ${grade})` : '';
    shift = d ? `${d > 0 ? '▲ up' : '▼ down'} ${Math.abs(d)}% from last month's ${q}%${change}` : 'same as last month';
  }
  return { pct, grade, shift, tests: now.tests };
}

/** "84% (grade B) — ▲ up 6% from last month's 78% (grade C → B)" */
export function monthText(now: Avg | undefined, before: Avg | undefined, gradeOf: (p: number) => string | null): string {
  const m = monthParts(now, before, gradeOf);
  return m ? `${m.pct}%${m.grade ? ` (grade ${m.grade})` : ''}${m.shift ? ` — ${m.shift}` : ''}` : '';
}

/** What the previous period and the last two months looked like, per Frappe student. */
export interface Progress { before?: Standing; monthNow?: Avg; monthBefore?: Avg }

export interface StatementOptions {
  items: Result[];                              // what each student's message lists (e.g. not yet sent)
  cohort: Result[];                             // every result of those tests, for ranking
  sectionSizes: Map<string, number>;            // section (Frappe student group) → active students
  rules: RankRules; lines: Lines; period: string;
  progress?: Map<string, Progress>;
  gradeOf?: (pct: number) => string | null;
  since?: string;                               // "last week": what the rank is compared with
}

/** One "• Maths – …" line per subject: the score, or the average when the subject had several tests; its rank when shown. */
function subjectLines(list: Result[], rank: (subject: string) => Standing | undefined) {
  const by = new Map<string, Result[]>();
  for (const r of list) by.set(subjectOf(r), [...(by.get(subjectOf(r)) ?? []), r]);
  return [...by].sort((a, b) => a[0].localeCompare(b[0])).map(([subject, tests]) => {
    const sat = tests.filter((r) => !isAbsent(r));
    const st = rank(subject);
    const ranked = st?.band === 'top' ? ` · rank ${st.rank} of ${st.of}` : '';
    let what: string, pct: number | null = null;
    if (tests.length === 1) {
      const r = tests[0];
      const label = `${r.assessment_group ?? 'Test'}${r.held_on ? ` (${shortDate(r.held_on)})` : ''}`;
      pct = sat.length ? Math.round(pctOf(r)) : null;
      what = sat.length ? `${label}: ${num(score(r))}/${num(maxOf(r))} (${pct}%)` : `${label}: absent`;
    } else if (!sat.length) {
      what = `${tests.length} tests: absent`;
    } else {
      pct = Math.round(mean(sat.map(pctOf)));
      const max = maxOf(sat[0]);
      const avg = sat.every((r) => maxOf(r) === max) ? `${num(Math.round(mean(sat.map(score)) * 10) / 10)}/${num(max)} (${pct}%)` : `${pct}%`;
      const missed = tests.length - sat.length;
      what = `average ${avg} over ${sat.length} tests${missed ? ` (absent in ${missed})` : ''}`;
    }
    return { line: `• *${subject}* – ${what}${ranked}`, subject, tests: tests.length, pct, rank: st?.band === 'top' ? st.rank : null, of: st?.band === 'top' ? st.of : null };
  });
}

/**
 * One statement per Frappe student: subject-wise marks (averaged when a subject had several tests) with
 * subject ranks, the total, the class rank and how it moved, the monthly average — or the note, or nothing.
 */
export function buildStatements(o: StatementOptions): Map<string, StudentVars & { standing: Standing; results: string[] }> {
  const by = new Map<string, Result[]>();
  for (const r of o.items) by.set(r.student, [...(by.get(r.student) ?? []), r]);
  const overall = rankGroups(o.items, o.cohort, o.sectionSizes, o.rules);
  const perSubject = rankGroups(o.items, o.cohort, o.sectionSizes, o.rules, subjectOf);
  const gradeOf = o.gradeOf ?? (() => null);
  const out = new Map<string, StudentVars & { standing: Standing; results: string[] }>();
  for (const [student, list] of by) {
    list.sort((a, b) => testName(a).localeCompare(testName(b)));
    const section = list[0].student_group ?? '';
    const st = overall.get(`${student}|`) ?? { band: 'none' as const };
    const total = list.reduce((a, r) => a + score(r), 0);
    const max = list.reduce((a, r) => a + maxOf(r), 0);
    const percent = max ? Math.round((total / max) * 1000) / 10 : 0;
    const first = String(list[0].student_name ?? '').split(/\s+/)[0] || 'Your child';
    const pr = o.progress?.get(student);
    const move = rankMove(st, pr?.before, o.since ?? 'last week');
    const v = { rank: st.rank ?? '', of: st.of ?? '', section, first_name: first, rank_move: move };
    let rankLine = '';
    if (st.band === 'top') {
      rankLine = fill(o.lines.rankLine, v);
      if (move && !/{{\s*rank_move\s*}}/.test(o.lines.rankLine)) rankLine += ` — ${move}`;
    } else if (st.band === 'bottom') rankLine = fill(o.lines.bottomLine, v);
    const rankText = st.band === 'top' ? `rank ${st.rank} of ${st.of}${section ? ` in ${section}` : ''}${move ? `, ${move}` : ''}` : st.band === 'bottom' ? rankLine : '';
    const month = monthText(pr?.monthNow, pr?.monthBefore, gradeOf);
    const subjects = subjectLines(list, (subject) => perSubject.get(`${student}|${subject}`));
    out.set(student, {
      standing: st, results: list.map((r) => r.name),
      summary: `${num(total)}/${num(max)} · ${percent}%${st.band === 'top' ? ` · #${st.rank}/${st.of}` : st.band === 'bottom' ? ` · bottom ${100 - o.rules.topPct}%` : ''}`,
      vars: {
        period: o.period, exam: o.period, marks: subjects.map((x) => x.line).join('\n'),
        total: num(total), max: num(max), percent: String(percent), test_count: String(list.length),
        // Only the top band ever sees a number, even if a custom template uses {{rank}} directly
        rank: st.band === 'top' ? String(st.rank) : '', rank_of: st.band === 'top' ? String(st.of) : '', rank_line: rankLine,
        rank_move: move, rank_text: rankText,
        monthly_line: month ? `📈 Monthly average: ${month.replace(/^(\d+%)/, '*$1*')}` : '', month_text: month,
        month_avg: pr?.monthNow && pr.monthNow.tests >= MIN_MONTH_TESTS ? String(Math.round(pr.monthNow.pct)) : '',
        subjects: subjects.map(({ line: _l, ...x }) => x),
        tests: list.map((r) => ({ name: testName(r), date: r.held_on ? shortDate(r.held_on) : '', score: num(score(r)), max: num(maxOf(r)) })),
      },
    });
  }
  return out;
}

const shortDate = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });

/** "Marks added today (30 Oct 2026)" / "Marks added 24 Oct – 30 Oct 2026" */
export function periodLabel(from: string, to: string, what: 'added' | 'held'): string {
  const verb = what === 'held' ? 'Tests held' : 'Marks added';
  return from === to ? `${verb} on ${fmtDate(from)}` : `${verb} ${fmtDate(from)} – ${fmtDate(to)}`;
}

/** Tests whose marks look half-entered (fewer than `pct`% of the section has a result). */
export function incompleteTests(cohort: Result[], sectionSizes: Map<string, number>, pct: number): Map<string, { name: string; section: string; entered: number; size: number }> {
  const by = new Map<string, Result[]>();
  for (const r of cohort) by.set(r.assessment_plan, [...(by.get(r.assessment_plan) ?? []), r]);
  const out = new Map<string, { name: string; section: string; entered: number; size: number }>();
  for (const [plan, list] of by) {
    const section = list[0].student_group ?? '';
    const size = sectionSizes.get(section) ?? 0;
    const entered = new Set(list.map((r) => r.student)).size;
    if (size && entered * 100 < size * pct) out.set(plan, { name: testName(list[0]), section, entered, size });
  }
  return out;
}

/** "2026-10-31 19:00:00" in the app timezone — the format Frappe stores `creation` in (Frappe runs on the school's timezone). */
export function frappeNow(d = new Date()): string {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: process.env.APP_TIMEZONE || 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(d).reduce<Record<string, string>>((o, x) => ({ ...o, [x.type]: x.value }), {});
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** "7 Dec 2026 – 13 Dec 2026" — the days a summary covers (a run at 17:00 last Saturday covers from Sunday). */
export function weekLabel(since: string, until: string): string {
  const a = addDays(since.slice(0, 10), since.slice(11, 19) >= '12:00:00' ? 1 : 0);
  const b = until.slice(0, 10);
  return a >= b ? fmtDate(b) : `${fmtDate(a)} – ${fmtDate(b)}`;
}

/** Frappe datetime string ("2026-10-29 11:14:16.566") shifted by whole days, same format. */
export function shiftFrappeTime(t: string, days: number): string {
  const d = new Date(`${t.slice(0, 19).replace(' ', 'T')}Z`);
  return new Date(d.getTime() + days * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
}
