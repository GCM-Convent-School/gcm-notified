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
import { batchWindow, cleanRecurrence, describe, dueAction, isHm, nextSlot, nextSlots, periodDays, previousSlot, Recurrence, Timing } from './recurrence';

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
  id: number; kind: string; name: string; group_ids: number[]; recurrence: Recurrence; send_time: string; skip_holidays: boolean;
  enabled: boolean; template: string; options: Record<string, unknown>; next_run_at: Date | null; enabled_at: Date | null;
  created_at: Date; updated_at: Date;
}
interface ScheduleInput { name?: string; groupIds?: number[]; recurrence?: unknown; time?: string; skipHolidays?: boolean; enabled?: boolean; template?: string }
interface RunSummary { since: string; until: string; period?: string; students: number; messages: number; campaignId: number | null; [k: string]: unknown }

/** One kind of special notification a schedule can send. Only marks is wired up; fees etc. would add an entry here. */
interface KindDef { title: string; use: Use; defaultTemplate: string }
const KINDS: Record<string, KindDef> = {
  marks: { title: 'Marks summary', use: 'marks_batch', defaultTemplate: BATCH_TEMPLATE },
};

const timing = (s: ScheduleRow): Timing => ({ recurrence: s.recurrence, time: s.send_time, skipHolidays: s.skip_holidays });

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
    private readonly alerts: AlertsService, private readonly campaigns: CampaignsService,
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
        recurrence: s.recurrence, time: s.send_time, skipHolidays: s.skip_holidays, enabled: s.enabled, template: current(s.template),
        description: describe(timing(s)), running: this.running.has(s.id),
        nextRuns: s.enabled && s.next_run_at ? [s.next_run_at, ...nextSlots(timing(s), s.next_run_at, holidays, 1)] : [],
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
    const kind = cur?.kind ?? 'marks';
    const template = String(b.template ?? cur?.template ?? '').trim() || KINDS[kind].defaultTemplate;
    try { checkTemplate(template); } catch (e) { throw new BadRequestException(`Message: ${(e as Error).message}`); }
    return {
      kind, name, groupIds, recurrence, time, template,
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
    const t: Timing = { recurrence: v.recurrence, time: v.time, skipHolidays: v.skipHolidays };
    const next = v.enabled ? nextSlot(t, new Date(), holidays) : null;
    const switchedOn = v.enabled && !cur?.enabled;
    let row: { id: number };
    try {
      row = (await this.db.one<{ id: number }>(cur
        ? `update notification_schedules set name=$2, group_ids=$3, recurrence=$4, send_time=$5, skip_holidays=$6, enabled=$7, template=$8,
             next_run_at=$9, enabled_at = case when $10 then now() else enabled_at end, updated_at=now() where id=$1 returning id`
        : `insert into notification_schedules(kind, name, group_ids, recurrence, send_time, skip_holidays, enabled, template, next_run_at, enabled_at)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9, case when $10 then now() end) returning id`,
        [cur ? cur.id : v.kind, v.name, v.groupIds, JSON.stringify(v.recurrence), v.time, v.skipHolidays, v.enabled, v.template, next, switchedOn]))!;
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new BadRequestException(`There is already a batch called "${v.name}"`);
      throw e;
    }
    const what = `${v.name}: ${describe(t)}`;
    await this.db.event('settings', cur ? `Batch schedule updated — ${what}${v.enabled ? '' : ' (off)'}` : `Batch schedule added — ${what}${v.enabled ? '' : ' (off)'}`);
    return { id: row.id, ...(await this.list()) };
  }

  async remove(id: number) {
    const s = await this.get(id);
    if (this.running.has(id)) throw new BadRequestException('This batch is sending right now — delete it when the run has finished');
    await this.db.query(`delete from notification_schedules where id=$1`, [id]);
    await this.db.event('settings', `Batch schedule deleted — ${s.name}`);
    return this.list();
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
    const action = dueAction(t, slot, now, holidays);
    if (action === 'wait' || (action === 'run' && this.running.has(s.id))) return;   // a "Run now" is still going: try again next minute
    // Claim the slot by moving next_run_at on (compare-and-set: a second tick or app instance finds it already moved)
    const claimed = await this.db.one(`update notification_schedules set next_run_at=$2 where id=$1 and enabled and next_run_at=$3 returning id`,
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
      since, until, period, manual: !slot, students: data.size, campaignId: null, messages: 0,
      tests: [...new Set(exams.map((e) => `${examName(e)} (${sectionName(e)})`))].sort(),
    };
    if (!data.size) return base;
    const def = KINDS[s.kind];
    const numberIds = await this.oneClick.senders(def.use);
    const r = await this.oneClick.createCampaign({
      kind: 'marks', ref: `batch-${s.id}`, label: `${def.title} · ${s.name}`, template: current(s.template), numberIds, use: def.use, data, auto: !!slot,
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
