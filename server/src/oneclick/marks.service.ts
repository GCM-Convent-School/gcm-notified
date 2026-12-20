import { BadRequestException, Body, Controller, Get, Injectable, Logger, Put } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { Db } from '../db/db.service';
import { frappeConfigured } from '../config';
import { addDays } from '../campaigns/schedule';
import { FrappeAccessError, FrappeSyncService } from '../contacts/frappe-sync.service';
import { SettingsService } from '../settings/settings.service';
import { publicBase } from '../meta/templates';
import { StudentRow } from '../campaigns/render';
import { normAdm, UmExam, UmRanked, UpmarkService } from '../upmark/upmark.service';
import { appTimeToDate, buildStatement, ClassFill, frappeNow, Lines, markKey, periodLabel, RankRules, sinceLabel, StudentMarks } from './marks';
import { StudentVars } from './build';

const isDay = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const dayDiff = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
/** "Grade 8 A": how a test's class and section read in lists. */
export const sectionName = (e: Pick<UmExam, 'class' | 'section'>) => [e.class, e.section].filter(Boolean).join(' ');
/** "Maths – FA2 (Grade 8 A)" */
export const examName = (e: UmExam) => `${e.subjects.join(', ')} – ${e.test || e.category}`;

export interface TestFilter { from?: string; to?: string; dateField?: 'added' | 'held'; groupIds?: number[]; types?: string[] }
export interface Statement extends StudentVars { results: { name: string; plan: string }[] }

/**
 * Marks from UpMark → one statement per student in the app (matched on the admission number).
 * Shared by manual marks and batch schedules. UpMark gives approved marks only.
 */
@Injectable()
export class MarksService {
  private readonly log = new Logger('Marks');
  private readonly examCache = new Map<number, UmExam>();

  constructor(private readonly db: Db, private readonly frappe: FrappeSyncService, private readonly settings: SettingsService,
    private readonly upmark: UpmarkService) {}

  /** Frappe reads for fee reminders (marks come from UpMark). */
  async frappeGet<T>(doctype: string, fields: string[], filters?: unknown[]): Promise<T[]> {
    if (!frappeConfigured()) throw new BadRequestException('Frappe is not configured (FRAPPE_URL / FRAPPE_API_KEY / FRAPPE_API_SECRET)');
    try { return await this.frappe.get<T>(doctype, fields, filters); } catch (e) {
      throw new BadRequestException(e instanceof FrappeAccessError
        ? `GCM Notified can't read "${e.doctype}" in Frappe yet. Ask the Frappe admin to give the API user's role read permission on ${e.doctype}.`
        : (e as Error).message);
    }
  }

  /** Approved tests from UpMark, remembered so a manual send can find the ones that were ticked. */
  async exams(q: Parameters<UpmarkService['exams']>[0]): Promise<UmExam[]> {
    const list = await this.upmark.exams(q);
    for (const e of list) this.examCache.set(e.exam_id, e);
    return list;
  }

  /** Admission numbers of active students in the chosen classes/sections of the app (null = whole school). */
  private async admissionsOf(groupIds: number[]): Promise<Set<string> | null> {
    const ids = groupIds.map(Number).filter(Number.isFinite);
    if (!ids.length) return null;
    const rows = await this.db.query<{ admission_no: string }>(
      `select s.admission_no from students s join contact_groups g on g.id = s.group_id
       where s.active and (g.id = any($1) or g.parent_id = any($1))`, [ids]);
    return new Set(rows.map((r) => normAdm(r.admission_no)));
  }

  /** UpMark sections ("Grade 8|A") that hold students of the chosen app groups (null = all). */
  private async sectionsOf(groupIds: number[]): Promise<Set<string> | null> {
    const adms = await this.admissionsOf(groupIds);
    if (!adms) return null;
    return new Set((await this.upmark.students()).filter((s) => adms.has(normAdm(s.admission_no))).map((s) => `${s.class}|${s.section}`));
  }

  /** The tests matching the filters, for the manual picker: one row per approved test (a test belongs to one section). */
  async tests(f: TestFilter) {
    const from = isDay(f.from) ? f.from : null, to = isDay(f.to) ? f.to : from;
    if (!from || !to) throw new BadRequestException('Choose the dates');
    if (to < from) throw new BadRequestException('The end date is before the start date');
    // "held": the test's own date; "added": when the admin approved it (UpMark has no other "added" time)
    const found = f.dateField === 'held'
      ? await this.exams({ from, to })
      : (await this.exams({ approved_since: appTimeToDate(`${from} 00:00:00`).toISOString() }))
        .filter((e) => localDay(e.approved_at) >= from && localDay(e.approved_at) <= to);
    const [sections, roster] = await Promise.all([this.sectionsOf(f.groupIds ?? []), this.upmark.students()]);
    const inClasses = found.filter((e) => !sections || sections.has(`${e.class}|${e.section}`));
    const types = [...new Set(inClasses.map((e) => e.category).filter(Boolean))].sort();
    const want = new Set(f.types ?? []);
    const picked = inClasses.filter((e) => !want.size || want.has(e.category));
    const size = new Map<string, number>();
    for (const s of roster) size.set(`${s.class}|${s.section}`, (size.get(`${s.class}|${s.section}`) ?? 0) + 1);
    const plans = picked.map((e) => String(e.exam_id));
    const sent = new Map((await this.db.query<{ plan: string; n: number }>(
      `select plan, count(distinct student_id)::int n from marks_sent where plan = any($1) group by plan`, [plans])).map((r) => [r.plan, r.n]));
    const tests = picked.map((e) => ({
      plan: String(e.exam_id), name: examName(e), course: e.subjects.join(', '), type: e.category, class: e.class, section: sectionName(e),
      heldOn: e.date, results: e.scored + e.absent, size: size.get(`${e.class}|${e.section}`) ?? 0, sent: sent.get(String(e.exam_id)) ?? 0,
      addedFrom: localDay(e.approved_at), addedTo: localDay(e.approved_at),
    })).sort((a, b) => b.addedTo.localeCompare(a.addedTo) || a.section.localeCompare(b.section) || a.name.localeCompare(b.name));
    return { tests, types, testDates: true };
  }

  /**
   * Statements for students in the app who have marks in `exams`. Ranks, subject ranks and the change since the
   * period before come from UpMark for the test dates `from`–`to`; the monthly average for the 30 days to `to`.
   * `skip` leaves out marks already sent (manual). Returns local student id → statement.
   */
  async statements(exams: UmExam[], from: string, to: string, period: string, groupIds: number[] = [], skip?: Set<string>) {
    const s = (await this.settings.get()).marksReport;
    const examIds = new Set(exams.map((e) => e.exam_id));
    const sections = new Set(exams.map((e) => `${e.class}|${e.section}`));
    const adms = await this.admissionsOf(groupIds);
    const pupils = (await this.upmark.students()).filter((p) => sections.has(`${p.class}|${p.section}`) && (!adms || adms.has(normAdm(p.admission_no))));
    const app = await this.db.query<StudentRow & { frappe_id: string }>(
      `select * from students where active and upper(trim(admission_no)) = any($1) order by program, section, student_name`, [pupils.map((p) => normAdm(p.admission_no))]);
    const byAdm = new Map(app.map((st) => [normAdm(st.admission_no), st]));
    const days = dayDiff(from, to) + 1;
    const monthFrom = addDays(to, -29);

    // Per class: everyone's rank for the period, and the 30-day averages (one call each)
    const classes = [...new Set(pupils.map((p) => p.class))];
    const ranks = new Map<string, UmRanked>(), months = new Map<string, UmRanked>(), fills = new Map<string, ClassFill>();
    for (const cls of classes) {
      const sum = await this.upmark.classSummary(cls, from, to);
      fills.set(cls, { total: sum.overall.students_total, withData: sum.overall.students_with_data });
      for (const r of sum.students) ranks.set(normAdm(r.admission_no), r);
      // The monthly average is an extra: if UpMark can't give it, the marks still go out
      try {
        for (const r of (await this.upmark.classSummary(cls, monthFrom, to)).students) months.set(normAdm(r.admission_no), r);
      } catch (e) { this.log.warn(`Monthly averages for ${cls} not added: ${(e as Error).message}`); }
    }

    const data = new Map<number, Statement>();
    const students: (StudentRow & { frappe_id: string })[] = [];
    const since = sinceLabel(days);
    for (const p of pupils) {
      const st = byAdm.get(normAdm(p.admission_no));
      const overall = ranks.get(normAdm(p.admission_no));
      if (!st || !overall || !overall.tests) continue;                 // not in the app, or nothing marked in the period
      const marks = (await this.upmark.marks(p.admission_no, from, to))
        .filter((m) => examIds.has(m.exam_id) && !skip?.has(markKey(normAdm(p.admission_no), m)));
      if (!marks.length) continue;
      const subjects = await this.upmark.subjects(p.admission_no, from, to);
      const input: StudentMarks = { adm: normAdm(p.admission_no), name: p.name || st.student_name, class: p.class, marks, overall, subjects, month: months.get(normAdm(p.admission_no)) };
      const built = buildStatement(input, { rules: s.rules, lines: s.lines, period, since, fill: fills.get(p.class) });
      if (!built) continue;
      students.push(st);
      data.set(st.id, { summary: built.summary, vars: built.vars, results: built.results });
    }
    const cards = await this.cardTokens(students.map((st) => st.id));
    for (const [id, v] of data) {
      const token = cards.get(id) ?? '';
      v.vars = { ...v.vars, scorecard_token: token, scorecard_link: token ? `${publicBase()}/s/${token}` : '' };
    }
    students.sort((a, b) => String(a.program ?? '').localeCompare(String(b.program ?? '')) || String(a.section ?? '').localeCompare(String(b.section ?? '')) || a.student_name.localeCompare(b.student_name));
    return { students, data, notInApp: pupils.filter((p) => !byAdm.has(normAdm(p.admission_no)) && ranks.get(normAdm(p.admission_no))?.tests).length };
  }

  /** Each student's score card code (made once, then reused in every message): the link is PUBLIC_URL/s/<code>. */
  async cardTokens(studentIds: number[]): Promise<Map<number, string>> {
    if (!studentIds.length) return new Map();
    const have = await this.db.query<{ student_id: number; token: string }>('select student_id, token from scorecard_links where student_id = any($1)', [studentIds]);
    const found = new Map(have.map((r) => [r.student_id, r.token]));
    const missing = studentIds.filter((id) => !found.has(id));
    if (missing.length) {
      await this.db.query(`insert into scorecard_links(student_id, token) select * from unnest($1::int[], $2::text[]) on conflict (student_id) do nothing`,
        [missing, missing.map(() => randomBytes(18).toString('base64url'))]);
      for (const r of await this.db.query<{ student_id: number; token: string }>('select student_id, token from scorecard_links where student_id = any($1)', [missing])) found.set(r.student_id, r.token);
    }
    return found;
  }

  /** Manual: ticked tests → statements (marks already sent are left out unless `includeSent`). */
  async forTests(b: { plans?: string[]; includeSent?: boolean; groupIds?: number[] } & TestFilter) {
    const ids = [...new Set((b.plans ?? []).map(Number).filter(Number.isFinite))];
    if (!ids.length) throw new BadRequestException('Tick at least one test');
    if (ids.some((id) => !this.examCache.has(id))) await this.exams({});
    const exams = ids.map((id) => this.examCache.get(id)).filter(Boolean) as UmExam[];
    if (!exams.length) throw new BadRequestException('Those tests are no longer approved in UpMark — search again');
    const dates = exams.map((e) => e.date).sort();
    const from = dates[0], to = dates[dates.length - 1];
    const sent = new Set((await this.db.query<{ result_name: string }>('select result_name from marks_sent where plan = any($1)', [ids.map(String)])).map((r) => r.result_name));
    const period = periodLabel(from, to);
    const r = await this.statements(exams, from, to, period, b.groupIds ?? [], b.includeSent ? undefined : sent);
    return { ...r, period, alreadySent: b.includeSent ? 0 : sent.size };
  }

  /** Batch: tests approved in (since, until] (app-timezone times) → their statements. */
  async forWindow(since: Date, until: Date, fallbackPeriod: string, groupIds: number[]) {
    const exams = (await this.exams({ approved_since: since.toISOString() })).filter((e) => Date.parse(e.approved_at) <= until.getTime());
    const sections = await this.sectionsOf(groupIds);
    const mine = exams.filter((e) => !sections || sections.has(`${e.class}|${e.section}`));
    if (!mine.length) return { exams: mine, period: fallbackPeriod, students: [], data: new Map<number, Statement>(), notInApp: 0 };
    // Ranks over the test dates of what was approved, up to today; the message names the days the tests were held
    const dates = mine.map((e) => e.date).sort();
    const to = frappeNow(until).slice(0, 10);
    const from = dates[0] < to ? dates[0] : to;
    const period = periodLabel(from, dates[dates.length - 1] < to ? dates[dates.length - 1] : to);
    return { exams: mine, period, ...(await this.statements(mine, from, to, period, groupIds)) };
  }

  async recordSent(data: Map<number, Statement>, campaignId: number | null, runId: number | null) {
    for (const [studentId, st] of data) {
      for (const r of st.results) {
        await this.db.query(`insert into marks_sent(result_name, plan, student_id, campaign_id, run_id) values ($1,$2,$3,$4,$5) on conflict (result_name) do nothing`,
          [r.name, r.plan, studentId, campaignId, runId]);
      }
    }
  }
}

/** The app-timezone day of an exact time ("2026-12-14T09:12:41Z" → "2026-12-14"). */
export const localDay = (iso: string) => frappeNow(new Date(iso)).slice(0, 10);

/** Rank rules and the rank lines, shared by batch summaries and manual marks (they used to sit in the Daily report). */
@Controller('oneclick/marks-settings')
export class MarksSettingsController {
  constructor(private readonly settings: SettingsService, private readonly db: Db) {}

  @Get() async get() {
    const m = (await this.settings.get()).marksReport;
    return { rules: m.rules, lines: m.lines };
  }

  @Put() async save(@Body() b: { rules?: Partial<RankRules>; lines?: Partial<Lines> }) {
    const cur = (await this.settings.get()).marksReport;
    await this.settings.update({ marksReport: { ...cur, rules: { ...cur.rules, ...(b?.rules ?? {}) }, lines: { ...cur.lines, ...(b?.lines ?? {}) } } });
    const m = (await this.settings.get()).marksReport;
    await this.db.event('settings', `Marks ranks: shown when ≥ ${m.rules.minRanked} students and ≥ ${m.rules.minEnteredPct}% of the section are marked; top ${m.rules.topPct}% see their rank`);
    return this.get();
  }
}
