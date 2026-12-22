import { BadRequestException, Body, Controller, ForbiddenException, Get, Header, HttpCode, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Param, Post, Put, Query, Req } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import type { Request } from 'express';
import { createHmac, timingSafeEqual } from 'crypto';
import { config } from '../config';
import { Public } from '../auth/auth';
import { Db } from '../db/db.service';
import { SettingsService, Engine } from '../settings/settings.service';
import { SenderService } from '../sender/sender.service';
import { AlertsService } from '../alerts/alerts.service';
import { inQuietHours } from '../common/time';
import { maskPhone } from '../common/phone';
import { ReceivingFacts, receivingSteps, WEBHOOK_FIELDS } from './receiving';
import { createPayload, publicBase, TEMPLATE_FOR, TEMPLATES, USE_LABEL, USES, Use } from './templates';

interface MetaConfig {
  phone_number_id: string; waba_id: string; access_token: string; app_secret: string; verify_token: string; api_version: string; per_second: number;
  webhook_last_at: Date | null; message_last_at: Date | null; webhook_dropped_at: Date | null; webhook_dropped_why: string | null;
}
export interface MetaTemplateRef { name: string; language: string; use: Use }
interface Queued { id: number; phone: string | null; chat_id: string; body: string; campaign_id: number | null; ignore_opt_out: boolean; template: { name: string; language: string; params: string[]; button?: string } }

/** Lets the Inbox hear about incoming messages and receipts without a circular dependency. */
export interface MetaNumber {
  phone_number_id: string; display_phone: string | null; verified_name: string | null; quality: string | null;
  status: string | null; name_status: string | null; test_number: boolean; seen_in_account: boolean;
}

export interface MetaInboxHooks {
  incoming(msg: any, contacts: any[], phoneNumberId: string | null): Promise<void>;
  status(id: string, status: string, error: string | null): Promise<void>;
}

export class MetaError extends Error {
  constructor(message: string, readonly code: number, readonly status: number) { super(message); }
}

/** What to do with a message after Meta refused it. */
export function classifyMetaError(code: number, status: number): 'retry' | 'skip' | 'fail' | 'stop' {
  if (code === 190 || code === 10 || code === 200 || status === 401) return 'stop';             // token expired / no permission: hold everything
  if (code === 4 || code === 80007 || code === 130429 || code === 131056 || status === 429 || status >= 500) return 'retry';  // rate limits, Meta down
  if (code === 131026 || code === 131030 || code === 131050) return 'skip';                    // not on WhatsApp / not allowed / user stopped marketing
  return 'fail';
}

/** "919876543210@c.us" or "+91 98765 43210" → "919876543210" (Meta wants digits with the country code). */
export const metaTo = (phone: string | null, chatId: string) => (phone || chatId.split('@')[0]).replace(/\D/g, '');

const STATUS_RANK: Record<string, number> = { queued: 0, sending: 1, sent: 2, delivered: 3, read: 4 };

/**
 * Meta WhatsApp Cloud API: the second sending engine. Only approved templates can be sent (parents
 * have not messaged us first), so each Special notification is mapped to one template in ./templates.
 * Credentials live in the meta_config row and never go to the browser.
 */
@Injectable()
export class MetaService implements OnModuleDestroy, OnApplicationBootstrap {
  private readonly log = new Logger('Meta');
  private busy = false;
  private stopping = false;
  private heldUntil = 0;                 // after an auth error, wait before trying again
  private alerted = false;
  private notedAt = 0;                   // webhook activity is written at most once a minute
  inbox: MetaInboxHooks | null = null;

  constructor(private readonly db: Db, private readonly settings: SettingsService, private readonly sender: SenderService, private readonly alerts: AlertsService) {}

  onModuleDestroy() { this.stopping = true; }

  /** A minute after start-up (not during it): submit any template Meta does not have yet. */
  onApplicationBootstrap() {
    setTimeout(() => this.autoSubmit().catch((e) => this.log.warn(`Template auto-submit: ${(e as Error).message}`)), 60_000).unref();
  }

  private async cfg(): Promise<MetaConfig> {
    return (await this.db.one<MetaConfig>('select * from meta_config where id=1'))!;
  }
  private ready(c: MetaConfig) { return !!(c.phone_number_id && c.waba_id && c.access_token); }

  // ---------- Graph API ----------
  private async graph<T = any>(c: MetaConfig, path: string, init: { method?: string; body?: unknown; token?: string } = {}): Promise<T> {
    const res = await fetch(`https://graph.facebook.com/${c.api_version}/${path}`, {
      method: init.method ?? 'GET',
      headers: { Authorization: `Bearer ${init.token ?? c.access_token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    const j = await res.json().catch(() => ({})) as any;
    if (!res.ok || j.error) {
      const e = j.error ?? {};
      const detail = e.error_data?.details ?? e.error_user_msg ?? '';
      throw new MetaError(`${e.message ?? `HTTP ${res.status}`}${detail && detail !== e.message ? ` — ${detail}` : ''}`.slice(0, 500), Number(e.code) || 0, res.status);
    }
    return j as T;
  }

  // ---------- settings (dashboard) ----------
  async publicConfig() {
    const c = await this.cfg();
    const s = await this.settings.get();
    return {
      phoneNumberId: c.phone_number_id, wabaId: c.waba_id, apiVersion: c.api_version, perSecond: c.per_second,
      hasToken: !!c.access_token, tokenEnds: c.access_token ? c.access_token.slice(-4) : '', hasAppSecret: !!c.app_secret,
      verifyToken: c.verify_token, webhookUrl: `${config.publicUrl}/api/webhooks/meta`, ready: this.ready(c),
      engines: s.engines, sendingEnabled: config.sendingEnabled, numbers: await this.numbers(),
    };
  }

  // ---------- numbers ----------
  async numbers(): Promise<(MetaNumber & { sends: boolean })[]> {
    const c = await this.cfg();
    const rows = await this.db.query<MetaNumber>('select * from meta_numbers order by seen_in_account desc, test_number, display_phone');
    return rows.map((n) => ({ ...n, sends: n.phone_number_id === c.phone_number_id }));
  }

  /** Reads every number in the WhatsApp Business Account. If none sends yet, the first real (non-test) one does. */
  async refreshNumbers() {
    const c = await this.cfg();
    if (!c.waba_id || !c.access_token) throw new BadRequestException('Fill in the WhatsApp Business Account ID and access token first');
    let list: any[];
    try {
      list = (await this.graph<{ data: any[] }>(c, `${c.waba_id}/phone_numbers?fields=id,display_phone_number,verified_name,quality_rating,status,name_status,code_verification_status&limit=100`)).data ?? [];
    } catch (e) {
      throw new BadRequestException(`Meta said: ${(e as Error).message}`);
    }
    await this.db.query('update meta_numbers set seen_in_account=false');
    for (const n of list) {
      // Meta's free test number is a US +1 555 number
      const test = /^\+?1[\s-]?555/.test(String(n.display_phone_number ?? ''));
      await this.db.query(
        `insert into meta_numbers(phone_number_id, display_phone, verified_name, quality, status, name_status, test_number, seen_in_account, checked_at)
         values ($1,$2,$3,$4,$5,$6,$7,true,now())
         on conflict (phone_number_id) do update set display_phone=excluded.display_phone, verified_name=excluded.verified_name, quality=excluded.quality,
           status=excluded.status, name_status=excluded.name_status, test_number=excluded.test_number, seen_in_account=true, checked_at=now()`,
        [String(n.id), n.display_phone_number ?? null, n.verified_name ?? null, n.quality_rating ?? null, n.status ?? null, n.name_status ?? null, test]);
    }
    const ids = list.map((n) => String(n.id));
    if (!ids.includes(c.phone_number_id)) {
      const pick = list.find((n) => !/^\+?1[\s-]?555/.test(String(n.display_phone_number ?? ''))) ?? list[0];
      if (pick) await this.db.query('update meta_config set phone_number_id=$1 where id=1', [String(pick.id)]);
    }
    return this.numbers();
  }

  /** The number notifications (template messages) go out from. Replies always go from the number the parent wrote to. */
  async setSender(phoneNumberId: string) {
    const n = await this.db.one('select 1 from meta_numbers where phone_number_id=$1 and seen_in_account', [String(phoneNumberId ?? '')]);
    if (!n) throw new BadRequestException('That number is not in this WhatsApp account — click "Find numbers" first');
    await this.db.query('update meta_config set phone_number_id=$1, updated_at=now() where id=1', [phoneNumberId]);
    await this.db.event('settings', `Meta: notifications now go from number ${phoneNumberId}`);
    return this.numbers();
  }

  async saveConfig(b: { phoneNumberId?: string; wabaId?: string; accessToken?: string; appSecret?: string; apiVersion?: string; perSecond?: number }) {
    const c = await this.cfg();
    const id = (v: unknown, cur: string) => (v === undefined ? cur : String(v).trim().replace(/\D/g, ''));
    const ver = b.apiVersion === undefined ? c.api_version : String(b.apiVersion).trim();
    if (!/^v\d{2}\.\d$/.test(ver)) throw new BadRequestException('API version looks like v21.0');
    // Empty secret fields mean "keep the saved one"; the browser never sees them
    const token = b.accessToken ? String(b.accessToken).trim() : c.access_token;
    const secret = b.appSecret ? String(b.appSecret).trim() : c.app_secret;
    const perSecond = b.perSecond === undefined ? c.per_second : Math.max(1, Math.min(50, Math.round(Number(b.perSecond) || 5)));
    await this.db.query(
      `update meta_config set phone_number_id=$1, waba_id=$2, access_token=$3, app_secret=$4, api_version=$5, per_second=$6, updated_at=now() where id=1`,
      [id(b.phoneNumberId, c.phone_number_id), id(b.wabaId, c.waba_id), token, secret, ver, perSecond]);
    this.heldUntil = 0; this.alerted = false;
    await this.db.event('settings', 'Meta Cloud API settings changed');
    const now = await this.cfg();
    if (now.waba_id && now.access_token) await this.refreshNumbers().catch((e) => this.log.warn(`Numbers not read: ${(e as Error).message}`));
    else if (now.phone_number_id) await this.db.query('insert into meta_numbers(phone_number_id) values ($1) on conflict do nothing', [now.phone_number_id]);
    // Newly connected: send our templates for approval in the background
    this.submitTried.clear();
    void this.autoSubmit().catch((e) => this.log.warn(`Template auto-submit: ${(e as Error).message}`));
    return this.publicConfig();
  }

  /** Checks the token and phone number id: returns the number Meta sends from. */
  async test() {
    const c = await this.cfg();
    if (!this.ready(c)) throw new BadRequestException('Fill in the phone number ID, WhatsApp Business Account ID and access token first');
    try {
      const n = await this.graph(c, `${c.phone_number_id}?fields=display_phone_number,verified_name,quality_rating,messaging_limit_tier,code_verification_status`);
      const numbers = await this.refreshNumbers().catch(() => []);
      return { ok: true, number: n.display_phone_number, name: n.verified_name, quality: n.quality_rating, limit: n.messaging_limit_tier ?? null, numbers: numbers.length };
    } catch (e) {
      throw new BadRequestException(`Meta said: ${(e as Error).message}`);
    }
  }

  // ---------- receiving ----------
  /** The Meta app the access token belongs to: the one whose webhook must point here. */
  private app(c: MetaConfig) { return this.graph<{ id: string; name: string }>(c, 'app?fields=id,name'); }

  /** Every step between a parent's message and the Inbox, checked at Meta. */
  async receiving() {
    const c = await this.cfg();
    const webhookUrl = `${config.publicUrl}/api/webhooks/meta`;
    const f: ReceivingFacts = { hasSecret: !!c.app_secret, webhookUrl, messageLastAt: c.message_last_at };
    let app: { id: string; name: string } | null = null, error: string | null = null;
    if (this.ready(c)) {
      try {
        app = await this.app(c);
        const subs = await this.graph<{ data?: { whatsapp_business_api_data?: { id: string } }[] }>(c, `${c.waba_id}/subscribed_apps`);
        f.accountSubscribed = (subs.data ?? []).some((x) => String(x.whatsapp_business_api_data?.id) === String(app!.id));
        if (c.app_secret) {
          const hooks = await this.graph<{ data?: { object: string; callback_url: string; active: boolean; fields?: { name: string }[] }[] }>(
            c, `${app.id}/subscriptions`, { token: `${app.id}|${c.app_secret}` });
          const h = (hooks.data ?? []).find((x) => x.object === 'whatsapp_business_account');
          f.callback = h ? { url: h.callback_url, active: h.active, fields: (h.fields ?? []).map((x) => x.name) } : null;
        }
      } catch (e) { error = `Meta said: ${(e as Error).message}`; }
    }
    return {
      app, error, steps: receivingSteps(f), webhookLastAt: c.webhook_last_at, messageLastAt: c.message_last_at,
      dropped: c.webhook_dropped_at ? { at: c.webhook_dropped_at, why: c.webhook_dropped_why } : null,
    };
  }

  /** Points the Meta app's webhook here and links the WhatsApp account to the app (the admin's "Connect receiving"). */
  async connectReceiving() {
    const c = await this.cfg();
    if (!this.ready(c)) throw new BadRequestException('Fill in the phone number ID, WhatsApp Business Account ID and access token first');
    if (!c.app_secret) throw new BadRequestException('Save the App secret first (Meta app → App settings → Basic)');
    if (!config.publicUrl.startsWith('https://')) throw new BadRequestException('Meta only sends to an https address');
    try {
      const app = await this.app(c);
      // Meta calls our webhook once with the verify token while this request runs
      await this.graph(c, `${app.id}/subscriptions`, {
        method: 'POST', token: `${app.id}|${c.app_secret}`,
        body: { object: 'whatsapp_business_account', callback_url: `${config.publicUrl}/api/webhooks/meta`, verify_token: c.verify_token, fields: WEBHOOK_FIELDS.join(',') },
      });
      await this.graph(c, `${c.waba_id}/subscribed_apps`, { method: 'POST' });
      await this.db.event('settings', `Meta Cloud API: receiving connected (app "${app.name}")`);
    } catch (e) {
      throw new BadRequestException(`Meta said: ${(e as Error).message}`);
    }
    return this.receiving();
  }

  /** Remembers a dropped webhook call, at most once a minute (anyone can call the public address). */
  private async noteDropped(why: 'no_secret' | 'bad_signature') {
    if (Date.now() - this.notedAt < 60_000) return;
    this.notedAt = Date.now();
    await this.db.query('update meta_config set webhook_dropped_at=now(), webhook_dropped_why=$1 where id=1', [why]).catch(() => undefined);
  }

  // ---------- templates ----------
  async templates() {
    const rows = await this.db.query<{ name: string; language: string; status: string; category: string | null; reason: string | null; checked_at: Date }>('select * from meta_templates');
    const st = new Map(rows.map((r) => [`${r.name}|${r.language}`, r]));
    return Object.values(TEMPLATES).map((d) => {
      const r = st.get(`${d.name}|${d.language}`);
      return {
        name: d.name, language: d.language, category: d.category, body: d.body, footer: d.footer ?? '', note: d.note ?? '',
        params: d.params.map((p, i) => ({ n: i + 1, expr: p.expr, example: p.example })),
        uses: USES.filter((u) => TEMPLATE_FOR[u] === d.name).map((u) => USE_LABEL[u]),
        button: d.button ? { text: d.button.text, url: `${publicBase()}${d.button.path}{{1}}`, example: d.button.param.example } : null,
        status: r?.status ?? 'NOT_SUBMITTED', metaCategory: r?.category ?? null, reason: r?.reason ?? null, checkedAt: r?.checked_at ?? null,
      };
    });
  }

  private async saveStatus(name: string, language: string, status: string, category: string | null, reason: string | null, body?: string | null) {
    const params = body ? new Set([...body.matchAll(/{{\s*(\d+)\s*}}/g)].map((m) => m[1])).size : null;
    await this.db.query(
      `insert into meta_templates(name, language, status, category, reason, body, param_count, checked_at) values ($1,$2,$3,$4,$5,$6,$7,now())
       on conflict (name, language) do update set status=excluded.status, category=coalesce(excluded.category, meta_templates.category), reason=excluded.reason,
         body=coalesce(excluded.body, meta_templates.body), param_count=coalesce(excluded.param_count, meta_templates.param_count), checked_at=now()`,
      [name, language, status, category, reason, body ?? null, params]);
  }

  async isReady() { return this.ready(await this.cfg()); }

  /** Approved templates the public API may send: ours and any made in WhatsApp Manager. */
  async approved(): Promise<{ name: string; language: string; category: string | null; body: string | null; params: number | null }[]> {
    const rows = await this.db.query<{ name: string; language: string; category: string | null; body: string | null; param_count: number | null }>(
      `select name, language, category, body, param_count from meta_templates where status='APPROVED' order by name, language`);
    return rows.filter((r) => !TEMPLATES[r.name]?.button).map((r) => {
      const def = TEMPLATES[r.name];
      return { name: r.name, language: r.language, category: r.category, body: r.body ?? def?.body ?? null, params: r.param_count ?? def?.params.length ?? null };
    });
  }

  /** Reads the approval status of our templates from Meta (also runs every 30 minutes while any is pending). */
  async sync() {
    const c = await this.cfg();
    if (!this.ready(c)) throw new BadRequestException('Save the Meta Cloud API settings first');
    const found = new Set<string>();
    let next: string | null = `${c.waba_id}/message_templates?fields=name,language,status,category,rejected_reason,components&limit=100`;
    for (let page = 0; next && page < 20; page++) {
      const r: any = await this.graph(c, next);
      for (const t of r.data ?? []) {
        // Every template is kept (the API can send any approved one); the dashboard lists the school's own
        found.add(`${t.name}|${t.language}`);
        const body = (t.components ?? []).find((c: any) => c.type === 'BODY')?.text ?? null;
        await this.saveStatus(t.name, t.language, t.status, t.category ?? null, t.rejected_reason && t.rejected_reason !== 'NONE' ? t.rejected_reason : null, body);
      }
      next = r.paging?.next ? String(r.paging.next).replace(/^https:\/\/graph\.facebook\.com\/v[\d.]+\//, '') : null;
    }
    // Deleted in WhatsApp Manager since we last looked
    for (const t of await this.db.query<{ name: string; language: string }>('select name, language from meta_templates')) {
      if (!found.has(`${t.name}|${t.language}`)) await this.db.query(`delete from meta_templates where name=$1 and language=$2`, [t.name, t.language]);
    }
    return this.templates();
  }

  async submit(name: string) {
    const def = TEMPLATES[name];
    if (!def) throw new BadRequestException('Unknown template');
    const c = await this.cfg();
    if (!this.ready(c)) throw new BadRequestException('Save the Meta Cloud API settings first');
    try {
      const r = await this.graph<{ id: string; status: string; category: string }>(c, `${c.waba_id}/message_templates`, { method: 'POST', body: createPayload(def) });
      await this.saveStatus(def.name, def.language, r.status ?? 'PENDING', r.category ?? def.category, null, def.body);
      await this.db.event('settings', `Meta template "${def.name}" submitted for approval (${r.category ?? def.category})`);
    } catch (e) {
      // Already there (submitted from WhatsApp Manager or an earlier click): just read its status
      if (/already exists|duplicate/i.test((e as Error).message)) return this.sync();
      throw new BadRequestException(`Meta said: ${(e as Error).message}`);
    }
    return this.templates();
  }

  private readonly submitTried = new Map<string, number>();   // template → when it was last sent in automatically

  /**
   * Every 30 minutes: reads the templates' approval status from Meta, and submits any of ours that Meta does
   * not have yet (new, or deleted in WhatsApp Manager) — nobody has to click Submit. A refusal is retried after
   * 6 hours; a rejected template is left alone (it needs a change, not the same text again).
   */
  @Interval(30 * 60_000)
  async autoSync() {
    await this.autoSubmit().catch((e) => this.log.warn(`Template sync: ${(e as Error).message}`));
  }

  async autoSubmit() {
    const c = await this.cfg().catch(() => null);
    if (!c || !this.ready(c)) return;
    await this.sync();
    const have = new Set((await this.db.query<{ name: string; language: string }>('select name, language from meta_templates')).map((r) => `${r.name}|${r.language}`));
    const base = publicBase();
    const liveSite = base.startsWith('https://') && !/localhost|127\.0\.0\.1|\[::1\]/.test(base);
    for (const def of Object.values(TEMPLATES)) {
      if (have.has(`${def.name}|${def.language}`)) continue;
      if (def.button && !liveSite) continue;   // a link button must point at the live dashboard, never a test address
      if (Date.now() - (this.submitTried.get(def.name) ?? 0) < 6 * 3600_000) continue;
      this.submitTried.set(def.name, Date.now());
      try {
        await this.submit(def.name);
        this.log.log(`Template ${def.name} submitted to Meta for approval`);
      } catch (e) {
        await this.db.event('settings', `Meta template "${def.name}" could not be submitted automatically — ${(e as Error).message}. Tried again in 6 hours.`, 'warn');
      }
    }
  }

  // ---------- engine switch ----------
  /** The approved template a notification sends with, or null when it uses WAHA. Throws if Meta is chosen but cannot send. */
  async templateFor(use: Use): Promise<MetaTemplateRef | null> {
    const s = await this.settings.get();
    if (s.engines[use] !== 'meta') return null;
    await this.assertCanUse(use);
    const def = TEMPLATES[TEMPLATE_FOR[use]];
    return { name: def.name, language: def.language, use };
  }

  private async assertCanUse(use: Use) {
    const c = await this.cfg();
    if (!this.ready(c)) throw new BadRequestException(`${USE_LABEL[use]} is set to the Meta Cloud API, but Meta is not set up (Settings → Meta Cloud API)`);
    const def = TEMPLATES[TEMPLATE_FOR[use]];
    const row = await this.db.one<{ status: string; param_count: number | null }>('select status, param_count from meta_templates where name=$1 and language=$2', [def.name, def.language]);
    if (row?.status !== 'APPROVED') {
      throw new BadRequestException(`${USE_LABEL[use]} is set to the Meta Cloud API, but its template "${def.name}" is ${row ? row.status.toLowerCase() : 'not submitted'} — it must be approved by Meta first`);
    }
    // Meta approved an older wording with a different number of slots: every message would be refused (error 132000)
    if (row.param_count !== null && row.param_count !== def.params.length) {
      throw new BadRequestException(`${USE_LABEL[use]}: Meta approved an older version of "${def.name}" with ${row.param_count} value${row.param_count === 1 ? '' : 's'}, but this version fills ${def.params.length}. Keep it on WAHA, or delete the template in WhatsApp Manager and submit it again.`);
    }
  }

  async setEngine(use: string, engine: string) {
    if (!USES.includes(use as Use)) throw new BadRequestException('Unknown notification');
    const e: Engine = engine === 'meta' ? 'meta' : 'waha';
    if (e === 'meta') await this.assertCanUse(use as Use);
    const s = await this.settings.get();
    await this.settings.update({ engines: { ...s.engines, [use]: e } });
    await this.db.event('settings', `${USE_LABEL[use as Use]} now sends through ${e === 'meta' ? 'the Meta Cloud API' : 'WAHA'}`);
    return this.publicConfig();
  }

  // ---------- sending ----------
  /** Sends queued template messages, a few per second (Meta allows far more; this keeps the quality rating safe). */
  @Interval(1000)
  async tick() {
    if (this.busy || this.stopping || Date.now() < this.heldUntil) return;
    this.busy = true;
    try {
      const c = await this.cfg();
      if (!this.ready(c) && config.sendingEnabled) return;
      const s = await this.settings.get();
      const quiet = s.quietHours.enabled && inQuietHours(s.quietHours.start, s.quietHours.end);
      const batch = await this.db.query<Queued>(`
        with next as (
          select m.id from messages m left join campaigns c on c.id = m.campaign_id
          where m.status = 'queued' and m.template is not null
            and (m.not_before is null or m.not_before <= now())
            and (m.campaign_id is null or c.status = 'running')
            and (not $1 or m.campaign_id is null or not c.respect_quiet_hours)
          order by m.priority desc, m.id
          limit $2
          for update of m skip locked
        )
        update messages m set status = 'sending', attempts = m.attempts + 1
        from next where m.id = next.id
        returning m.id, m.phone, m.chat_id, m.body, m.campaign_id, m.ignore_opt_out, m.template`, [quiet, c.per_second]);
      for (const m of batch) {
        if (this.stopping) break;
        if (m.campaign_id) this.sender.dirtyCampaigns.add(m.campaign_id);
        await this.sendOne(c, m);
      }
    } catch (e) {
      this.log.error(`Send loop: ${(e as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  private async finish(id: number, status: string, error: string | null, wamid: string | null = null) {
    await this.db.query(
      `update messages set status=$2, error=$3, waha_id=coalesce($4, waha_id), sent_at = case when $2 = 'sent' then now() else sent_at end where id=$1`,
      [id, status, error, wamid]);
  }

  private async sendOne(c: MetaConfig, m: Queued) {
    if (m.phone && !m.ignore_opt_out && (await this.db.one('select 1 from opt_outs where phone=$1', [m.phone]))) {
      return this.finish(m.id, 'skipped', 'Opted out');
    }
    const to = metaTo(m.phone, m.chat_id);
    if (to.length < 8) return this.finish(m.id, 'failed', 'No phone number to send to');
    if (!config.sendingEnabled) {
      this.log.log(`[dry-run] Meta ${m.template.name} → ${maskPhone(m.phone ?? to)}`);
      return this.finish(m.id, 'sent', null, `dry-run-meta-${m.id}`);
    }
    try {
      const r = await this.graph<{ messages?: { id: string }[] }>(c, `${c.phone_number_id}/messages`, {
        method: 'POST',
        body: {
          messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'template',
          template: {
            name: m.template.name, language: { code: m.template.language },
            components: [
              ...(m.template.params.length ? [{ type: 'body', parameters: m.template.params.map((text) => ({ type: 'text', text })) }] : []),
              // The link button's last part (the score card code)
              ...(m.template.button ? [{ type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: m.template.button }] }] : []),
            ],
          },
        },
      });
      await this.finish(m.id, 'sent', null, r.messages?.[0]?.id ?? null);
    } catch (e) {
      const err = e as Error;
      const timedOut = err.name === 'TimeoutError' || err.name === 'AbortError';
      if (timedOut) return this.finish(m.id, 'failed', 'Timed out — may have been delivered. Not retried automatically to avoid a duplicate.');
      const what = e instanceof MetaError ? classifyMetaError(e.code, e.status) : 'retry';
      const text = `Meta: ${err.message}`.slice(0, 500);
      if (what === 'stop') {
        await this.db.query(`update messages set status='queued', attempts=greatest(attempts-1,0), error=$2 where id=$1`, [m.id, text]);
        this.heldUntil = Date.now() + 5 * 60_000;
        if (!this.alerted) {
          this.alerted = true;
          await this.alerts.send('meta-auth', 'Meta Cloud API stopped', `Meta refused the access token, so template messages are waiting. Update the token in Settings → Meta Cloud API.\n\n${err.message}`).catch(() => undefined);
          await this.db.event('sender', `Meta Cloud API refused the access token — messages wait until it is fixed`, 'warn');
        }
      } else if (what === 'retry' && (await this.attempts(m.id)) < 5) {
        await this.db.query(`update messages set status='queued', error=$2, not_before=now() + interval '1 minute' where id=$1`, [m.id, text]);
        this.heldUntil = Date.now() + 10_000;
      } else {
        await this.finish(m.id, what === 'skip' ? 'skipped' : 'failed', text);
      }
    }
  }

  private async attempts(id: number) {
    return (await this.db.one<{ attempts: number }>('select attempts from messages where id=$1', [id]))?.attempts ?? 0;
  }

  // ---------- direct sends (Inbox replies; not queued) ----------
  /** Sends one message right away and returns its wamid. `body` is the Graph API message body without messaging_product / to. */
  async sendNow(phone: string, body: Record<string, unknown>, from?: string | null): Promise<string> {
    const c = await this.cfg();
    const fromId = from || c.phone_number_id;
    if (!this.ready(c)) throw new BadRequestException('The Meta Cloud API is not set up (Settings → Meta Cloud API)');
    if (!config.sendingEnabled) { this.log.log(`[dry-run] Meta reply → ${maskPhone(phone)}`); return `dry-run-meta-${Date.now()}`; }
    try {
      const r = await this.graph<{ messages?: { id: string }[] }>(c, `${fromId}/messages`, {
        method: 'POST', body: { messaging_product: 'whatsapp', recipient_type: 'individual', to: metaTo(phone, ''), ...body },
      });
      return r.messages?.[0]?.id ?? '';
    } catch (e) {
      const err = e as MetaError;
      if (err.code === 131047) throw new BadRequestException('More than 24 hours since they last wrote — Meta only allows an approved template now');
      throw new BadRequestException(`Meta said: ${err.message}`);
    }
  }

  /** Uploads a file to Meta for sending; returns its media id. */
  async upload(file: { data: Buffer; mimetype: string; filename: string }, from?: string | null): Promise<string> {
    const c = await this.cfg();
    if (!config.sendingEnabled) return 'dry-run-media';
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', file.mimetype);
    form.append('file', new Blob([new Uint8Array(file.data)], { type: file.mimetype }), file.filename);
    const res = await fetch(`https://graph.facebook.com/${c.api_version}/${from || c.phone_number_id}/media`, {
      method: 'POST', headers: { Authorization: `Bearer ${c.access_token}` }, body: form, signal: AbortSignal.timeout(60_000),
    });
    const j = await res.json().catch(() => ({})) as any;
    if (!res.ok || !j.id) throw new BadRequestException(`Meta did not take the file: ${j.error?.message ?? `HTTP ${res.status}`}`);
    return String(j.id);
  }

  /** Downloads a file a parent sent to the Meta number. */
  async download(mediaId: string, maxBytes: number): Promise<{ data: Buffer; mimetype: string } | null> {
    const c = await this.cfg();
    if (!this.ready(c)) return null;
    const info = await this.graph<{ url: string; mime_type: string; file_size?: number }>(c, encodeURIComponent(mediaId));
    if (info.file_size && info.file_size > maxBytes) return null;
    const res = await fetch(info.url, { headers: { Authorization: `Bearer ${c.access_token}` }, signal: AbortSignal.timeout(60_000) });
    if (!res.ok) return null;
    const data = Buffer.from(await res.arrayBuffer());
    return data.length > maxBytes ? null : { data, mimetype: info.mime_type };
  }

  // ---------- webhook ----------
  async verifyToken() { return (await this.cfg()).verify_token; }

  async webhook(raw: Buffer | undefined, signature: string | undefined, body: any) {
    const c = await this.cfg();
    // Unsigned calls could fake receipts or STOP replies, so nothing is accepted until the App Secret is saved
    if (!c.app_secret) { this.log.warn('Meta webhook ignored: save the App Secret in Settings → Meta Cloud API'); await this.noteDropped('no_secret'); return; }
    const want = `sha256=${createHmac('sha256', c.app_secret).update(raw ?? Buffer.alloc(0)).digest('hex')}`;
    const got = String(signature ?? '');
    if (got.length !== want.length || !timingSafeEqual(Buffer.from(got), Buffer.from(want))) { await this.noteDropped('bad_signature'); throw new ForbiddenException('Bad signature'); }
    const hasMessage = (body?.entry ?? []).some((x: any) => (x.changes ?? []).some((ch: any) => ch.field === 'messages' && ch.value?.messages?.length));
    await this.db.query(`update meta_config set webhook_last_at=now(), message_last_at=case when $1 then now() else message_last_at end,
                           webhook_dropped_at=null, webhook_dropped_why=null where id=1`, [hasMessage]).catch(() => undefined);

    for (const entry of body?.entry ?? []) {
      for (const ch of entry.changes ?? []) {
        const v = ch.value ?? {};
        if (ch.field === 'message_template_status_update' && v.message_template_name) {
          await this.saveStatus(v.message_template_name, v.message_template_language ?? 'en', String(v.event ?? '').toUpperCase(), null, v.reason && v.reason !== 'NONE' ? v.reason : null);
          continue;
        }
        if (ch.field !== 'messages') continue;
        const to = v.metadata?.phone_number_id ? String(v.metadata.phone_number_id) : null;
        if (to) {
          // Remembered for labels only: a number becomes a possible sender only once "Find numbers" sees it in this account
          const shown = v.metadata.display_phone_number ? `+${String(v.metadata.display_phone_number).replace(/^\+/, '')}` : null;
          await this.db.query(`insert into meta_numbers(phone_number_id, display_phone, seen_in_account, test_number) values ($1,$2,false,$3)
                               on conflict (phone_number_id) do update set display_phone=coalesce(meta_numbers.display_phone, excluded.display_phone)`,
            [to, shown, !!shown && /^\+?1[\s-]?555/.test(shown)]).catch(() => undefined);
        }
        for (const st of v.statuses ?? []) await this.onStatus(st);
        for (const msg of v.messages ?? []) {
          await this.onIncoming(msg);
          if (this.inbox) await this.inbox.incoming(msg, v.contacts ?? [], to).catch((e) => this.log.error(`Inbox: ${(e as Error).message}`));
        }
      }
    }
  }

  private async onStatus(st: any) {
    const status = String(st.status ?? '');
    if (this.inbox && st.id) {
      const e = st.errors?.[0];
      await this.inbox.status(String(st.id), status, status === 'failed' ? `Meta: ${e?.title ?? 'failed'}${e?.error_data?.details ? ` — ${e.error_data.details}` : ''}` : null).catch(() => undefined);
    }
    const m = await this.db.one<{ id: number; status: string; campaign_id: number | null }>(`select id, status, campaign_id from messages where waha_id=$1`, [String(st.id ?? '')]);
    if (!m) return;
    if (status === 'failed') {
      const e = st.errors?.[0];
      const code = Number(e?.code) || 0;
      const reason = `Meta: ${e?.title ?? 'failed'}${e?.error_data?.details ? ` — ${e.error_data.details}` : ''}`.slice(0, 500);
      await this.db.query(`update messages set status=$2, error=$3, ack_at=now() where id=$1`, [m.id, classifyMetaError(code, 400) === 'skip' ? 'skipped' : 'failed', reason]);
    } else if (STATUS_RANK[status] !== undefined && (STATUS_RANK[m.status] ?? 9) < STATUS_RANK[status]) {
      await this.db.query('update messages set status=$2, ack_at=now() where id=$1', [m.id, status]);   // never downgrade
    } else return;
    if (m.campaign_id) this.sender.dirtyCampaigns.add(m.campaign_id);
  }

  /** STOP / UNSUBSCRIBE replies to the Meta number opt the parent out, same as on WAHA. */
  private async onIncoming(msg: any) {
    const raw = msg.text?.body ?? msg.button?.text ?? msg.interactive?.button_reply?.title ?? '';
    const text = String(raw).trim().toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').trim();
    const s = await this.settings.get();
    if (!s.optOutKeywords.includes(text)) return;
    const phone = String(msg.from ?? '').replace(/\D/g, '');
    if (phone.length < 8) return;
    const res = await this.db.query(`insert into opt_outs(phone, reason) values ($1,'keyword') on conflict do nothing returning phone`, [phone]);
    await this.db.query(`update messages set status='skipped', error='Opted out' where phone=$1 and status='queued'`, [phone]);
    if (res.length) await this.db.event('optout', `${maskPhone(phone)} opted out ("${text}") via the Meta number`);
  }
}

@Controller('meta')
export class MetaController {
  constructor(private readonly meta: MetaService) {}
  @Get() get() { return this.meta.publicConfig(); }
  @Put() save(@Body() b: any) { return this.meta.saveConfig(b ?? {}); }
  @Post('test') test() { return this.meta.test(); }
  @Get('receiving') receiving() { return this.meta.receiving(); }
  @Post('receiving/connect') connectReceiving() { return this.meta.connectReceiving(); }
  @Get('templates') templates() { return this.meta.templates(); }
  @Post('templates/sync') sync() { return this.meta.sync(); }
  @Post('templates/:name/submit') submit(@Param('name') name: string) { return this.meta.submit(name); }
  @Post('numbers/refresh') refreshNumbers() { return this.meta.refreshNumbers(); }
  @Put('numbers/sender') sender(@Body() b: { phoneNumberId: string }) { return this.meta.setSender(b?.phoneNumberId); }
  @Put('engine') engine(@Body() b: { use: string; engine: string }) { return this.meta.setEngine(b?.use, b?.engine); }
}

/** Meta calls these: GET once to verify the webhook URL, then POST for delivery receipts, replies and template reviews. */
@Controller('webhooks/meta')
export class MetaWebhookController {
  private readonly log = new Logger('MetaWebhook');
  constructor(private readonly meta: MetaService) {}

  @Public()
  @Get()
  @Header('Content-Type', 'text/plain')
  async verify(@Query('hub.mode') mode: string, @Query('hub.verify_token') token: string, @Query('hub.challenge') challenge: string) {
    const want = await this.meta.verifyToken();
    if (mode !== 'subscribe' || !token || token.length !== want.length || !timingSafeEqual(Buffer.from(token), Buffer.from(want))) throw new ForbiddenException();
    return String(challenge ?? '');
  }

  @Public()
  @Post()
  @HttpCode(200)
  async receive(@Req() req: Request & { rawBody?: Buffer }) {
    try {
      await this.meta.webhook(req.rawBody, req.headers['x-hub-signature-256'] as string | undefined, req.body);
    } catch (e) {
      if (e instanceof ForbiddenException) throw e;
      this.log.error((e as Error).message);
    }
    return { ok: true };
  }
}
