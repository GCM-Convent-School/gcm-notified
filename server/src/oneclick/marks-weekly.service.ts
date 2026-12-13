import { BadRequestException, Body, Controller, Get, Injectable, Logger, Post, Put } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Db } from '../db/db.service';
import { SettingsService, MarksWeeklySettings } from '../settings/settings.service';
import { AlertsService } from '../alerts/alerts.service';
import { CampaignsService } from '../campaigns/campaigns.service';
import { addDays, atLocal, localDay, weekday } from '../campaigns/schedule';
import { localMinutes, hhmmToMinutes } from '../common/time';
import { testName } from './marks';
import { fmtDate } from './build';
import { MarksService } from './marks.service';
import { OneClickService } from './oneclick.service';
import { frappeNow } from './marks-report.service';

const CATCH_UP_MIN = 3 * 60;   // app was down at run time: still run within 3 hours

/**
 * The week a run covers: from the end of the last weekly run, but never more than 7 days back
 * (give or take a day; a missed week is not sent late as one huge statement). Frappe times, app timezone.
 */
export function weekWindow(now: string, lastUntil: string | null): { since: string; until: string } {
  const weekAgo = `${addDays(now.slice(0, 10), -7)}${now.slice(10)}`;
  const limit = `${addDays(now.slice(0, 10), -8)}${now.slice(10)}`;   // last week's run, even if it started a little later in the day
  return { since: lastUntil && lastUntil > limit && lastUntil < now ? lastUntil : weekAgo, until: now };
}

/** "7 Dec 2026 – 13 Dec 2026" — the days the summary covers. */
export function weekLabel(since: string, until: string): string {
  const a = addDays(since.slice(0, 10), since.slice(11, 19) >= '12:00:00' ? 1 : 0);   // a run at 17:00 last Saturday covers from Sunday
  const b = until.slice(0, 10);
  return a >= b ? fmtDate(b) : `${fmtDate(a)} – ${fmtDate(b)}`;
}

/**
 * Weekly Marks Report: once a week, one statement per student with every test marked that week, the
 * week's total and the class rank on that total, to both parents. Separate from the Daily report —
 * the daily one keeps sending each test as it is marked; this is the summary.
 */
@Injectable()
export class MarksWeeklyService {
  private readonly log = new Logger('MarksWeekly');
  private running = false;

  constructor(
    private readonly db: Db, private readonly settings: SettingsService, private readonly marks: MarksService,
    private readonly oneClick: OneClickService, private readonly alerts: AlertsService, private readonly campaigns: CampaignsService,
  ) {}

  private async runsOn(s: MarksWeeklySettings, day: string, holidays?: Set<string>) {
    if (weekday(day) !== s.day) return false;
    return !(s.skipHolidays && (holidays ?? await this.campaigns.holidays()).has(day));
  }

  async nextRuns(count = 2) {
    const s = (await this.settings.get()).marksWeekly;
    if (!s.enabled) return [];
    const holidays = await this.campaigns.holidays();
    const today = localDay(new Date());
    const doneToday = await this.db.one(`select 1 from marks_weekly_runs where run_day=$1 and not manual`, [today]);
    const out: string[] = [];
    for (let i = 0, day = today; i < 60 && out.length < count; i++, day = addDays(day, 1)) {
      if (!(await this.runsOn(s, day, holidays))) continue;
      if (day === today && (doneToday || localMinutes() > hhmmToMinutes(s.time) + CATCH_UP_MIN)) continue;
      out.push(atLocal(day, hhmmToMinutes(s.time)).toISOString());
    }
    return out;
  }

  @Interval(60_000)
  async tick() {
    const s = (await this.settings.get()).marksWeekly;
    if (!s.enabled || this.running) return;
    const day = localDay(new Date());
    const late = localMinutes() - hhmmToMinutes(s.time);
    if (late < 0 || late > CATCH_UP_MIN || !(await this.runsOn(s, day))) return;
    if (await this.db.one(`select 1 from marks_weekly_runs where run_day=$1 and not manual`, [day])) return;
    await this.run(false).catch((e) => this.log.error((e as Error).message));
  }

  /** `manual` = "Send now" from the dashboard: same week window, does not replace the scheduled run. */
  async run(manual: boolean) {
    if (this.running) throw new BadRequestException('The weekly report is already running');
    this.running = true;
    const run = (await this.db.one<{ id: number }>(`insert into marks_weekly_runs(run_day, manual) values ($1,$2) returning id`, [localDay(new Date()), manual]))!;
    try {
      const summary = await this.doRun(manual);
      await this.db.query(`update marks_weekly_runs set finished_at=now(), ok=true, since=$2, until=$3, campaign_id=$4, summary=$5 where id=$1`,
        [run.id, summary.since, summary.until, summary.campaignId, summary]);
      if (summary.students) {
        await this.alerts.send(`marks-weekly-${run.id}`, 'Weekly Marks Report',
          `Sent for ${summary.students} students (${summary.messages} messages), ${summary.tests.length} test${summary.tests.length === 1 ? '' : 's'} — ${summary.period}.` +
          (summary.notInApp ? `\n\n${summary.notInApp} students with marks are not in the app yet (run a Frappe sync).` : ''), undefined, true);
      }
      return summary;
    } catch (e) {
      const msg = (e as Error).message;
      await this.db.query(`update marks_weekly_runs set finished_at=now(), ok=false, summary=$2 where id=$1`, [run.id, { error: msg }]);
      await this.db.event('campaign', `Weekly Marks Report failed: ${msg}`, 'error');
      await this.alerts.send('marks-weekly-failed', 'Weekly Marks Report did not send', `${msg}\nNothing was sent. Use "Send now" in Special notifications → Marks once it is fixed.`);
      throw e;
    } finally {
      this.running = false;
    }
  }

  private async doRun(manual: boolean) {
    const s = (await this.settings.get()).marksWeekly;
    await this.marks.checkTimezone();
    // A manual send covers the same week as the next scheduled one would; only scheduled runs move the window on
    const last = await this.db.one<{ until: string }>(`select until from marks_weekly_runs where ok and not manual and until is not null order by id desc limit 1`);
    const { since, until } = weekWindow(frappeNow(), last?.until ?? null);
    const items = await this.marks.withDates(await this.marks.results([['creation', '>', since], ['creation', '<=', until]]));
    const plans = [...new Set(items.map((r) => r.assessment_plan))];
    // Rank on the week's total among everyone in the section who sat the same tests
    const cohort = plans.length ? await this.marks.withDates(await this.marks.resultsOfPlans(plans)) : [];
    const period = weekLabel(since, until);
    const { data, notInApp } = await this.marks.statements(items, cohort, period);
    const base = {
      since, until, period, manual, students: data.size, results: items.length, notInApp, campaignId: null as number | null, messages: 0,
      tests: [...new Set(items.map((r) => `${testName(r)} (${r.student_group ?? ''})`))].sort(),
    };
    if (!data.size) return base;
    const numberIds = await this.oneClick.senders('marks_weekly');
    const r = await this.oneClick.createCampaign({ kind: 'marks', ref: 'weekly', label: 'Weekly marks report', template: s.template, numberIds, use: 'marks_weekly', data, auto: !manual });
    await this.db.event('campaign', `Weekly Marks Report: ${data.size} students, ${base.tests.length} tests (${r.total} messages)`);
    return { ...base, campaignId: r.campaignId, messages: r.total };
  }

  async status() {
    const s = (await this.settings.get()).marksWeekly;
    const runs = await this.db.query(`select id, run_day, started_at, finished_at, ok, manual, campaign_id, summary from marks_weekly_runs order by id desc limit 10`);
    return { settings: s, running: this.running, nextRuns: await this.nextRuns(), runs };
  }

  async save(patch: Partial<MarksWeeklySettings>) {
    const cur = await this.settings.get();
    const next = { ...cur.marksWeekly, ...patch };
    await this.settings.update({ marksWeekly: next });
    const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const saved = (await this.settings.get()).marksWeekly;
    await this.db.event('settings', `Weekly Marks Report ${saved.enabled ? `on (${days[saved.day]} ${saved.time})` : 'off'}`);
    return this.status();
  }
}

@Controller('oneclick/marks-weekly')
export class MarksWeeklyController {
  constructor(private readonly svc: MarksWeeklyService) {}
  @Get() status() { return this.svc.status(); }
  @Put() save(@Body() b: Partial<MarksWeeklySettings>) { return this.svc.save(b); }
  @Post('run') run() { return this.svc.run(true); }
}
