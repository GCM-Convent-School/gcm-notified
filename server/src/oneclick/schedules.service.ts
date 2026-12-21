import {
  BadRequestException, Body, Controller, Delete, Get, Injectable, Logger, NotFoundException, OnApplicationBootstrap, Param, ParseIntPipe, Post, Put,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Db } from '../db/db.service';
import { AlertsService } from '../alerts/alerts.service';
import { CampaignsService } from '../campaigns/campaigns.service';
import { checkTemplate } from '../campaigns/render';
import { localDay } from '../campaigns/schedule';
import type { Use } from '../meta/templates';
import { appTimeToDate, frappeNow, weekLabel } from './marks';
import { examName, MarksService, sectionName } from './marks.service';
import { OneClickService } from './oneclick.service';
import { UpmarkService, normAdm } from '../upmark/upmark.service';
import { classOrder, DEFAULT_EXCLUDE, isExcluded, PLAN_DAYS, PLAN_TARGET, PLAN_WEEKS, PlanClass, planBatches, planWarnings, preferredDay } from './batchplan';
import { batchWindow, cleanRecurrence, describe, dueAction, isHm, nextSlot, nextSlots, periodDays, previousSlot, Recurrence, retryAt, sendAtFor, Timing } from './recurrence';

export const BATCH_TEMPLATE = `Dear Parent,

Marks summary of *{{student_name}}* ({{section}}) — {{period}}:

{{marks}}

*Total: {{total}} / {{max}} ({{percent}}%)*
{{rank_line}}
{{monthly_line}}

📄 Full score card: {{scorecard_link}}

— GCM Convent School`;

/** The default before subject-wise marks and the score card: a batch still on it gets the new one. */
const OLD_BATCH_TEMPLATE = `Dear Parent,

Marks summary of *{{student_name}}* ({{section}}) — {{period}}:

{{marks}}

*Total: {{total}} / {{max}} ({{percent}}%)*
{{rank_line}}

— GCM Convent School`;
const current = (t: string) => (t.trim() === OLD_BATCH_TEMPLATE ? BATCH_TEMPLATE : t);

export interface ScheduleRow {
  id: number; kind: string; name: string; group_ids: number[]; recurrence: Recurrence; send_time: string; prepare_time: string | null; skip_holidays: boolean;
  enabled: boolean; template: string; options: Record<string, unknown>; next_run_at: Date | null; enabled_at: Date | null;
  created_at: Date; updated_at: Date;
}
export interface ScheduleInput { name?: string; groupIds?: number[]; recurrence?: unknown; time?: string; prepareTime?: string | null; skipHolidays?: boolean; enabled?: boolean; template?: string }
interface RunSummary { since: string; until: string; period?: string; students: number; messages: number; campaignId: number | null; [k: string]: unknown }

/** One kind of special notification a schedule can send. Only marks is wired up; fees etc. would add an entry here. */
interface KindDef { title: string; use: Use; defaultTemplate: string }
const KINDS: Record<string, KindDef> = {
  marks: { title: 'Marks summary', use: 'marks_batch', defaultTemplate: BATCH_TEMPLATE },
};

/** The scheduler's slot is the prepare time when the batch prepares early, else the send time. */
const timing = (s: Pick<ScheduleRow, 'recurrence' | 'send_time' | 'prepare_time' | 'skip_holidays'>): Timing =>
  ({ recurrence: s.recurrence, time: s.prepare_time ?? s.send_time, skipHolidays: s.skip_holidays });
/** "every Monday at 05:00 (prepared from 01:00)" */
const describeBatch = (s: Pick<ScheduleRow, 'recurrence' | 'send_time' | 'prepare_time' | 'skip_holidays'>) =>
  `${describe({ recurrence: s.recurrence, time: s.send_time, skipHolidays: s.skip_holidays })}${s.prepare_time ? ` (prepared from ${s.prepare_time})` : ''}`;

/**
 * Batch schedules: the admin groups classes/sections into batches, each with its own recurrence
 * (weekly days, every N days from a start date, or a day of the month). The schedules are rows; one
 * minute tick runs whichever is due, so there is no cron per batch. Each run of a marks batch sends one
 * summary per student of everything marked since that batch's last run.
 */
@Injectable()
export class SchedulesService implements OnApplicationBootstrap {
  private readonly log = new Logger('Schedules');
  private readonly running = new Set<number>();
  private ticking = false;

  constructor(
    private readonly db: Db, private readonly marks: MarksService, private readonly oneClick: OneClickService,
    private readonly alerts: AlertsService, private readonly campaigns: CampaignsService, private readonly upmark: UpmarkService,
  ) {}

  /** Runs left unfinished by a restart would block their schedule: close them. (One app instance, like the other reports.) */
  async onApplicationBootstrap() {
    await this.db.query(`update schedule_runs set finished_at=now(), ok=false, summary=jsonb_build_object('error','Interrupted — the app restarted while this ran')
                         where finished_at is null`).catch((e) => this.log.error((e as Error).message));
  }

  private async get(id: number): Promise<ScheduleRow> {
    const s = await this.db.one<ScheduleRow>(`select * from notification_schedules where id=$1`, [id]);
    if (!s) throw new NotFoundException('This batch no longer exists');
    return s;
  }

  // ---------- list / save ----------
  async list() {
    const rows = await this.db.query<ScheduleRow & { last_run: any }>(
      `select s.*, (select row_to_json(r) from (select id, slot, started_at, finished_at, ok, manual, campaign_id, summary
                                                 from schedule_runs where schedule_id = s.id order by id desc limit 1) r) as last_run
       from notification_schedules s where s.kind = 'marks' order by lower(s.name)`);
    const labels = new Map((await this.db.query<{ id: number; label: string; source: string }>(
      `select g.id, coalesce(p.name || ' › ', '') || g.name as label, g.source from contact_groups g left join contact_groups p on p.id = g.parent_id
       where g.id = any($1)`, [[...new Set(rows.flatMap((r) => r.group_ids))]])).map((g) => [g.id, g.label]));
    const holidays = await this.campaigns.holidays();
    const runs = await this.db.query(
      `select r.id, r.schedule_id, s.name, r.slot, r.started_at, r.finished_at, r.ok, r.manual, r.since, r.until, r.campaign_id, r.summary
       from schedule_runs r join notification_schedules s on s.id = r.schedule_id where s.kind = 'marks' order by r.id desc limit 20`);
    return {
      defaultTemplate: BATCH_TEMPLATE,
      schedules: rows.map((s) => ({
        id: s.id, kind: s.kind, name: s.name, groupIds: s.group_ids,
        classes: s.group_ids.map((id) => labels.get(id) ?? `#${id} (removed)`),
        recurrence: s.recurrence, time: s.send_time, prepareTime: s.prepare_time, skipHolidays: s.skip_holidays, enabled: s.enabled, template: current(s.template),
        description: describeBatch(s), running: this.running.has(s.id),
        // When parents get it (for a batch that prepares early, the send time on the slot's day)
        nextRuns: s.enabled && s.next_run_at ? [s.next_run_at, ...nextSlots(timing(s), s.next_run_at, holidays, 1)].map((d) => sendAtFor(s.prepare_time, s.send_time, d, new Date(0)) ?? d) : [],
        lastRun: s.last_run, createdAt: s.created_at,
      })),
      runs,
    };
  }

  /** For the Special notifications cards: whether any batch is on, and the next run of any of them. */
  async status() {
    const on = await this.db.query<{ next_run_at: Date | null }>(`select next_run_at from notification_schedules where kind='marks' and enabled order by next_run_at nulls last`);
    const next = on.map((s) => s.next_run_at).filter(Boolean) as Date[];
    return { settings: { enabled: on.length > 0 }, batches: on.length, running: this.running.size > 0, nextRuns: next.slice(0, 1).map((d) => d.toISOString()) };
  }

  /** Validates a create / edit. `cur` = the batch being edited. */
  private async clean(b: ScheduleInput, cur: ScheduleRow | null) {
    const name = String(b.name ?? cur?.name ?? '').trim().replace(/\s+/g, ' ');
    if (!name) throw new BadRequestException('Give the batch a name, e.g. "Primary wing"');
    if (name.length > 60) throw new BadRequestException('Keep the batch name under 60 characters');
    const groupIds = [...new Set((b.groupIds ?? cur?.group_ids ?? []).map(Number).filter(Number.isInteger))];
    if (!groupIds.length) throw new BadRequestException('Pick at least one class or section for this batch');
    const found = await this.db.query<{ id: number }>(`select id from contact_groups where id = any($1) and source = 'frappe'`, [groupIds]);
    if (found.length !== groupIds.length) throw new BadRequestException('Some of the chosen classes no longer exist — run a Frappe sync and pick them again');
    let recurrence: Recurrence;
    try { recurrence = cleanRecurrence(b.recurrence ?? cur?.recurrence, localDay(new Date())); } catch (e) { throw new BadRequestException((e as Error).message); }
    const time = b.time ?? cur?.send_time ?? '';
    if (!isHm(time)) throw new BadRequestException('Choose a send time, e.g. 17:00');
    const prepareTime = b.prepareTime === undefined ? cur?.prepare_time ?? null : b.prepareTime || null;
    if (prepareTime !== null && !isHm(prepareTime)) throw new BadRequestException('Choose when to prepare the data, e.g. 01:00');
    if (prepareTime !== null && prepareTime >= time) throw new BadRequestException('Prepare the data before the send time on the same day, e.g. prepare 01:00, send 05:00');
    const kind = cur?.kind ?? 'marks';
    const template = String(b.template ?? cur?.template ?? '').trim() || KINDS[kind].defaultTemplate;
    try { checkTemplate(template); } catch (e) { throw new BadRequestException(`Message: ${(e as Error).message}`); }
    return {
      kind, name, groupIds, recurrence, time, prepareTime, template,
      skipHolidays: b.skipHolidays === undefined ? cur?.skip_holidays ?? true : !!b.skipHolidays,
      enabled: b.enabled === undefined ? cur?.enabled ?? true : !!b.enabled,
    };
  }

  /**
   * A class may be in only one switched-on batch of the same kind, or its parents would get two summaries.
   * Batches are compared on sections: a whole class overlaps with any of its sections.
   */
  async overlap(kind: string, groupIds: number[], exceptId: number | null) {
    return this.db.one<{ batch: string; class: string }>(
      `with mine as (select g.id from contact_groups g where g.id = any($1) or g.parent_id = any($1)),
            theirs as (select s.name, g.id from notification_schedules s
                       join contact_groups g on g.id = any(s.group_ids) or g.parent_id = any(s.group_ids)
                       where s.enabled and s.kind = $2 and s.id <> $3)
       select t.name as batch, coalesce(p.name || ' › ', '') || g.name as class
       from theirs t join mine m on m.id = t.id join contact_groups g on g.id = t.id left join contact_groups p on p.id = g.parent_id
       order by g.parent_id nulls first, g.name, t.name limit 1`, [groupIds, kind, exceptId ?? 0]);
  }

  async save(id: number | null, b: ScheduleInput) {
    const cur = id ? await this.get(id) : null;
    if (id && this.running.has(id)) throw new BadRequestException('This batch is sending right now — edit it when the run has finished');
    const v = await this.clean(b, cur);
    if (v.enabled) {
      const clash = await this.overlap(v.kind, v.groupIds, id);
      if (clash) throw new BadRequestException(`${clash.class} is already in the batch "${clash.batch}". A class can be in only one batch that is on — remove it there first, or switch that batch off.`);
    }
    const holidays = await this.campaigns.holidays();
    const row = { recurrence: v.recurrence, send_time: v.time, prepare_time: v.prepareTime, skip_holidays: v.skipHolidays };
    const t = timing(row);
    const next = v.enabled ? nextSlot(t, new Date(), holidays) : null;
    const switchedOn = v.enabled && !cur?.enabled;
    let saved: { id: number };
    try {
      saved = (await this.db.one<{ id: number }>(cur
        ? `update notification_schedules set name=$2, group_ids=$3, recurrence=$4, send_time=$5, skip_holidays=$6, enabled=$7, template=$8,
             next_run_at=$9, enabled_at = case when $10 then now() else enabled_at end, prepare_time=$11, options = options - 'retryAfter', updated_at=now()
           where id=$1 returning id`
        : `insert into notification_schedules(kind, name, group_ids, recurrence, send_time, skip_holidays, enabled, template, next_run_at, enabled_at, prepare_time)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9, case when $10 then now() end, $11) returning id`,
        [cur ? cur.id : v.kind, v.name, v.groupIds, JSON.stringify(v.recurrence), v.time, v.skipHolidays, v.enabled, v.template, next, switchedOn, v.prepareTime]))!;
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new BadRequestException(`There is already a batch called "${v.name}"`);
      throw e;
    }
    const what = `${v.name}: ${describeBatch(row)}`;
    await this.db.event('settings', cur ? `Batch schedule updated — ${what}${v.enabled ? '' : ' (off)'}` : `Batch schedule added — ${what}${v.enabled ? '' : ' (off)'}`);
    return { id: saved.id, ...(await this.list()) };
  }

  async remove(id: number) {
    const s = await this.get(id);
    if (this.running.has(id)) throw new BadRequestException('This batch is sending right now — delete it when the run has finished');
    await this.db.query(`delete from notification_schedules where id=$1`, [id]);
    await this.db.event('settings', `Batch schedule deleted — ${s.name}`);
    return this.list();
  }

  // ---------- planner ----------
  /**
   * A proposal: every class from UpMark (pre-primary left out) on one weekday, Monday to Saturday, about 150–200
   * students a day, near the day after its tests are usually approved. Classes already in a batch stay where they
   * are (their students count towards their day). Nothing is saved — applyPlan() saves the batches.
   */
  async plan(b: { exclude?: string[] }) {
    if (!(await this.upmark.ready())) throw new BadRequestException('Connect UpMark first (Settings → UpMark)');
    const exclude = Array.isArray(b.exclude) ? b.exclude.map(String).map((x) => x.trim()).filter(Boolean) : DEFAULT_EXCLUDE;
    const roster = (await this.upmark.students()).filter((p) => p.active !== false);
    const since = new Date(Date.now() - PLAN_WEEKS * 7 * 86_400_000).toISOString();
    const exams = await this.upmark.exams({ approved_since: since });

    // The app's class group for each UpMark class (from its students' admission numbers)
    const app = await this.db.query<{ adm: string; gid: number; label: string }>(
      `select upper(trim(s.admission_no)) adm, coalesce(p.id, g.id) gid, coalesce(p.name, g.name) label
       from students s join contact_groups g on g.id = s.group_id left join contact_groups p on p.id = g.parent_id
       where s.active and upper(trim(s.admission_no)) = any($1)`, [roster.map((p) => normAdm(p.admission_no))]);
    const groupOf = new Map(app.map((x) => [x.adm, x]));

    const classes = new Map<string, { students: number; inApp: number; sections: Set<string>; groups: Map<number, { n: number; label: string }>; approvals: number[] }>();
    for (const p of roster) {
      const c = classes.get(p.class) ?? { students: 0, inApp: 0, sections: new Set(), groups: new Map(), approvals: [0, 0, 0, 0, 0, 0, 0] };
      c.students++; c.sections.add(p.section);
      const g = groupOf.get(normAdm(p.admission_no));
      if (g) { c.inApp++; const x = c.groups.get(g.gid) ?? { n: 0, label: g.label }; x.n++; c.groups.set(g.gid, x); }
      classes.set(p.class, c);
    }
    for (const e of exams) {
      const c = classes.get(e.class);
      if (c) c.approvals[new Date(`${localDay(new Date(e.approved_at))}T12:00:00Z`).getUTCDay()]++;
    }

    // Classes already in a batch (on or off): left where they are; a weekly batch's students count towards its days
    const batches = await this.db.query<{ name: string; recurrence: Recurrence; gids: number[] }>(
      `select s.name, s.recurrence, array_agg(distinct coalesce(g.parent_id, g.id)) gids from notification_schedules s
       join contact_groups g on g.id = any(s.group_ids) or g.parent_id = any(s.group_ids) where s.kind='marks' group by s.id`);
    const inBatch = new Map<number, string>();
    for (const x of batches) for (const gid of x.gids) inBatch.set(gid, x.name);

    const skipped: { name: string; students: number; reason: string }[] = [];
    const todo: (PlanClass & { groupId: number; groupLabel: string; inApp: number; sections: string[] })[] = [];
    const fixed: Record<number, number> = {};
    const existing: Record<number, { batch: string; class: string; students: number }[]> = {};
    for (const [name, c] of [...classes].sort((a, b) => classOrder(a[0], b[0]))) {
      if (isExcluded(name, exclude)) { skipped.push({ name, students: c.students, reason: 'Left out (pre-primary or in the "Leave out" list)' }); continue; }
      const top = [...c.groups].sort((a, b) => b[1].n - a[1].n)[0];
      if (!top) { skipped.push({ name, students: c.students, reason: 'None of its students are in this app (admission numbers do not match)' }); continue; }
      const batch = inBatch.get(top[0]);
      if (batch) {
        const sch = batches.find((x) => x.name === batch)!;
        if (sch.recurrence.mode === 'weekly') {
          for (const d of sch.recurrence.days) {
            if (!PLAN_DAYS.includes(d)) continue;
            fixed[d] = (fixed[d] ?? 0) + c.students;
            (existing[d] ??= []).push({ batch, class: name, students: c.students });
          }
        }
        skipped.push({ name, students: c.students, reason: `Already in the batch "${batch}"` });
        continue;
      }
      todo.push({ name, students: c.students, approvals: c.approvals, groupId: top[0], groupLabel: top[1].label, inApp: c.inApp, sections: [...c.sections].sort() });
    }

    const days = planBatches(todo, fixed);
    const byName = new Map(todo.map((c) => [c.name, c]));
    return {
      target: PLAN_TARGET, weeks: PLAN_WEEKS, exclude,
      days: days.map((d) => ({
        day: d.day, students: d.students,
        existing: existing[d.day] ?? [],
        classes: d.classes.map((n) => {
          const c = byName.get(n)!;
          return { name: n, groupId: c.groupId, groupLabel: c.groupLabel, students: c.students, inApp: c.inApp, sections: c.sections,
            tests: c.approvals.reduce((a, x) => a + x, 0), preferred: preferredDay(c.approvals) };
        }),
      })),
      skipped,
      warnings: planWarnings(days),
    };
  }

  /** Saves a plan as ordinary batch schedules (switched off, to check first): one weekly batch per day. */
  async applyPlan(b: { days?: { day: number; groupIds: number[]; names?: string[] }[]; prepareTime?: string; time?: string }) {
    const DAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const days = (b.days ?? []).filter((d) => PLAN_DAYS.includes(Number(d.day)) && Array.isArray(d.groupIds) && d.groupIds.length);
    if (!days.length) throw new BadRequestException('The plan has no classes to save');
    const taken = new Set((await this.db.query<{ name: string }>(`select lower(name) name from notification_schedules where kind='marks'`)).map((x) => x.name));
    const created: string[] = [];
    for (const d of days) {
      let name = `${DAY[d.day]} — ${(d.names ?? []).join(', ')}`.replace(/ — $/, ' batch');
      if (name.length > 60) name = `${DAY[d.day]} batch`;
      for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${DAY[d.day]} batch (${i})`;
      taken.add(name.toLowerCase());
      await this.save(null, {
        name, groupIds: d.groupIds, recurrence: { mode: 'weekly', days: [Number(d.day)] },
        time: b.time ?? '05:00', prepareTime: b.prepareTime ?? '01:00', skipHolidays: true, enabled: false,
      });
      created.push(name);
    }
    await this.db.event('settings', `Batch planner: ${created.length} batches added (off) — ${created.join('; ')}`);
    return { created, ...(await this.list()) };
  }

  // ---------- running ----------
  /** Every minute: runs each switched-on schedule whose slot has come (within 3 hours), then stores its next slot. */
  @Interval(60_000)
  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const due = await this.db.query<ScheduleRow>(
        `select * from notification_schedules where enabled and (next_run_at is null or next_run_at <= now()) order by next_run_at nulls first, id`);
      if (!due.length) return;
      const holidays = await this.campaigns.holidays();
      for (const s of due) await this.handle(s, holidays).catch((e) => this.log.error(`${s.name}: ${(e as Error).message}`));
    } finally {
      this.ticking = false;
    }
  }

  private async handle(s: ScheduleRow, holidays: Set<string>) {
    const now = new Date();
    const t = timing(s);
    if (!s.next_run_at) {   // e.g. the recurrence had no slot left before; try again
      await this.db.query(`update notification_schedules set next_run_at=$2 where id=$1 and enabled and next_run_at is null`, [s.id, nextSlot(t, now, holidays)]);
      return;
    }
    const slot = s.next_run_at;
    // A failed early preparation waits for its retry time (see run())
    const retry = typeof s.options?.retryAfter === 'string' ? Date.parse(s.options.retryAfter) : NaN;
    if (retry > now.getTime()) return;
    const action = dueAction(t, slot, now, holidays);
    if (action === 'wait' || (action === 'run' && this.running.has(s.id))) return;   // a "Run now" is still going: try again next minute
    // Claim the slot by moving next_run_at on (compare-and-set: a second tick or app instance finds it already moved)
    const claimed = await this.db.one(`update notification_schedules set next_run_at=$2, options = options - 'retryAfter' where id=$1 and enabled and next_run_at=$3 returning id`,
      [s.id, nextSlot(t, now, holidays), slot]);
    if (!claimed) return;
    if (action === 'missed') {
      await this.db.event('campaign', `Batch "${s.name}": the run at ${frappeNow(slot).slice(0, 16)} was missed (the app was not running) — its marks go in the next summary`, 'warn');
      return;
    }
    if (action === 'stale') return;   // the slot is no longer a run time (edited, or the day became a holiday)
    await this.run(s.id, slot).catch(() => undefined);   // failures are recorded and alerted inside run()
  }

  /** One run. `slot` = the scheduled time it is for; null = "Run now" from the dashboard. */
  async run(id: number, slot: Date | null = null) {
    const s = await this.get(id);
    const manual = !slot;
    if (!KINDS[s.kind]) throw new BadRequestException(`Unknown notification kind "${s.kind}"`);
    if (this.running.has(id)) throw new BadRequestException(`"${s.name}" is already sending`);
    this.running.add(id);
    try {
      // The unique indexes make this a no-op when the slot already ran or another run of this batch is unfinished
      const run = await this.db.one<{ id: number }>(
        `insert into schedule_runs(schedule_id, slot, run_day, manual) values ($1,$2,$3,$4) on conflict do nothing returning id`,
        [id, slot, localDay(new Date()), manual]);
      if (!run) {
        if (manual) throw new BadRequestException(`"${s.name}" is already sending`);
        return null;
      }
      try {
        const summary = await this.runMarks(s, slot);
        await this.db.query(`update schedule_runs set finished_at=now(), ok=true, since=$2, until=$3, campaign_id=$4, summary=$5 where id=$1`,
          [run.id, summary.since, summary.until, summary.campaignId, summary]);
        if (summary.students) {
          const tests = summary.tests as string[];
          await this.alerts.send(`schedule-${run.id}`, `Marks summary — ${s.name}`,
            `Sent for ${summary.students} students (${summary.messages} messages), ${tests.length} test${tests.length === 1 ? '' : 's'} — ${summary.period}.`, undefined, true);
        }
        return summary;
      } catch (e) {
        const msg = (e as Error).message;
        // An early preparation (e.g. 01:00) that failed — UpMark down, say — is tried again every 15 minutes until its window
        // closes: the run row lets go of the slot, and the batch's next slot goes back to this one with a retry time
        const again = retryAt(s.prepare_time, s.send_time, slot, new Date());
        if (again) {
          await this.db.query(`update schedule_runs set finished_at=now(), ok=false, slot=null, summary=$2 where id=$1`, [run.id, { error: msg, retryAt: again }]);
          await this.db.query(`update notification_schedules set next_run_at=$2, options = options || jsonb_build_object('retryAfter', $3::text) where id=$1 and enabled`,
            [id, slot, again.toISOString()]);
          await this.db.event('campaign', `Batch "${s.name}": could not prepare the marks summary (${msg}) — trying again at ${frappeNow(again).slice(11, 16)}`, 'warn');
          throw e;
        }
        await this.db.query(`update schedule_runs set finished_at=now(), ok=false, summary=$2 where id=$1`, [run.id, { error: msg }]);
        await this.db.event('campaign', `Batch "${s.name}" marks summary failed: ${msg}`, 'error');
        await this.alerts.send(`schedule-failed-${id}`, `Marks summary for "${s.name}" did not send`,
          `${msg}\nNothing was sent. The next run covers these marks too, or use "Run now" in Special notifications → Marks once it is fixed.`);
        throw e;
      }
    } finally {
      this.running.delete(id);
    }
  }

  /**
   * Marks: every test the admin approved in UpMark since the batch's last successful run (scheduled or "Run now"),
   * for the batch's classes only — one statement per student, with UpMark's class-wide ranks.
   */
  private async runMarks(s: ScheduleRow, slot: Date | null): Promise<RunSummary> {
    const holidays = await this.campaigns.holidays();
    const t = timing(s);
    const now = frappeNow();
    const prev = previousSlot(t, slot ? new Date(slot.getTime() - 1) : new Date(), holidays);
    const last = await this.db.one<{ until: string }>(`select until from schedule_runs where schedule_id=$1 and ok and until is not null order by id desc limit 1`, [s.id]);
    const { since, until } = batchWindow(now, last?.until ?? null, prev ? frappeNow(prev) : null, periodDays(s.recurrence), s.enabled_at ? frappeNow(s.enabled_at) : null);
    // Tests the admin approved in UpMark since the last run, for this batch's classes only
    const { exams, data, period } = await this.marks.forWindow(appTimeToDate(since), appTimeToDate(until), weekLabel(since, until), s.group_ids);
    for (const v of data.values()) v.vars.batch = s.name;
    const base: RunSummary = {
      since, until, period, manual: !slot, students: data.size, campaignId: null, messages: 0, sendAt: sendAtFor(s.prepare_time, s.send_time, slot, new Date()),
      tests: [...new Set(exams.map((e) => `${examName(e)} (${sectionName(e)})`))].sort(),
    };
    if (!data.size) return base;
    const def = KINDS[s.kind];
    const numberIds = await this.oneClick.senders(def.use);
    // Prepared early (e.g. 01:00): the messages wait until the send time (05:00), which the admin chose over quiet hours
    const sendAt = sendAtFor(s.prepare_time, s.send_time, slot, new Date());
    const r = await this.oneClick.createCampaign({
      kind: 'marks', ref: `batch-${s.id}`, label: `${def.title} · ${s.name}`, template: current(s.template), numberIds, use: def.use, data, auto: !!slot,
      ...(sendAt ? { sendAt, quietHours: false } : {}),
    });
    await this.db.event('campaign', `Batch "${s.name}" marks summary: ${data.size} students (${r.total} messages) — ${period}`);
    return { ...base, campaignId: r.campaignId, messages: r.total };
  }
}

@Controller('oneclick/schedules')
export class SchedulesController {
  constructor(private readonly svc: SchedulesService) {}
  @Get() list() { return this.svc.list(); }
  @Get('status') status() { return this.svc.status(); }
  @Post('plan') plan(@Body() b: { exclude?: string[] }) { return this.svc.plan(b ?? {}); }
  @Post('plan/apply') applyPlan(@Body() b: any) { return this.svc.applyPlan(b ?? {}); }
  @Post() create(@Body() b: ScheduleInput) { return this.svc.save(null, b); }
  @Put(':id') update(@Param('id', ParseIntPipe) id: number, @Body() b: ScheduleInput) { return this.svc.save(id, b); }
  @Delete(':id') remove(@Param('id', ParseIntPipe) id: number) { return this.svc.remove(id); }
  /**
   * Run now. A big batch reads UpMark for every child and can take minutes: after 20 seconds the answer is
   * { started: true } and the run carries on (the batch shows "Sending…"; failures still raise an alert).
   */
  @Post(':id/run') async run(@Param('id', ParseIntPipe) id: number) {
    const job = this.svc.run(id, null);
    const r = await Promise.race([job.then((x) => ({ done: true as const, x })), new Promise<{ done: false }>((ok) => setTimeout(() => ok({ done: false }), 20_000))]);
    if (r.done) return r.x;
    job.catch(() => undefined);
    return { started: true };
  }
}
