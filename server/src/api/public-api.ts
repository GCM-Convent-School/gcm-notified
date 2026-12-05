import {
  BadRequestException, Body, ConflictException, Controller, Delete, Get, Headers, HttpCode, HttpException, Injectable,
  NotFoundException, Param, ParseIntPipe, Post, Query, Req, ServiceUnavailableException, UnauthorizedException, UnprocessableEntityException,
  UploadedFiles, UseInterceptors,
} from '@nestjs/common';
import { AnyFilesInterceptor } from '@nestjs/platform-express';
import type { Request } from 'express';
import { createHash, randomBytes } from 'crypto';
import { Db } from '../db/db.service';
import { Public } from '../auth/public.decorator';
import { SettingsService } from '../settings/settings.service';
import { NumberRow } from '../numbers/numbers.service';
import { effectiveCap } from '../numbers/warmup';
import { normalizePhone, toChatId } from '../common/phone';
import { ApiMediaService, ImageInput, MAX_CAPTION, MAX_IMAGE_BYTES } from './api-media';

const hash = (key: string) => createHash('sha256').update(key).digest('hex');
const fail = (status: number, error: string, message: string) => new HttpException({ error, message }, status);
const MAX_TEXT = 4096;

/** "expires_in" in seconds (30 s – 24 h); null when not given. */
export function expiresIn(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < 30 || n > 86_400) throw fail(400, 'invalid_expires_in', '"expires_in" must be a number of seconds between 30 and 86400');
  return n;
}

interface KeyRow { id: number; name: string; prefix: string; created_at: Date; last_used_at: Date | null; revoked_at: Date | null }

@Injectable()
export class ApiService {
  private hits = new Map<number, number[]>();
  constructor(private readonly db: Db, private readonly settings: SettingsService, private readonly media: ApiMediaService) {}

  // ---------- keys (managed from Settings → API) ----------
  keys() {
    return this.db.query<KeyRow & { sent: number }>(
      `select k.id, k.name, k.prefix, k.created_at, k.last_used_at, k.revoked_at,
              (select count(*)::int from messages m where m.api_key_id = k.id) as sent
       from api_keys k order by k.revoked_at nulls first, k.id desc`);
  }

  async createKey(name: string) {
    const n = String(name ?? '').trim().slice(0, 60);
    if (!n) throw new BadRequestException('Give the key a name, e.g. "School ERP"');
    const key = `autosend_${randomBytes(24).toString('base64url')}`;
    const row = await this.db.one<KeyRow>(
      'insert into api_keys(name, prefix, key_hash) values ($1,$2,$3) returning id, name, prefix, created_at, last_used_at, revoked_at',
      [n, key.slice(0, 17), hash(key)]);
    await this.db.event('api', `API key "${n}" created`);
    return { ...row!, key }; // the only time the full key is returned
  }

  async revokeKey(id: number) {
    const row = await this.db.one<{ name: string }>('update api_keys set revoked_at=now() where id=$1 and revoked_at is null returning name', [id]);
    if (!row) throw new NotFoundException('Key not found or already revoked');
    await this.db.event('api', `API key "${row.name}" revoked`, 'warn');
    return { ok: true };
  }

  recent() {
    return this.db.query(
      `select m.id, m.phone, m.status, m.error, m.created_at, m.sent_at, m.client_ref, m.media_id, k.name as key_name, n.label as number_label
       from messages m left join api_keys k on k.id = m.api_key_id left join wa_numbers n on n.id = m.number_id
       where m.api_key_id is not null order by m.id desc limit 50`);
  }

  // ---------- public side ----------
  async authenticate(authorization?: string, xApiKey?: string, queryToken?: string): Promise<KeyRow> {
    const key = (queryToken || xApiKey || authorization?.replace(/^Bearer\s+/i, '') || '').trim();
    if (!key) {
      throw new UnauthorizedException({
        error: 'missing_api_key',
        message: 'Send your key as "Authorization: Bearer <key>", "x-api-key" header, or "?token=<key>" query parameter',
      });
    }
    const k = await this.db.one<KeyRow>('select * from api_keys where key_hash=$1', [hash(key)]);
    if (!k || k.revoked_at) {
      throw new UnauthorizedException({ error: 'invalid_api_key', message: 'This API key is not valid (or was revoked)' });
    }
    // Rate limit per key (sliding minute)
    const limit = (await this.settings.get()).api.perMinute;
    const now = Date.now();
    const recent = (this.hits.get(k.id) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= limit) throw fail(429, 'rate_limited', `At most ${limit} requests per minute per key`);
    recent.push(now);
    this.hits.set(k.id, recent);
    this.db.query('update api_keys set last_used_at=now() where id=$1', [k.id]).catch(() => undefined);
    return k;
  }

  /**
   * Which number sends:
   * - If a specific sender is requested (id, session name, or phone): validates and uses it.
   * - Otherwise, applies Smart Load Balancing across any available number:
   *   Filters for WORKING, unpaused, auto-use numbers.
   *   Picks the number with the most remaining daily quota (effectiveCap - sent_today),
   *   cycling messages evenly across all connected numbers.
   */
  async pickNumber(sel: unknown): Promise<NumberRow & { auto_use: boolean }> {
    const rows = await this.db.query<NumberRow & { auto_use: boolean }>('select * from wa_numbers order by status_at desc, id desc');
    if (sel !== undefined && sel !== null && String(sel).trim() !== '' && String(sel).trim().toLowerCase() !== 'any' && String(sel).trim().toLowerCase() !== 'auto') {
      const s = String(sel).trim();
      const digits = s.replace(/\D/g, '');
      const n = rows.find((r) => String(r.id) === s || r.session === s || (digits.length >= 10 && !!r.phone && r.phone.endsWith(digits.slice(-10))));
      if (!n) throw fail(404, 'number_not_found', `No WhatsApp number "${s}" in GCM Notified`);
      if (n.status !== 'WORKING') throw fail(409, 'number_not_active', `Number "${n.label}" is not connected right now (${n.status})`);
      if (n.paused) throw fail(409, 'number_paused', `Number "${n.label}" is paused${n.pause_reason ? `: ${n.pause_reason}` : ''}`);
      return n;
    }

    // Smart load balancing across all working, unpaused numbers marked for auto_use
    const active = rows.filter((r) => r.status === 'WORKING' && !r.paused && r.auto_use);
    if (!active.length) {
      throw new ServiceUnavailableException({ error: 'no_active_number', message: 'No current active WhatsApp number available to send messages' });
    }

    // Compute remaining quota for each active number
    const scored = active.map((r) => {
      const cap = effectiveCap(r);
      const remaining = cap - (r.sent_today ?? 0);
      return { r, cap, remaining, sentToday: r.sent_today ?? 0 };
    });

    // Prefer numbers that still have quota left today (remaining > 0),
    // choosing the one with the highest remaining quota.
    // In case of a tie, pick the one that has sent fewer messages today.
    const withQuota = scored.filter((s) => s.remaining > 0);
    if (withQuota.length > 0) {
      withQuota.sort((a, b) => b.remaining - a.remaining || a.sentToday - b.sentToday);
      return withQuota[0].r;
    }

    // If all numbers reached their daily cap, pick the one with lowest sentToday / highest cap
    scored.sort((a, b) => a.sentToday - b.sentToday || b.cap - a.cap);
    return scored[0].r;
  }

  /** A number by id, session or phone, connected or not (for clearing its queue). */
  async pickNumberAny(sel: unknown): Promise<NumberRow> {
    const s = String(sel).trim();
    const digits = s.replace(/\D/g, '');
    const rows = await this.db.query<NumberRow>('select * from wa_numbers order by id');
    const n = rows.find((r) => String(r.id) === s || r.session === s || (digits.length >= 10 && !!r.phone && r.phone.endsWith(digits.slice(-10))));
    if (!n) throw fail(404, 'number_not_found', `No WhatsApp number "${s}" in GCM Notified`);
    return n;
  }

  async send(key: KeyRow, b: ImageInput & { phone?: unknown; mobile?: unknown; to?: unknown; message?: unknown; text?: unknown; body?: unknown; caption?: unknown; number?: unknown; from?: unknown; ref?: unknown; client_ref?: unknown; expires_in?: unknown }) {
    const rawText = b?.message ?? b?.text ?? b?.body ?? b?.caption;
    const text = typeof rawText === 'string' ? rawText.replace(/\r\n/g, '\n').trim() : '';
    const withImage = ApiMediaService.has(b ?? {});
    if (!text && !withImage) throw fail(400, 'message_required', '"message" (or "text") is required, unless you send an image (WhatsApp formatting like *bold* and _italic_ works)');
    if (text.length > MAX_TEXT) throw fail(400, 'message_too_long', `"message" can be at most ${MAX_TEXT} characters`);
    if (withImage && text.length > MAX_CAPTION) throw fail(400, 'caption_too_long', `With an image, "message" becomes its caption and can be at most ${MAX_CAPTION} characters`);

    const rawPhone = b?.phone ?? b?.mobile ?? b?.to;
    const phone = normalizePhone(rawPhone);
    if (!phone) throw fail(400, 'invalid_phone', '"phone" (or "mobile") must be a valid mobile number, e.g. 9876543210 or +919876543210');

    const rawRef = b?.ref ?? b?.client_ref;
    const ref = rawRef === undefined || rawRef === null || rawRef === '' ? null : String(rawRef).slice(0, 100);

    const ttl = expiresIn(b?.expires_in);

    if (ref) {
      const dup = await this.db.one<{ id: number }>('select id from messages where api_key_id=$1 and client_ref=$2', [key.id, ref]);
      if (dup) return { ...(await this.status(key, dup.id)), duplicate: true };
    }
    if (await this.db.one('select 1 from opt_outs where phone=$1', [phone])) {
      throw new ConflictException({ error: 'opted_out', message: 'This person replied STOP and does not receive messages' });
    }
    const check = await this.db.one<{ on_whatsapp: boolean }>(`select on_whatsapp from phone_checks where phone=$1 and checked_at > now() - interval '30 days'`, [phone]);
    if (check && !check.on_whatsapp) throw new UnprocessableEntityException({ error: 'not_on_whatsapp', message: 'This number is not on WhatsApp' });

    // Pick sender number (smart load balancing across any available number if not explicitly specified)
    const senderSel = b?.from ?? b?.number;
    const n = await this.pickNumber(senderSel);
    const image = withImage ? await this.media.resolve(b) : null;
    const row = await this.db.one<{ id: number }>(
      `insert into messages(number_id, fixed_number, chat_id, phone, recipient, body, priority, api_key_id, client_ref, media_id, expires_at)
       values ($1,true,$2,$3,$4,$5,10,$6,$7,$8, case when $9::int is null then null else now() + make_interval(secs => $9::int) end)
       on conflict do nothing returning id`,
      [n.id, toChatId(phone), phone, `API · ${key.name}`, text, key.id, ref, image?.id ?? null, ttl]);
    if (!row) { // same ref sent twice at the same moment
      const dup = await this.db.one<{ id: number }>('select id from messages where api_key_id=$1 and client_ref=$2', [key.id, ref]);
      return { ...(await this.status(key, dup!.id)), duplicate: true };
    }
    const out: Record<string, unknown> = await this.status(key, row.id);
    if (n.sent_today >= effectiveCap(n)) {
      const mins = (await this.settings.get()).api?.expireMinutes ?? 30;
      out.warning = ttl || mins > 0
        ? `"${n.label}" reached its safe daily limit — the message waits, and is dropped if it can't go out in time`
        : `"${n.label}" reached its safe daily limit — the message waits until tomorrow`;
    }
    return out;
  }

  async status(key: KeyRow, id: number) {
    const m = await this.db.one<any>(
      `select m.id, m.status, m.error, m.phone, m.client_ref, m.created_at, m.expires_at, m.sent_at, m.ack_at, n.id as number_id, n.label, n.phone as number_phone,
              f.id as image_id, f.filename as image_filename
       from messages m left join wa_numbers n on n.id = m.number_id left join media f on f.id = m.media_id where m.id=$1 and m.api_key_id=$2`, [id, key.id]);
    if (!m) throw fail(404, 'message_not_found', 'No message with this id for this key');
    return {
      id: Number(m.id), status: m.status, error: m.error ?? null, phone: m.phone, ref: m.client_ref ?? null,
      from: m.number_id ? { id: m.number_id, label: m.label, phone: m.number_phone } : null,
      image: m.image_id ? { id: m.image_id, filename: m.image_filename } : null,
      created_at: m.created_at, expires_at: m.expires_at ?? null, sent_at: m.sent_at, delivered_at: ['delivered', 'read'].includes(m.status) ? m.ack_at : null,
    };
  }

  // ---------- waiting API messages (Settings → API) ----------
  /** How many API messages are still waiting to go out, per sending number. */
  async queued(keyId?: number) {
    const rows = await this.db.query<{ number_id: number | null; label: string | null; n: number; oldest: Date }>(
      `select m.number_id, w.label, count(*)::int as n, min(m.created_at) as oldest
       from messages m left join wa_numbers w on w.id = m.number_id
       where m.status = 'queued' and m.api_key_id is not null and ($1::int is null or m.api_key_id = $1)
       group by m.number_id, w.label order by n desc`, [keyId ?? null]);
    return { total: rows.reduce((a, r) => a + r.n, 0), oldest: rows.reduce<Date | null>((a, r) => (!a || r.oldest < a ? r.oldest : a), null), byNumber: rows };
  }

  /**
   * Drops every API message still waiting (optionally only one number's), so nothing piles up into a burst.
   * With `key` (the public API) only that key's own messages are touched — one system can't wipe another's.
   */
  async clearQueued(numberId?: number, key?: KeyRow) {
    const rows = await this.db.query<{ id: number }>(
      `update messages set status = 'skipped', error = $3
       where status = 'queued' and api_key_id is not null and ($1::int is null or number_id = $1) and ($2::int is null or api_key_id = $2)
       returning id`, [numberId ?? null, key?.id ?? null, key ? `Cleared through the API by "${key.name}"` : 'Cleared from the queue by an admin']);
    if (rows.length) {
      await this.db.event('api', `${rows.length} waiting API message${rows.length === 1 ? '' : 's'} cleared ${key ? `through the API by "${key.name}"` : 'by an admin'}`, 'warn');
    }
    return { cleared: rows.length };
  }

  /** Upload once, then send to many with "image_id". */
  async upload(b: ImageInput) {
    if (!ApiMediaService.has(b)) throw fail(400, 'image_required', 'Send the image as a file upload (field "image"), "image_url" or base64 "image"');
    const m = await this.media.resolve(b);
    return { image_id: m.id, filename: m.filename, mimetype: m.mimetype, size_bytes: m.size_bytes, reused: m.reused };
  }

  async activeNumbers() {
    const rows = await this.db.query<NumberRow & { auto_use: boolean }>('select * from wa_numbers order by status_at desc, id desc');
    const active = rows.filter((r) => r.status === 'WORKING' && !r.paused && r.auto_use);
    const best = active
      .map((r) => ({ r, remaining: effectiveCap(r) - (r.sent_today ?? 0) }))
      .sort((a, b) => b.remaining - a.remaining)[0]?.r;
    return rows.filter((r) => r.status === 'WORKING' && !r.paused).map((r) => ({
      id: r.id, label: r.label, phone: r.phone, session: r.session, default: r.id === best?.id, remaining_today: Math.max(0, effectiveCap(r) - r.sent_today),
    }));
  }
}

const UPLOAD = AnyFilesInterceptor({ limits: { fileSize: MAX_IMAGE_BYTES, files: 1 } });
/** Query + JSON/form fields, plus an uploaded file (multipart field "image" or "file"). */
const payloadOf = (req: Request, b: any, files?: Express.Multer.File[]) => {
  const f = files?.[0];
  return { ...(req.query as Record<string, any>), ...(b ?? {}), ...(f ? { file: { buffer: f.buffer, originalname: f.originalname } } : {}) };
};

/** Public API & Webhooks — authenticated with an API key / token. Text, or an image with an optional caption. */
@Controller('v1')
export class PublicApiController {
  constructor(private readonly api: ApiService) {}

  @Public()
  @Post('media')
  @UseInterceptors(UPLOAD)
  async upload(
    @Headers('authorization') auth: string | undefined,
    @Headers('x-api-key') x: string | undefined,
    @Query('token') token: string | undefined,
    @Query('api_key') apiKey: string | undefined,
    @Req() req: Request,
    @Body() b: any,
    @UploadedFiles() files?: Express.Multer.File[],
  ) {
    await this.api.authenticate(auth, x, token || apiKey);
    return this.api.upload(payloadOf(req, b, files));
  }

  @Public()
  @Post('messages')
  @HttpCode(202)
  @UseInterceptors(UPLOAD)
  async send(
    @Headers('authorization') auth: string | undefined,
    @Headers('x-api-key') x: string | undefined,
    @Query('token') token: string | undefined,
    @Query('api_key') apiKey: string | undefined,
    @Req() req: Request,
    @Body() b: any,
    @UploadedFiles() files?: Express.Multer.File[],
  ) {
    const payload = payloadOf(req, b, files);
    return this.api.send(await this.api.authenticate(auth, x, token || apiKey), payload);
  }

  @Public()
  @Post('webhook')
  @HttpCode(202)
  @UseInterceptors(UPLOAD)
  async webhook(
    @Headers('authorization') auth: string | undefined,
    @Headers('x-api-key') x: string | undefined,
    @Query('token') token: string | undefined,
    @Query('api_key') apiKey: string | undefined,
    @Req() req: Request,
    @Body() b: any,
    @UploadedFiles() files?: Express.Multer.File[],
  ) {
    const payload = payloadOf(req, b, files);
    return this.api.send(await this.api.authenticate(auth, x, token || apiKey), payload);
  }

  @Public()
  @Post('webhook/send')
  @HttpCode(202)
  @UseInterceptors(UPLOAD)
  async webhookSend(
    @Headers('authorization') auth: string | undefined,
    @Headers('x-api-key') x: string | undefined,
    @Query('token') token: string | undefined,
    @Query('api_key') apiKey: string | undefined,
    @Req() req: Request,
    @Body() b: any,
    @UploadedFiles() files?: Express.Multer.File[],
  ) {
    const payload = payloadOf(req, b, files);
    return this.api.send(await this.api.authenticate(auth, x, token || apiKey), payload);
  }

  @Public()
  @Get('messages/:id')
  async status(
    @Headers('authorization') auth: string | undefined,
    @Headers('x-api-key') x: string | undefined,
    @Query('token') token: string | undefined,
    @Query('api_key') apiKey: string | undefined,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.api.status(await this.api.authenticate(auth, x, token || apiKey), id);
  }

  /** This key's messages still waiting to go out. */
  @Public()
  @Get('queue')
  async queue(
    @Headers('authorization') auth: string | undefined,
    @Headers('x-api-key') x: string | undefined,
    @Query('token') token: string | undefined,
    @Query('api_key') apiKey: string | undefined,
  ) {
    const k = await this.api.authenticate(auth, x, token || apiKey);
    const q = await this.api.queued(k.id);
    return { waiting: q.total, oldest: q.oldest, by_number: q.byNumber.map((r) => ({ number_id: r.number_id, label: r.label, waiting: r.n, oldest: r.oldest })) };
  }

  /** Clears this key's waiting messages (optionally only those for one sending number). They are never sent. */
  @Public()
  @Post('queue/clear')
  @HttpCode(200)
  async clearQueue(
    @Headers('authorization') auth: string | undefined,
    @Headers('x-api-key') x: string | undefined,
    @Query('token') token: string | undefined,
    @Query('api_key') apiKey: string | undefined,
    @Req() req: Request,
    @Body() b: any,
  ) {
    const k = await this.api.authenticate(auth, x, token || apiKey);
    const sel = { ...(req.query as Record<string, any>), ...(b ?? {}) }.number;
    const numberId = sel === undefined || sel === null || String(sel).trim() === '' ? undefined : (await this.api.pickNumberAny(sel)).id;
    return this.api.clearQueued(numberId, k);
  }

  @Public()
  @Get('numbers')
  async numbers(
    @Headers('authorization') auth: string | undefined,
    @Headers('x-api-key') x: string | undefined,
    @Query('token') token: string | undefined,
    @Query('api_key') apiKey: string | undefined,
  ) {
    await this.api.authenticate(auth, x, token || apiKey);
    return this.api.activeNumbers();
  }
}

/** Dashboard side: manage keys, see recent API messages. */
@Controller('api-keys')
export class ApiKeysController {
  constructor(private readonly api: ApiService) {}
  @Get() keys() { return this.api.keys(); }
  @Post() create(@Body('name') name: string) { return this.api.createKey(name); }
  @Delete(':id') revoke(@Param('id', ParseIntPipe) id: number) { return this.api.revokeKey(id); }
  @Get('recent') recent() { return this.api.recent(); }
  @Get('numbers') numbers() { return this.api.activeNumbers(); }
  @Get('queued') queued() { return this.api.queued(); }
  @Post('clear-queue') @HttpCode(200) clear(@Body('number_id') numberId?: number) {
    return this.api.clearQueued(numberId === undefined || numberId === null || String(numberId) === '' ? undefined : Number(numberId));
  }
}
