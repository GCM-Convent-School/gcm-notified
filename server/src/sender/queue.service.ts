import { BadRequestException, Body, Controller, Get, Injectable, Logger, Post, Put } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Db } from '../db/db.service';
import { QueueSettings, SettingsService } from '../settings/settings.service';
import { CampaignsService } from '../campaigns/campaigns.service';

export type ClearScope = { scope: 'all' } | { scope: 'api' } | { scope: 'other' } | { scope: 'campaign'; campaignId: number };

/** Which waiting messages a scope covers (only messages not yet handed to WhatsApp). */
export function scopeWhere(s: ClearScope): { sql: string; params: unknown[] } {
  switch (s.scope) {
    case 'all': return { sql: `status='queued'`, params: [] };
    case 'api': return { sql: `status='queued' and api_key_id is not null`, params: [] };
    case 'other': return { sql: `status='queued' and api_key_id is null and campaign_id is null`, params: [] };
    case 'campaign': {
      const id = Number(s.campaignId);
      if (!Number.isInteger(id) || id <= 0) throw new BadRequestException('Which campaign?');
      return { sql: `status='queued' and campaign_id=$1`, params: [id] };
    }
    default: throw new BadRequestException('Choose what to clear: all, api, other or campaign');
  }
}

/**
 * The send queue: what is still waiting, clearing it in one go (e.g. after WhatsApp was down and old requests
 * piled up), and dropping messages that waited too long so they never go out late.
 * Cleared messages are kept as "skipped" with the reason, so reports stay complete.
 */
@Injectable()
export class QueueService {
  private readonly log = new Logger('Queue');
  constructor(private readonly db: Db, private readonly settings: SettingsService, private readonly campaigns: CampaignsService) {}

  async summary() {
    const [groups, settings] = await Promise.all([
      this.db.query<any>(`
        select case when m.api_key_id is not null then 'api' when m.campaign_id is not null then 'campaign' else 'other' end as source,
               m.campaign_id, c.name as campaign_name, c.status as campaign_status, k.name as key_name,
               count(*)::int as waiting, min(m.created_at) as oldest,
               count(*) filter (where m.not_before > now())::int as later
        from messages m left join campaigns c on c.id = m.campaign_id left join api_keys k on k.id = m.api_key_id
        where m.status='queued'
        group by 1, m.campaign_id, c.name, c.status, k.name
        order by min(m.created_at)`),
      this.settings.get(),
    ]);
    const sending = await this.db.one<{ n: number }>(`select count(*)::int n from messages where status='sending'`);
    return {
      groups, waiting: groups.reduce((a, g) => a + g.waiting, 0), sending: sending?.n ?? 0,
      settings: { ...settings.queue, apiExpireMinutes: settings.api.expireMinutes },   // the API limit is set in Settings → API
    };
  }

  /** Marks the waiting messages of a scope as skipped. Messages already being sent are left alone. */
  async clear(s: ClearScope, reason = 'Cleared from the queue') {
    const w = scopeWhere(s);
    const rows = await this.db.query<{ campaign_id: number | null }>(
      `update messages set status='skipped', error=$${w.params.length + 1} where ${w.sql} returning campaign_id`, [...w.params, reason]);
    await this.afterClear(rows);
    if (rows.length) await this.db.event('campaign', `${rows.length} waiting message${rows.length === 1 ? '' : 's'} cleared (${s.scope === 'campaign' ? `campaign ${s.campaignId}` : s.scope})`, 'warn');
    return { cleared: rows.length };
  }

  /** Counters for touched campaigns; a paused one with nothing left is cancelled (running ones complete on their own). */
  private async afterClear(rows: { campaign_id: number | null }[]) {
    const ids = [...new Set(rows.map((r) => r.campaign_id).filter((x): x is number => !!x))];
    for (const id of ids) await this.campaigns.refreshCounters(id);
    if (ids.length) {
      await this.db.query(
        `update campaigns c set status='cancelled', finished_at=now() where c.id = any($1) and c.status='paused'
           and not exists (select 1 from messages m where m.campaign_id=c.id and m.status in ('queued','sending'))`, [ids]);
    }
  }

  /** Every 5 minutes: campaign messages overdue for too long are dropped instead of going out late (API messages: SenderService). */
  @Interval(5 * 60_000)
  async expire() {
    const q = (await this.settings.get()).queue;
    const rows: { campaign_id: number | null }[] = [];
    if (q.campaignMaxWaitHours > 0) {
      rows.push(...await this.db.query<{ campaign_id: number | null }>(
        `update messages set status='skipped', error=$2 where status='queued' and campaign_id is not null
           and coalesce(not_before, created_at) < now() - make_interval(hours => $1) and created_at < now() - make_interval(hours => $1)
         returning campaign_id`,
        [q.campaignMaxWaitHours, `Expired — waited more than ${q.campaignMaxWaitHours} h to send`]));
    }
    if (!rows.length) return;
    await this.afterClear(rows);
    this.log.warn(`${rows.length} messages expired`);
    await this.db.event('campaign', `${rows.length} message${rows.length === 1 ? '' : 's'} waited too long and ${rows.length === 1 ? 'was' : 'were'} dropped (not sent late)`, 'warn');
  }

  async save(b: Partial<QueueSettings>) {
    const cur = (await this.settings.get()).queue;
    await this.settings.update({ queue: { ...cur, ...b } });
    return this.summary();
  }
}

@Controller('queue')
export class QueueController {
  constructor(private readonly q: QueueService) {}
  @Get() summary() { return this.q.summary(); }
  @Post('clear') clear(@Body() b: ClearScope) { return this.q.clear(b); }
  @Put('settings') save(@Body() b: Partial<QueueSettings>) { return this.q.save(b); }
}
