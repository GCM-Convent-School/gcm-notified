import { Controller, Get, Injectable, Logger, Param, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public } from '../auth/auth';
import { Db } from '../db/db.service';
import { SettingsService } from '../settings/settings.service';
import { fmtDate, num } from './build';
import {
  averageRanks, averages, frappeNow, gradeScale, isAbsent, Lines, monthParts, pctOf, RankRules, rankMove, Result, shiftFrappeTime, standings, Standing, subjectOf,
} from './marks';
import { MarksService } from './marks.service';

// The score card a marks message links to: PUBLIC_URL/s/<code>. No login — the code is random and
// unguessable, and the page shows only that one child's own marks (never another child's name or score).

const when = (r: Result) => r.held_on ?? r.creation.slice(0, 10);
const mean = (l: number[]) => l.reduce((a, b) => a + b, 0) / (l.length || 1);
const shown = (st: Standing | undefined) => (st?.band === 'top' ? `${st.rank} of ${st.of}` : null);

export interface CardInput {
  student: { frappeId: string; name: string; className: string | null; section: string | null };
  mine: Result[];          // this child's results (with test dates when readable)
  cohort: Result[];        // every result of those tests, for ranks
  sectionSize: number; rules: RankRules; lines: Lines;
  now: string;             // Frappe time (app timezone)
}

/** Everything the score card shows, worked out from Frappe's results. Ranks follow the same fairness rules as the messages. */
export function scorecard(i: CardInput) {
  const me = i.student.frappeId;
  const gradeOf = gradeScale(i.cohort.length ? i.cohort : i.mine);
  const section = i.mine[0]?.student_group ?? i.student.section ?? '';
  const peers = i.cohort.filter((r) => (r.student_group ?? '') === section);
  const first = i.student.name.split(/\s+/)[0] || 'Your child';
  const note = (st: Standing | undefined) => (st?.band === 'bottom' ? i.lines.bottomLine.replace(/{{\s*first_name\s*}}/g, first).replace(/{{\s*\w+\s*}}/g, '') : null);

  const tests = [...i.mine].sort((a, b) => when(b).localeCompare(when(a)) || b.creation.localeCompare(a.creation)).map((r) => {
    const absent = isAbsent(r);
    const pct = absent || !r.maximum_score ? null : Math.round(pctOf(r));
    return {
      date: when(r), subject: subjectOf(r), type: r.assessment_group ?? '', score: num(Number(r.total_score ?? 0)), max: num(Number(r.maximum_score ?? 0)),
      pct, absent, grade: absent ? null : r.grade ?? (pct === null ? null : gradeOf(pct)),
      rank: shown(standings(peers, [r.assessment_plan], i.sectionSize, i.rules).get(me)),
    };
  });

  const bySubject = new Map<string, Result[]>();
  for (const r of i.mine) bySubject.set(subjectOf(r), [...(bySubject.get(subjectOf(r)) ?? []), r]);
  const subjects = [...bySubject].sort((a, b) => a[0].localeCompare(b[0])).map(([subject, list]) => {
    const sat = list.filter((r) => !isAbsent(r) && r.maximum_score);
    const avg = sat.length ? mean(sat.map(pctOf)) : null;
    const latest = [...list].sort((a, b) => when(b).localeCompare(when(a)))[0];
    return {
      subject, tests: list.length, absent: list.length - sat.length,
      avg: avg === null ? null : Math.round(avg), grade: avg === null ? null : gradeOf(avg),
      best: sat.length ? Math.round(Math.max(...sat.map(pctOf))) : null,
      latest: isAbsent(latest) ? 'absent' : `${num(Number(latest.total_score ?? 0))}/${num(Number(latest.maximum_score ?? 0))}`,
      rank: shown(averageRanks(peers, [...new Set(list.map((r) => r.assessment_plan))], i.sectionSize, i.rules).get(me)),
    };
  });

  const sat = i.mine.filter((r) => !isAbsent(r) && r.maximum_score);
  const avg = sat.length ? mean(sat.map(pctOf)) : null;
  const overallSt = averageRanks(peers, [...new Set(i.mine.map((r) => r.assessment_plan))], i.sectionSize, i.rules).get(me);

  // Class rank on the latest week with marks, and how it moved from the week before
  const latestAdded = i.mine.map((r) => r.creation.slice(0, 19)).sort().pop();
  let week: { from: string; to: string; rank: string | null; move: string; note: string | null } | null = null;
  if (latestAdded) {
    const from = shiftFrappeTime(latestAdded, -7), prevFrom = shiftFrappeTime(latestAdded, -14);
    const inWeek = i.mine.filter((r) => r.creation.slice(0, 19) > from);
    const plans = [...new Set(inWeek.map((r) => r.assessment_plan))];
    const prev = i.mine.filter((r) => r.creation.slice(0, 19) > prevFrom && r.creation.slice(0, 19) <= from && !plans.includes(r.assessment_plan));
    const now = standings(peers, plans, i.sectionSize, i.rules).get(me) ?? { band: 'none' as const };
    const before = prev.length ? standings(peers, [...new Set(prev.map((r) => r.assessment_plan))], i.sectionSize, i.rules).get(me) : undefined;
    week = { from: from.slice(0, 10), to: latestAdded.slice(0, 10), rank: shown(now), move: rankMove(now, before, 'the week before'), note: note(now) };
  }

  // Last 30 days against the 30 before, and month by month
  const month = monthParts(averages(i.mine, shiftFrappeTime(i.now, -30), i.now).get(me), averages(i.mine, shiftFrappeTime(i.now, -60), shiftFrappeTime(i.now, -30)).get(me), gradeOf);
  const byMonth = new Map<string, number[]>();
  for (const r of sat) byMonth.set(when(r).slice(0, 7), [...(byMonth.get(when(r).slice(0, 7)) ?? []), pctOf(r)]);
  const months = [...byMonth].sort((a, b) => b[0].localeCompare(a[0])).slice(0, 6).map(([m, l]) => ({
    month: new Date(`${m}-15T12:00:00Z`).toLocaleDateString('en-IN', { month: 'short', year: 'numeric', timeZone: 'UTC' }),
    avg: Math.round(mean(l)), tests: l.length, grade: gradeOf(mean(l)),
  }));

  return {
    student: { name: i.student.name, className: i.student.className, section: section || i.student.section },
    overall: { avg: avg === null ? null : Math.round(avg), grade: avg === null ? null : gradeOf(avg), tests: i.mine.length, rank: shown(overallSt), note: note(overallSt) },
    week, month, months, subjects, tests,
  };
}
export type Card = ReturnType<typeof scorecard>;

// ---------- page ----------

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const tone = (pct: number | null) => (pct === null ? '' : pct >= 85 ? 'good' : pct >= 60 ? 'ok' : 'low');

const CSS = `
*{box-sizing:border-box}body{margin:0;font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#f4f6f5;color:#1f2a24}
main{max-width:760px;margin:0 auto;padding:16px 14px 40px}
.school{display:flex;align-items:center;gap:10px;color:#166534;font-weight:600;font-size:14px}
.logo{width:34px;height:34px;border-radius:9px;background:#166534;color:#fff;display:grid;place-items:center;font-size:18px}
h1{font-size:22px;margin:14px 0 2px}.sub{color:#5b6b62;font-size:13px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px;margin:16px 0}
.tile{background:#fff;border:1px solid #e3e8e5;border-radius:14px;padding:12px 14px}
.tile .k{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:#6b7a71}.tile .v{font-size:24px;font-weight:700;margin-top:2px}
.tile .h{font-size:13px;color:#4b5a52;margin-top:2px}
section{background:#fff;border:1px solid #e3e8e5;border-radius:14px;padding:12px 14px;margin-top:12px}
h2{font-size:15px;margin:0 0 8px}
table{width:100%;border-collapse:collapse;font-size:14px}th{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:#6b7a71;text-align:left;font-weight:600;padding:6px 6px;border-bottom:1px solid #e3e8e5}
td{padding:7px 6px;border-bottom:1px solid #f0f2f1;vertical-align:top}td.n,th.n{text-align:right;white-space:nowrap}
.scroll{overflow-x:auto}.muted{color:#6b7a71;font-size:12px}
.pill{display:inline-block;border-radius:999px;padding:1px 8px;font-size:12px;font-weight:600}
.good{background:#dcfce7;color:#166534}.ok{background:#fef9c3;color:#854d0e}.low{background:#fee2e2;color:#991b1b}.ab{background:#e5e7eb;color:#374151}
.bar{height:8px;border-radius:9px;background:#e8ecea;overflow:hidden;min-width:80px}.bar i{display:block;height:100%;background:#16a34a}
.up{color:#166534}.down{color:#b45309}
footer{margin-top:16px;color:#6b7a71;font-size:12px}
.p{display:none}
@media (max-width:520px){.w{display:none}.p{display:block}span.p{display:inline}th,td{padding-left:4px;padding-right:4px}table{font-size:13px}th{font-size:10px}.bar{min-width:50px}}
`;

/** "17 Dec 2026" on a wide screen, "17 Dec" on a phone. */
const dayMonth = (d: string) => { const f = fmtDate(d); const i = f.lastIndexOf(' '); return `${esc(f.slice(0, i))}<span class="w">${esc(f.slice(i))}</span>`; };

const move = (s: string) => (s ? `<div class="h ${s.startsWith('▲') ? 'up' : s.startsWith('▼') ? 'down' : ''}">${esc(s)}</div>` : '');
const pctPill = (pct: number | null, absent = false) => (absent ? '<span class="pill ab">absent</span>' : pct === null ? '—' : `<span class="pill ${tone(pct)}">${pct}%</span>`);

function layout(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title><meta property="og:title" content="Score card · GCM Convent School">
<meta property="og:description" content="Marks, class rank and progress"><style>${CSS}</style></head>
<body><main><div class="school"><div class="logo">🎓</div>GCM Convent School</div>${body}</main></body></html>`;
}

export function renderCard(c: Card, updated: string): string {
  const cls = [c.student.className, c.student.section && c.student.section !== c.student.className ? c.student.section : null].filter(Boolean).join(' · ');
  const tiles = [
    `<div class="tile"><div class="k">Overall average</div><div class="v">${c.overall.avg === null ? '—' : `${c.overall.avg}%`}</div>
      <div class="h">${c.overall.grade ? `Grade ${esc(c.overall.grade)} · ` : ''}${c.overall.tests} test${c.overall.tests === 1 ? '' : 's'}${c.overall.rank ? ` · rank ${esc(c.overall.rank)}` : ''}</div></div>`,
    c.month ? `<div class="tile"><div class="k">Last 30 days</div><div class="v">${c.month.pct}%</div>${move(c.month.shift)}
      <div class="h">${c.month.grade ? `Grade ${esc(c.month.grade)} · ` : ''}${c.month.tests} tests</div></div>` : '',
    c.week ? `<div class="tile"><div class="k">Class rank · latest week</div><div class="v">${c.week.rank ? esc(c.week.rank) : '—'}</div>
      ${move(c.week.move)}<div class="h">${c.week.rank ? `Tests marked ${esc(fmtDate(c.week.from))} – ${esc(fmtDate(c.week.to))}` : c.week.note ? esc(c.week.note) : 'Shared once enough of the class has been marked'}</div></div>` : '',
  ].join('');
  const subjects = c.subjects.length ? `<section><h2>Subject-wise</h2><div class="scroll"><table>
    <tr><th>Subject</th><th class="n">Tests</th><th class="n">Average</th><th class="n w">Grade</th><th class="n w">Best</th><th class="n">Latest</th><th class="n">Rank</th></tr>
    ${c.subjects.map((s) => `<tr><td>${esc(s.subject)}</td><td class="n">${s.tests}${s.absent ? `<div class="muted">${s.absent} absent</div>` : ''}</td>
      <td class="n">${pctPill(s.avg)}${s.grade ? `<div class="muted p">grade ${esc(s.grade)}</div>` : ''}</td><td class="n w">${esc(s.grade ?? '—')}</td><td class="n w">${s.best === null ? '—' : `${s.best}%`}</td>
      <td class="n">${esc(s.latest)}</td><td class="n">${esc(s.rank ?? '—')}</td></tr>`).join('')}
  </table></div></section>` : '';
  const months = c.months.length > 1 ? `<section><h2>Month by month</h2><table>
    ${c.months.map((m) => `<tr><td style="width:90px">${esc(m.month)}</td><td><div class="bar"><i style="width:${Math.max(2, Math.min(100, m.avg))}%"></i></div></td>
      <td class="n">${m.avg}%</td><td class="n">${esc(m.grade ?? '')}</td><td class="n muted">${m.tests} test${m.tests === 1 ? '' : 's'}</td></tr>`).join('')}
  </table></section>` : '';
  const tests = c.tests.length ? `<section><h2>Every test</h2><div class="scroll"><table>
    <tr><th>Date</th><th>Subject · test</th><th class="n">Marks</th><th class="n">%</th><th class="n w">Grade</th><th class="n">Rank</th></tr>
    ${c.tests.map((t) => `<tr><td class="muted" style="white-space:nowrap">${dayMonth(t.date)}</td><td>${esc(t.subject)}<div class="muted">${esc(t.type)}</div></td>
      <td class="n">${t.absent ? '—' : `${esc(t.score)}/${esc(t.max)}`}</td><td class="n">${pctPill(t.pct, t.absent)}</td><td class="n w">${esc(t.grade ?? '—')}</td><td class="n">${esc(t.rank ?? '—')}</td></tr>`).join('')}
  </table></div></section>` : '<section><p>No marks have been entered yet this year.</p></section>';
  return layout(`Score card · ${c.student.name}`, `<h1>${esc(c.student.name)}</h1><div class="sub">${esc(cls || 'Class not on record')} · updated ${esc(updated)}</div>
<div class="tiles">${tiles}</div>${subjects}${months}${tests}
<footer>Ranks are among classmates in the same section and are shown only when enough of the class has been marked; equal marks share a rank.
Absent tests are not counted in averages. For any question about these marks, please contact the class teacher.</footer>`);
}

const message = (title: string, text: string) => layout(title, `<section style="margin-top:20px"><h2>${esc(title)}</h2><p>${esc(text)}</p></section>`);
const NOT_FOUND = { status: 404, html: message('Score card not found', 'This link is not valid any more. Please use the link in the latest marks message from the school.') };

@Injectable()
export class ScorecardService {
  private readonly log = new Logger('Scorecard');
  private readonly cache = new Map<string, { at: number; html: string }>();
  private readonly hits = new Map<string, { n: number; reset: number }>();

  constructor(private readonly db: Db, private readonly marks: MarksService, private readonly settings: SettingsService) {}

  /** At most 60 pages per address per 10 minutes: plenty for a family, a wall for anyone guessing codes. */
  limited(ip: string): boolean {
    const now = Date.now();
    const h = this.hits.get(ip);
    if (!h || h.reset < now) {
      if (this.hits.size > 5000) this.hits.clear();
      this.hits.set(ip, { n: 1, reset: now + 600_000 });
      return false;
    }
    return ++h.n > 60;
  }

  async page(token: string): Promise<{ status: number; html: string }> {
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return NOT_FOUND;
    const row = await this.db.one<{ frappe_id: string | null; student_name: string; program: string | null; section: string | null; active: boolean }>(
      `select s.frappe_id, s.student_name, s.program, s.section, s.active from scorecard_links l join students s on s.id = l.student_id where l.token = $1`, [token]);
    if (!row || !row.active || !row.frappe_id) return NOT_FOUND;
    await this.db.query(`update scorecard_links set opens = opens + 1, last_opened_at = now() where token = $1`, [token]);
    const hit = this.cache.get(token);
    if (hit && Date.now() - hit.at < 10 * 60_000) return { status: 200, html: hit.html };   // marks are entered in batches: 10 minutes is fresh enough
    try {
      const now = frappeNow();
      const mine = await this.marks.withDates(await this.marks.results([['student', '=', row.frappe_id], ['creation', '>', shiftFrappeTime(now, -365)]]));
      const plans = [...new Set(mine.map((r) => r.assessment_plan))];
      const cohort = plans.length ? await this.marks.resultsOfPlans(plans) : [];
      const sizes = await this.marks.sectionSizes();
      const m = (await this.settings.get()).marksReport;
      const section = mine[0]?.student_group ?? row.section ?? '';
      const card = scorecard({
        student: { frappeId: row.frappe_id, name: row.student_name, className: row.program, section: row.section },
        mine, cohort, sectionSize: sizes.get(section) ?? 0, rules: m.rules, lines: m.lines, now,
      });
      const updated = new Date().toLocaleString('en-IN', { timeZone: process.env.APP_TIMEZONE || 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
      const html = renderCard(card, updated);
      if (this.cache.size > 300) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(token, { at: Date.now(), html });
      return { status: 200, html };
    } catch (e) {
      this.log.warn(`Score card not built: ${(e as Error).message}`);
      return { status: 503, html: message('Score card unavailable', "The school's records can't be reached right now. Please try again in a few minutes.") };
    }
  }
}

/** GET /s/<code> — outside /api, no login (see main.ts). */
@Public()
@Controller('s')
export class ScorecardController {
  constructor(private readonly svc: ScorecardService) {}

  @Get(':token')
  async show(@Param('token') token: string, @Req() req: Request, @Res() res: Response) {
    res.set({
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    });
    if (this.svc.limited(req.ip ?? '')) return res.status(429).send(message('Too many requests', 'Please wait a few minutes and open the link again.'));
    const r = await this.svc.page(token);
    return res.status(r.status).send(r.html);
  }
}
