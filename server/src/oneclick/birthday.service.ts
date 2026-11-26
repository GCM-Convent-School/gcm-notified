import { BadRequestException, Body, Controller, Get, Injectable, Logger, Post, Put, Query } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Db } from '../db/db.service';
import { BirthdaySettings, SettingsService } from '../settings/settings.service';
import { AlertsService } from '../alerts/alerts.service';
import { addDays, atLocal, localDay } from '../campaigns/schedule';
import { hhmmToMinutes, localMinutes } from '../common/time';
import { checkTemplate, renderMessage, StudentRow } from '../campaigns/render';
import { fmtDate, StudentVars } from './build';
import { ageOn, assignWishes, birthdayKeys, rotatingBody } from './birthday';
import { OneClickService } from './oneclick.service';

const LAST_CALL = 21 * 60;   // app was down at send time: still wish until 9 pm the same day, never the next day

type Kid = StudentRow & { dob: string; wished: boolean };

/**
 * Birthday wishes: every day at the set time (00:01 by default — quiet hours do not apply), each child whose birthday
 * it is gets one of up to five wishes, sent to both parents. Nobody is wished twice in a year.
 * Switch off from Special notifications → Birthdays.
 */
@Injectable()
export class BirthdayService {
  private readonly log = new Logger('Birthdays');
  private running = false;

  constructor(
    private readonly db: Db, private readonly settings: SettingsService, private readonly oneClick: OneClickService, private readonly alerts: AlertsService,
  ) {}

  /** Active students with a birthday on `day`, and whether they were already wished that year. */
  kidsOn(day: string) {
    return this.db.query<Kid>(
      `select s.*, to_char(s.dob, 'YYYY-MM-DD') as dob,
              exists (select 1 from birthday_sent b where b.student_id = s.id and b.year = $2) as wished
       from students s where s.active and s.dob is not null and to_char(s.dob, 'MM-DD') = any($1)
       order by s.program, s.section, s.student_name`, [birthdayKeys(day), Number(day.slice(0, 4))]);
  }

  @Interval(60_000)
  async tick() {
    const b = (await this.settings.get()).birthdays;
    if (!b.enabled || this.running) return;
    const now = localMinutes();
    if (now < hhmmToMinutes(b.time) || now > LAST_CALL) return;
    const day = localDay(new Date());
    if (await this.db.one(`select 1 from birthday_runs where run_day=$1 and not manual`, [day])) return;
    await this.run({ manual: false }).catch((e) => this.log.error((e as Error).message));
  }

  /** One run. Scheduled: today, everyone not yet wished. By hand: any day, optionally only some children, optionally again. */
  async run(o: { manual: boolean; day?: string; studentIds?: number[]; again?: boolean }) {
    if (this.running) throw new BadRequestException('Birthday wishes are already being sent');
    this.running = true;
    const day = o.day && /^\d{4}-\d{2}-\d{2}$/.test(o.day) ? o.day : localDay(new Date());
    const run = (await this.db.one<{ id: number }>(`insert into birthday_runs(run_day, manual) values ($1,$2) returning id`, [day, o.manual]))!;
    try {
      const summary = await this.doRun(day, o);
      await this.db.query(`update birthday_runs set finished_at=now(), ok=true, campaign_id=$2, summary=$3 where id=$1`, [run.id, summary.campaignId, summary]);
      if (summary.children) {
        await this.alerts.send(`birthdays-${run.id}`, 'Birthday wishes', [
          `🎂 ${summary.children} birthday${summary.children === 1 ? '' : 's'} ${day === localDay(new Date()) ? 'today' : `on ${fmtDate(day)}`} — ${summary.messages} wishes sent to parents.`,
          summary.names.length ? summary.names.join(', ') : '',
          summary.noNumber.length ? `No parent's number for: ${summary.noNumber.join(', ')}` : '',
        ].filter(Boolean).join('\n'), undefined, true);
      }
      return summary;
    } catch (e) {
      const msg = (e as Error).message;
      await this.db.query(`update birthday_runs set finished_at=now(), ok=false, summary=$2 where id=$1`, [run.id, { error: msg }]);
      await this.db.event('campaign', `Birthday wishes failed: ${msg}`, 'error');
      if (!o.manual) await this.alerts.send('birthdays-failed', 'Birthday wishes did not send', `${msg}\nNo wishes went out. Send them from Special notifications → Birthdays.`);
      throw e;
    } finally {
      this.running = false;
    }
  }

  private async doRun(day: string, o: { manual: boolean; studentIds?: number[]; again?: boolean }) {
    const { templates } = (await this.settings.get()).birthdays;
    const pick = o.studentIds?.length ? new Set(o.studentIds.map(Number)) : null;
    const all = (await this.kidsOn(day)).filter((k) => (!pick || pick.has(k.id)) && (o.again || !k.wished));
    const noNumber = all.filter((k) => !k.father_phone && !k.mother_phone);
    const kids = all.filter((k) => k.father_phone || k.mother_phone);
    const base = { day, children: kids.length, names: kids.map((k) => k.student_name), noNumber: noNumber.map((k) => k.student_name), messages: 0, campaignId: null as number | null };
    if (!kids.length) return base;

    const numbers = await this.db.query<{ id: number }>(`select id from wa_numbers where status='WORKING' and not paused and auto_use order by id`);
    if (!numbers.length) throw new BadRequestException('No connected WhatsApp number is available to send from');
    const wish = assignWishes(kids, templates.length);
    const data = new Map<number, StudentVars>(kids.map((k) => [k.id, {
      vars: { [`wish_${wish.get(k.id)! + 1}`]: '1', ...ageOn(k.dob, day), birthday: fmtDate(day) },
      summary: `Birthday wish ${wish.get(k.id)! + 1}`,
    }]));
    const r = await this.oneClick.createCampaign({
      kind: 'birthday', ref: `birthday-${day.slice(0, 4)}`, label: `Birthday wishes${kids.length === 1 ? ` — ${kids[0].student_name}` : ` (${kids.length})`}`,
      template: rotatingBody(templates), numberIds: numbers.map((n) => n.id), data, auto: !o.manual, quietHours: false,
    });
    for (const k of kids) {
      await this.db.query(
        `insert into birthday_sent(student_id, year, campaign_id, wish) values ($1,$2,$3,$4)
         on conflict (student_id, year) do update set campaign_id=excluded.campaign_id, wish=excluded.wish, sent_at=now()`,
        [k.id, Number(day.slice(0, 4)), r.campaignId, wish.get(k.id)! + 1]);
    }
    await this.db.event('campaign', `Birthday wishes: ${kids.length} children (${r.total} messages)`);
    return { ...base, campaignId: r.campaignId, messages: r.total };
  }

  /** When the next scheduled run happens. */
  private async nextRun(b: BirthdaySettings) {
    if (!b.enabled) return null;
    const today = localDay(new Date());
    const done = await this.db.one(`select 1 from birthday_runs where run_day=$1 and not manual`, [today]);
    const day = done || localMinutes() > LAST_CALL ? addDays(today, 1) : today;
    const at = atLocal(day, hhmmToMinutes(b.time));
    return { day, at: (at.getTime() < Date.now() ? new Date() : at).toISOString(), children: (await this.kidsOn(day)).filter((k) => !k.wished).length };
  }

  async status(day?: string) {
    const b = (await this.settings.get()).birthdays;
    const today = localDay(new Date());
    const d = day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : today;
    const kids = await this.kidsOn(d);
    const week = [];
    for (let i = 1; i <= 7; i++) {
      const x = addDays(today, i);
      const k = await this.kidsOn(x);
      if (k.length) week.push({ day: x, names: k.map((s) => `${s.student_name} (${s.program ?? ''}${s.section ? ` ${s.section}` : ''})`) });
    }
    const runs = await this.db.query(`select id, run_day, started_at, finished_at, ok, manual, campaign_id, summary from birthday_runs order by id desc limit 10`);
    const withDob = await this.db.one<{ n: number; all: number }>(`select count(*) filter (where dob is not null)::int as n, count(*)::int as "all" from students where active`);
    return {
      settings: b, running: this.running, nextRun: await this.nextRun(b), runs, coverage: withDob,
      day: d,
      kids: kids.map((k) => ({
        id: k.id, name: k.student_name, class: k.program, section: k.section, dob: k.dob, ...ageOn(k.dob, d), wished: k.wished,
        parents: [k.father_phone && 'Father', k.mother_phone && k.mother_phone !== k.father_phone && 'Mother'].filter(Boolean),
      })),
      week,
    };
  }

  async save(b: Partial<BirthdaySettings>) {
    const cur = (await this.settings.get()).birthdays;
    const next = { ...cur, ...b };
    await this.settings.update({ birthdays: next });
    await this.db.event('settings', `Birthday wishes ${next.enabled ? `on (${next.time}, ${next.templates.length} messages)` : 'off'}`);
    return this.status();
  }

  /** A wish as a parent would see it — for a real child with a birthday that day when there is one. */
  async preview(b: { template?: string; studentId?: number; day?: string }) {
    const t = String(b.template ?? '').trim();
    try { checkTemplate(t); } catch (e) { throw new BadRequestException((e as Error).message); }
    const day = b.day && /^\d{4}-\d{2}-\d{2}$/.test(b.day) ? b.day : localDay(new Date());
    const k = b.studentId
      ? await this.db.one<StudentRow & { dob: string | null }>(`select s.*, to_char(s.dob, 'YYYY-MM-DD') as dob from students s where s.id=$1`, [b.studentId])
      : (await this.kidsOn(day))[0] ?? null;
    const name = k?.student_name ?? 'Aarav Sharma';
    return {
      text: renderMessage(t, {
        student_name: name, first_name: name.split(/\s+/)[0], class: k?.program ?? '5TH', section: k?.section ?? 'A',
        parent_name: k?.father_name ?? '', father_name: k?.father_name ?? '', mother_name: k?.mother_name ?? '',
        ...(k?.dob ? ageOn(k.dob, day) : { age: '10', age_th: '10th' }), birthday: fmtDate(day),
      }),
      sample: !k,
    };
  }
}

@Controller('oneclick/birthdays')
export class BirthdayController {
  constructor(private readonly svc: BirthdayService) {}
  @Get() status(@Query('day') day?: string) { return this.svc.status(day); }
  @Put() save(@Body() b: Partial<BirthdaySettings>) { return this.svc.save(b); }
  @Post('preview') preview(@Body() b: { template?: string; studentId?: number; day?: string }) { return this.svc.preview(b); }
  @Post('send') send(@Body() b: { day?: string; studentIds?: number[]; again?: boolean }) {
    return this.svc.run({ manual: true, day: b.day, studentIds: b.studentIds, again: !!b.again });
  }
}
