import { BadRequestException, Body, Controller, Delete, Get, Injectable, Logger, NotFoundException, OnModuleInit, Param, ParseIntPipe, Post, Put, Query } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { config } from '../config';
import { Db } from '../db/db.service';
import { SettingsService } from '../settings/settings.service';
import { WahaClient, messageIdOf } from '../waha/waha.client';
import { MetaService } from '../meta/meta.service';
import { AlertsService } from '../alerts/alerts.service';
import { mediaDir, MediaRow } from '../media/media.controller';
import { maskPhone, phoneFromChatId } from '../common/phone';
import { templateParams, fillTemplate } from '../api/public-api';
import { filledLength, MAX_BODY } from '../meta/templates';
import { chooseAutoReply, fromMeta, fromWaha, Incoming, Kind, metaWindowOpen, preview, replyUntil } from './inbox';

const MAX_MEDIA = 16 * 1024 * 1024;
const EXT: Record<string, string> = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'video/mp4': '.mp4', 'audio/ogg': '.ogg', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'application/pdf': '.pdf',
};
const RANK: Record<string, number> = { sent: 2, delivered: 3, read: 4 };
/** Which of our numbers a conversation (alias c) came in on: "m:<Meta phone number id>" or "w:<WAHA number id>". Old Meta chats have no id: the sending number. */
const NUMBER_KEY = `(case when c.channel = 'meta' then 'm:' || coalesce(c.meta_phone_id, (select phone_number_id from meta_config where id=1)) else 'w:' || c.number_id end)`;

/**
 * Still worth answering: open, nobody has replied since their last message (automatic answers don't count), they did not
 * just say STOP, and a free-text reply is still possible (Meta: within 24 hours of their message).
 */
const WAITING = `(c.status = 'open' and (c.channel <> 'meta' or c.last_in_at > now() - interval '24 hours')
  and (select max(id) from chat_messages where conversation_id = c.id and direction = 'in')
    > coalesce((select max(id) from chat_messages where conversation_id = c.id and direction = 'out' and sent_by is distinct from 'auto' and status is distinct from 'failed'), 0)
  and not exists (select 1 from opt_outs o where o.phone = c.phone and o.created_at >= c.last_in_at - interval '1 minute'))`;

interface Conv {
  id: number; channel: 'waha' | 'meta'; number_id: number | null; phone: string; chat_id: string; name: string | null;
  meta_phone_id: string | null; status: 'open' | 'closed'; tag: 'useful' | 'not_useful' | null; unread: number; last_in_at: Date | null; auto_replied_at: Date | null;
}

export interface CleanupRow { id: number; status: string; tag: string | null; bytes: number; last_at: Date | null }

/**
 * Which conversations to delete so the inbox fits in `limit` bytes (down to 90% of it, so it doesn't run every hour):
 * closed & not useful → closed & untagged → closed & useful → still open (not useful first); oldest first in each group.
 */
export function pickForCleanup(rows: CleanupRow[], total: number, limit: number): number[] {
  if (total <= limit) return [];
  const tier = (r: CleanupRow) => (r.status === 'closed' ? (r.tag === 'not_useful' ? 0 : r.tag === 'useful' ? 2 : 1) : 3 + (r.tag === 'not_useful' ? 0 : r.tag === 'useful' ? 0.2 : 0.1));
  const order = [...rows].sort((a, b) => tier(a) - tier(b) || (a.last_at?.getTime() ?? 0) - (b.last_at?.getTime() ?? 0));
  const target = limit * 0.9;
  const out: number[] = [];
  for (const r of order) {
    if (total <= target) break;
    out.push(r.id);
    total -= r.bytes;
  }
  return out;
}

/**
 * Inbox: every WhatsApp message parents send to the school (WAHA numbers and the Meta number) lands in a
 * conversation, with the notification they were answering. Staff reply from the dashboard; keyword rules
 * and an away message can answer automatically; the admin can be alerted about new replies.
 */
@Injectable()
export class InboxService implements OnModuleInit {
  private readonly log = new Logger('Inbox');
  private alertedUpTo = 0;
  private lastAlertAt = 0;

  constructor(
    private readonly db: Db, private readonly settings: SettingsService, private readonly waha: WahaClient,
    private readonly meta: MetaService, private readonly alerts: AlertsService,
  ) {}

  async onModuleInit() {
    this.meta.inbox = {
      incoming: (msg, contacts, to) => this.receive('meta', null, String(msg?.from ?? '').replace(/\D/g, ''), String(msg?.from ?? ''), fromMeta(msg, contacts), to),
      status: (id, status, error) => this.ack(id, status, error),
    };
  }

  // ---------- incoming ----------
  /** WAHA "message" webhook: called for every message a number receives. */
  async receiveWaha(session: string, p: any) {
    if (!p || p.fromMe) return;
    const from = String(p.from ?? '');
    if (!from || from.endsWith('@g.us') || from.endsWith('@newsletter') || from.endsWith('@broadcast') || from === 'status@broadcast') return;
    const n = await this.db.one<{ id: number }>('select id from wa_numbers where session=$1', [session]);
    if (!n) return;
    let phone = phoneFromChatId(from);
    if (!phone && from.endsWith('@lid')) phone = phoneFromChatId((await this.waha.lidToPhone(session, from).catch(() => null))?.pn ?? null);
    if (!phone) { this.log.warn(`Reply from an id without a phone number (${from}) — not stored`); return; }
    await this.receive('waha', n.id, phone, from, fromWaha(p));
  }

  async receive(channel: 'waha' | 'meta', numberId: number | null, phone: string, chatId: string, m: Incoming, metaPhoneId: string | null = null) {
    if (!phone || phone.length < 8) return;
    if (m.waId && (await this.db.one(`select 1 from chat_messages where wa_id=$1 and direction='in'`, [m.waId]))) return;   // webhook retry
    const replyBody = m.replyTo ? await this.bodyOf(m.replyTo) : null;
    const mediaId = m.media ? await this.saveIncomingMedia(channel, m).catch((e) => { this.log.warn(`Media not saved: ${(e as Error).message}`); return null; }) : null;
    const conv = (await this.db.one<Conv>(
      `insert into conversations(channel, number_id, phone, chat_id, name, last_at, last_in_at, last_preview, last_direction, unread, status, meta_phone_id)
       values ($1,$2,$3,$4,$5,now(),least(now(), coalesce($8::timestamptz, now())),$6,'in',1,'open',$7)
       on conflict (channel, coalesce(number_id, 0), coalesce(meta_phone_id, ''), phone) do update set
         chat_id=excluded.chat_id, name=coalesce(excluded.name, conversations.name), last_at=now(), last_in_at=greatest(conversations.last_in_at, excluded.last_in_at),
         last_preview=excluded.last_preview, last_direction='in', unread=conversations.unread + 1, status='open'
       returning *`,
      [channel, numberId, phone, chatId, m.name, preview(m.kind, m.body), metaPhoneId, m.at ?? null]))!;
    const ins = await this.db.one<{ id: number }>(
      `insert into chat_messages(conversation_id, direction, kind, body, media_id, wa_id, reply_to_wa_id, reply_to_body)
       values ($1,'in',$2,$3,$4,$5,$6,$7) on conflict do nothing returning id`,
      [conv.id, m.kind, m.body, mediaId, m.waId, m.replyTo, replyBody]);
    if (!ins) return;
    if (m.kind !== 'reaction') await this.autoReply(conv, m.body);
  }

  /** The text of the message they answered: a notification we sent, or an earlier chat message. */
  private async bodyOf(waId: string): Promise<string | null> {
    const short = waId.split('_').pop() ?? waId;
    const sent = await this.db.one<{ body: string }>(`select body from messages where waha_id=$1 or substring(waha_id from '[^_]+$') = $2 order by id desc limit 1`, [waId, short]);
    const chat = sent ?? await this.db.one<{ body: string }>(`select body from chat_messages where wa_id=$1 or substring(wa_id from '[^_]+$') = $2 order by id desc limit 1`, [waId, short]);
    return chat ? chat.body.slice(0, 500) : null;
  }

  private async saveIncomingMedia(channel: 'waha' | 'meta', m: Incoming): Promise<number | null> {
    let file: { data: Buffer; mimetype: string } | null = null;
    if (channel === 'meta' && m.media?.id) file = await this.meta.download(m.media.id, MAX_MEDIA);
    if (channel === 'waha' && m.media?.url) {
      // WAHA hands out its own public URL; fetch through the address this app uses for WAHA
      const u = new URL(m.media.url);
      const res = await fetch(config.wahaUrl.replace(/\/$/, '') + u.pathname + u.search, { headers: { 'X-Api-Key': config.wahaApiKey }, signal: AbortSignal.timeout(60_000) });
      if (res.ok) {
        const data = Buffer.from(await res.arrayBuffer());
        if (data.length <= MAX_MEDIA) file = { data, mimetype: m.media.mimetype ?? res.headers.get('content-type') ?? 'application/octet-stream' };
      }
    }
    if (!file) return null;
    const mimetype = file.mimetype.split(';')[0].trim();
    mkdirSync(mediaDir(), { recursive: true });
    const path = `inbox-${randomUUID()}${EXT[mimetype] ?? ''}`;
    writeFileSync(join(mediaDir(), path), file.data);
    const name = (m.media?.filename || `${m.kind}${EXT[mimetype] ?? ''}`).replace(/[^\w.\- ()]/g, '_').slice(0, 120);
    const row = await this.db.one<{ id: number }>(`insert into media(filename, mimetype, size_bytes, path, source) values ($1,$2,$3,$4,'inbox') returning id`, [name, mimetype, file.data.length, path]);
    return row!.id;
  }

  // ---------- receipts ----------
  async ack(waId: string, status: string, error: string | null = null) {
    const short = waId.split('_').pop() ?? waId;
    const rows = await this.db.query<{ id: number; status: string }>(
      `select id, status from chat_messages where direction='out' and (wa_id=$1 or substring(wa_id from '[^_]+$') = $2) limit 3`, [waId, short]);
    for (const r of rows) {
      if (status === 'failed') await this.db.query(`update chat_messages set status='failed', error=$2 where id=$1`, [r.id, error]);
      else if ((RANK[status] ?? 0) > (RANK[r.status] ?? 0)) await this.db.query(`update chat_messages set status=$2 where id=$1`, [r.id, status]);
    }
  }

  // ---------- outgoing ----------
  private async conv(id: number): Promise<Conv> {
    const c = await this.db.one<Conv>('select * from conversations where id=$1', [id]);
    if (!c) throw new NotFoundException('Conversation not found');
    return c;
  }

  /** A reply from the dashboard (or an automatic one): text and/or one file from the media library. */
  async reply(id: number, b: { text?: string; mediaId?: number | null }, by: 'admin' | 'auto' = 'admin') {
    const c = await this.conv(id);
    const text = String(b.text ?? '').replace(/\r\n/g, '\n').trim();
    const media = b.mediaId ? await this.db.one<MediaRow>('select * from media where id=$1', [b.mediaId]) : null;
    if (b.mediaId && !media) throw new BadRequestException('That file is gone — attach it again');
    if (!text && !media) throw new BadRequestException('Write a reply or attach a file');
    if (text.length > 4096) throw new BadRequestException('A reply can be at most 4096 characters');
    if (by === 'admin' && !(await this.mayWrite(c))) {
      throw new BadRequestException('This parent replied STOP and has not written since — no reply is sent');
    }
    const kind: Kind = !media ? 'text' : media.mimetype.startsWith('image/') ? 'image' : media.mimetype.startsWith('video/') ? 'video' : media.mimetype.startsWith('audio/') ? 'audio' : 'document';
    let waId = '';
    try {
      if (c.channel === 'meta') {
        if (!metaWindowOpen(c.last_in_at)) throw new BadRequestException('More than 24 hours since they last wrote — Meta only allows an approved template now');
        if (media) {
          const fid = await this.meta.upload({ data: readFileSync(join(mediaDir(), media.path)), mimetype: media.mimetype, filename: media.filename }, c.meta_phone_id);
          const t = kind === 'image' || kind === 'video' ? kind : kind === 'audio' ? 'audio' : 'document';
          waId = await this.meta.sendNow(c.phone, { type: t, [t]: { id: fid, ...(t !== 'audio' && text ? { caption: text } : {}), ...(t === 'document' ? { filename: media.filename } : {}) } }, c.meta_phone_id);
        } else waId = await this.meta.sendNow(c.phone, { type: 'text', text: { body: text, preview_url: false } }, c.meta_phone_id);
      } else {
        const n = await this.db.one<{ session: string; status: string; label: string }>('select session, status, label from wa_numbers where id=$1', [c.number_id]);
        if (!n) throw new BadRequestException('The number this parent wrote to has been removed');
        if (n.status !== 'WORKING') throw new BadRequestException(`"${n.label}" is not connected right now — reconnect it in Numbers to reply`);
        if (!config.sendingEnabled) { this.log.log(`[dry-run] reply → ${maskPhone(c.phone)}`); waId = `dry-run-reply-${Date.now()}`; }
        else {
          const file = media ? { mimetype: media.mimetype, filename: media.filename, data: readFileSync(join(mediaDir(), media.path)).toString('base64') } : null;
          const r = !file ? await this.waha.sendText(n.session, c.chat_id, text)
            : kind === 'image' ? await this.waha.sendImage(n.session, c.chat_id, file, text) : await this.waha.sendFile(n.session, c.chat_id, file, text);
          waId = messageIdOf(r) ?? '';
        }
      }
    } catch (e) {
      const msg = (e as Error).message.replace(/^WAHA .*?→ \d+: /, '');
      await this.store(c, { kind, body: text, mediaId: media?.id ?? null, waId: null, status: 'failed', error: msg.slice(0, 500), by });
      throw e instanceof BadRequestException ? e : new BadRequestException(`Not sent: ${msg}`);
    }
    return this.store(c, { kind, body: text, mediaId: media?.id ?? null, waId, status: 'sent', error: null, by });
  }

  /** False when they opted out (STOP) and have not written anything else since. */
  private async mayWrite(c: Conv): Promise<boolean> {
    const opted = await this.db.one<{ created_at: Date }>('select created_at from opt_outs where phone=$1', [c.phone]);
    if (!opted) return true;
    const keywords = (await this.settings.get()).optOutKeywords;
    const since = await this.db.query<{ body: string }>(
      `select body from chat_messages where conversation_id=$1 and direction='in' and created_at >= $2 order by id desc limit 20`, [c.id, opted.created_at]);
    return since.some((m) => !keywords.includes(m.body.trim().toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').trim()));
  }

  /** Meta, outside the 24-hour window: an approved template is the only thing that can be sent. */
  async sendTemplate(id: number, b: { name?: string; language?: string; params?: unknown }) {
    const c = await this.conv(id);
    if (c.channel !== 'meta') throw new BadRequestException('Templates are for conversations on the Meta number');
    if (!(await this.mayWrite(c))) throw new BadRequestException('This parent replied STOP and has not written since — no message is sent');
    const all = (await this.meta.approved()).filter((t) => t.name === b.name);
    const t = b.language ? all.find((x) => x.language === b.language) : all[0];
    if (!t) throw new BadRequestException(`"${b.name}" is not an approved template`);
    let params: string[];
    try { params = templateParams(b.params, t.params); } catch (e: any) { throw new BadRequestException(e.getResponse?.().message ?? e.message); }
    const over = t.body ? filledLength(t.body, params) - MAX_BODY : 0;
    if (over > 0) throw new BadRequestException(`Too long for a WhatsApp template by ${over} character${over === 1 ? '' : 's'} — shorten the reply`);
    const waId = await this.meta.sendNow(c.phone, {
      type: 'template', template: { name: t.name, language: { code: t.language }, components: params.length ? [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) }] : [] },
    }, c.meta_phone_id);
    return this.store(c, { kind: 'template', body: fillTemplate(t.body, t.name, params), mediaId: null, waId, status: 'sent', error: null, by: 'admin' });
  }

  private async store(c: Conv, m: { kind: Kind; body: string; mediaId: number | null; waId: string | null; status: string; error: string | null; by: 'admin' | 'auto' }) {
    const row = await this.db.one(
      `insert into chat_messages(conversation_id, direction, kind, body, media_id, wa_id, status, error, sent_by)
       values ($1,'out',$2,$3,$4,$5,$6,$7,$8) returning *`,
      [c.id, m.kind, m.body, m.mediaId, m.waId || null, m.status, m.error, m.by]);
    if (m.status !== 'failed') {
      await this.db.query(`update conversations set last_at=now(), last_preview=$2, last_direction='out' ${m.by === 'auto' ? ', auto_replied_at=now()' : ', unread=0'} where id=$1`,
        [c.id, preview(m.kind, m.body)]);
    }
    return row;
  }

  private async autoReply(c: Conv, text: string) {
    const s = await this.settings.get();
    if (s.optOutKeywords.includes(text.trim().toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').trim())) return;
    const pick = chooseAutoReply(s.inbox, text, c.auto_replied_at);
    if (!pick) return;
    await this.reply(c.id, { text: pick.reply }, 'auto').catch((e) => this.log.warn(`Automatic reply (${pick.why}) not sent: ${(e as Error).message}`));
  }

  // ---------- dashboard ----------
  /**
   * The numbers parents write to, for the Inbox's number filter: Meta numbers first (the one that sends first),
   * then the WAHA numbers, each with how many conversations and unread ones it has. A key is "m:<phone number id>" or "w:<id>".
   */
  async numbers() {
    const counts = new Map((await this.db.query<{ key: string; conversations: number; unread: number; open: number; waiting: number }>(
      `select ${NUMBER_KEY} as key, count(*)::int conversations, count(*) filter (where c.unread > 0)::int unread, count(*) filter (where c.status='open')::int open,
              count(*) filter (where ${WAITING})::int waiting
       from conversations c group by 1`)).map((r) => [r.key, r]));
    const meta = await this.db.query<{ phone_number_id: string; display_phone: string | null; verified_name: string | null; test_number: boolean; sends: boolean; seen_in_account: boolean }>(
      `select n.phone_number_id, n.display_phone, n.verified_name, n.test_number, n.seen_in_account,
              n.phone_number_id = (select phone_number_id from meta_config where id=1) as sends
       from meta_numbers n order by 6 desc, n.test_number desc, n.display_phone`);
    const waha = await this.db.query<{ id: number; label: string; phone: string | null; status: string }>('select id, label, phone, status from wa_numbers order by id');
    const zero = { conversations: 0, unread: 0, open: 0, waiting: 0 };
    return [
      ...meta.filter((n) => n.seen_in_account || counts.has(`m:${n.phone_number_id}`)).map((n) => ({
        key: `m:${n.phone_number_id}`, channel: 'meta', label: n.verified_name || 'Meta Cloud API', phone: n.display_phone, test: n.test_number, sends: n.sends,
        ...(counts.get(`m:${n.phone_number_id}`) ?? zero),
      })),
      ...waha.map((n) => ({ key: `w:${n.id}`, channel: 'waha', label: n.label, phone: n.phone, test: false, sends: n.status === 'WORKING', ...(counts.get(`w:${n.id}`) ?? zero) })),
    ];
  }

  async list(q: { filter?: string; search?: string; tag?: string; number?: string }) {
    const filter = ['open', 'closed', 'unread', 'waiting', 'all'].includes(String(q.filter)) ? q.filter : 'open';
    const number = /^(m:[\w.-]+|w:\d+)$/.test(String(q.number ?? '')) ? String(q.number) : '';
    const search = String(q.search ?? '').trim();
    const digits = search.replace(/\D/g, '');
    const rows = await this.db.query<{ channel: 'waha' | 'meta'; last_in_at: Date | null }>(
      `select c.id, c.channel, c.number_id, coalesce(n.label, mn.display_phone) as number_label, c.phone, c.name, c.status, c.tag, c.unread, c.last_at, c.last_in_at,
              c.last_preview, c.last_direction,
              (select string_agg(distinct s.student_name || coalesce(' (' || s.section || ')', ''), ', ')
                 from students s where s.active and c.phone in (s.father_phone, s.mother_phone, s.student_phone)) as students
       from conversations c left join wa_numbers n on n.id = c.number_id
            left join meta_numbers mn on mn.phone_number_id = coalesce(c.meta_phone_id, (select phone_number_id from meta_config where id=1))
       where ($1 = 'all' or ($1 = 'unread' and c.unread > 0) or ($1 = 'waiting' and ${WAITING}) or c.status = $1)
         and ($2 = '' or c.name ilike '%' || $2 || '%' or ($3 <> '' and c.phone like '%' || $3 || '%')
              or exists (select 1 from students s where c.phone in (s.father_phone, s.mother_phone, s.student_phone) and s.student_name ilike '%' || $2 || '%'))
         and ($4 = '' or ($4 = 'untagged' and c.tag is null) or c.tag = $4)
         and ($5 = '' or ${NUMBER_KEY} = $5)
       order by case when $1 = 'waiting' and c.channel = 'meta' then c.last_in_at end asc nulls last, c.last_at desc nulls last limit 300`,   // waiting: the first to run out on top
      [filter, search, digits.length >= 4 ? digits : '', ['useful', 'not_useful', 'untagged'].includes(String(q.tag)) ? q.tag : '', number]);
    return rows.map((r) => ({ ...r, reply_until: replyUntil(r.channel, r.last_in_at) }));
  }

  /** One conversation: who it is, and the chat merged with the notifications we sent them (so a reply shows what it answers). */
  async thread(id: number) {
    const c = await this.conv(id);
    await this.db.query('update conversations set unread=0 where id=$1', [id]);
    const [number, students, chat, sent, opted] = await Promise.all([
      c.number_id ? this.db.one<{ label: string; phone: string; status: string }>('select label, phone, status from wa_numbers where id=$1', [c.number_id])
        : this.db.one<{ label: string; phone: string; status: string }>(
          `select coalesce(verified_name, display_phone, phone_number_id) as label, coalesce(display_phone, '') as phone, 'WORKING' as status
           from meta_numbers where phone_number_id = coalesce($1, (select phone_number_id from meta_config where id=1))`, [c.meta_phone_id]),
      this.db.query<{ id: number; student_name: string; program: string | null; section: string | null; relation: string }>(
        `select id, student_name, program, section, case when father_phone=$1 then 'Father' when mother_phone=$1 then 'Mother' else 'Student' end as relation
         from students where active and $1 in (father_phone, mother_phone, student_phone) order by student_name`, [c.phone]),
      this.db.query(`select m.*, f.filename, f.mimetype from chat_messages m left join media f on f.id = m.media_id
                     where m.conversation_id=$1 order by m.id desc limit 300`, [id]),
      this.db.query(`select m.id, m.body, m.status, m.sent_at as created_at, c.name as campaign, m.template->>'name' as template
                     from messages m left join campaigns c on c.id = m.campaign_id
                     where m.phone=$1 and m.status in ('sent','delivered','read') and m.sent_at > now() - interval '90 days'
                     order by m.sent_at desc limit 50`, [c.phone]),
      this.db.one<{ created_at: Date }>('select created_at from opt_outs where phone=$1', [c.phone]),
    ]);
    const items = [
      ...chat.map((m: any) => ({ type: 'chat', ...m })),
      ...sent.map((m: any) => ({ type: 'notification', ...m })),
    ].sort((a: any, b: any) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
    return {
      conversation: { ...c, unread: 0, number, metaWindowOpen: c.channel === 'meta' ? metaWindowOpen(c.last_in_at) : null, reply_until: replyUntil(c.channel, c.last_in_at), optedOutAt: opted?.created_at ?? null },
      students, items,
    };
  }

  async update(id: number, b: { status?: string; tag?: string | null; unread?: boolean }) {
    await this.conv(id);
    if (b.status !== undefined) {
      if (!['open', 'closed'].includes(b.status)) throw new BadRequestException('status is open or closed');
      await this.db.query('update conversations set status=$2 where id=$1', [id, b.status]);
    }
    if (b.tag !== undefined) {
      const tag = b.tag === null || b.tag === '' ? null : b.tag;
      if (tag !== null && !['useful', 'not_useful'].includes(tag)) throw new BadRequestException('tag is useful, not_useful or empty');
      await this.db.query('update conversations set tag=$2 where id=$1', [id, tag]);
    }
    if (b.unread === true) await this.db.query('update conversations set unread=greatest(unread,1) where id=$1', [id]);
    return this.db.one('select * from conversations where id=$1', [id]);
  }

  async remove(id: number) {
    const c = await this.conv(id);
    const freed = await this.deleteConversations([id]);
    await this.db.event('inbox', `Conversation with ${maskPhone(c.phone)} deleted (${(freed / 1024).toFixed(0)} KB)`);
    return { ok: true };
  }

  /** Approved Meta templates (any made in WhatsApp Manager too), for the 24-hours-later case. */
  async templates() {
    return (await this.meta.isReady()) ? this.meta.approved() : [];
  }

  async counts() {
    return (await this.db.one<{ unread: number; open: number }>(
      `select count(*) filter (where unread > 0)::int as unread, count(*) filter (where status='open')::int as open from conversations`))!;
  }

  // ---------- storage ----------
  /** Rough size of the inbox in bytes: message text (plus row overhead) and the files parents sent. */
  async storage() {
    const r = await this.db.one<{ text: string; files: string; conversations: number; messages: number }>(
      `select (select coalesce(sum(octet_length(body) + coalesce(octet_length(reply_to_body), 0) + 200), 0) from chat_messages)::text as text,
              (select coalesce(sum(size_bytes), 0) from media where source='inbox')::text as files,
              (select count(*)::int from conversations) as conversations, (select count(*)::int from chat_messages) as messages`);
    const s = (await this.settings.get()).inbox;
    const bytes = Number(r!.text) + Number(r!.files);
    return { bytes, textBytes: Number(r!.text), fileBytes: Number(r!.files), conversations: r!.conversations, messages: r!.messages, limitMb: s.storageLimitMb, autoCleanup: s.autoCleanup };
  }

  private async deleteConversations(ids: number[]): Promise<number> {
    if (!ids.length) return 0;
    const files = await this.db.query<{ id: number; path: string; size_bytes: number }>(
      `select f.id, f.path, f.size_bytes from media f join chat_messages m on m.media_id = f.id where m.conversation_id = any($1) and f.source='inbox'`, [ids]);
    const text = await this.db.one<{ n: string }>(
      `select coalesce(sum(octet_length(body) + coalesce(octet_length(reply_to_body), 0) + 200), 0)::text as n from chat_messages where conversation_id = any($1)`, [ids]);
    await this.db.query('delete from conversations where id = any($1)', [ids]);
    if (files.length) await this.db.query('delete from media where id = any($1)', [files.map((f) => f.id)]);
    for (const f of files) { try { unlinkSync(join(mediaDir(), f.path)); } catch { /* already gone */ } }
    return Number(text!.n) + files.reduce((a, f) => a + Number(f.size_bytes), 0);
  }

  /** Deletes old conversations while the inbox is over its limit (hourly, or "Free up space now"). */
  async cleanup(manual = false) {
    const st = await this.storage();
    const limit = st.limitMb * 1024 * 1024;
    if (!manual && !st.autoCleanup) return { deleted: 0, freedBytes: 0, ...st };
    const rows = await this.db.query<CleanupRow>(
      `select c.id, c.status, c.tag, c.last_at,
              (coalesce((select sum(octet_length(body) + coalesce(octet_length(reply_to_body), 0) + 200) from chat_messages m where m.conversation_id=c.id), 0)
               + coalesce((select sum(f.size_bytes) from chat_messages m join media f on f.id=m.media_id and f.source='inbox' where m.conversation_id=c.id), 0))::float8 as bytes
       from conversations c`);
    const ids = pickForCleanup(rows, st.bytes, limit);
    const freed = await this.deleteConversations(ids);
    if (ids.length) {
      await this.db.event('inbox', `Inbox over ${st.limitMb} MB: ${ids.length} old conversation${ids.length === 1 ? '' : 's'} deleted (${(freed / 1024 / 1024).toFixed(1)} MB freed)`, 'warn');
    }
    return { deleted: ids.length, freedBytes: freed, ...(await this.storage()) };
  }

  @Interval(60 * 60_000)
  async hourlyCleanup() { await this.cleanup(false).catch((e) => this.log.error(`Cleanup: ${(e as Error).message}`)); }

  // ---------- admin alerts ----------
  @Interval(60_000)
  async alertTick() {
    const s = (await this.settings.get()).inbox;
    if (!this.alertedUpTo) this.alertedUpTo = Number((await this.db.one<{ n: string }>(`select coalesce(max(id),0)::text n from chat_messages`))!.n);
    if (!s.alerts || Date.now() - this.lastAlertAt < s.alertEveryMinutes * 60_000) return;
    const rows = await this.db.query<{ id: string; name: string | null; phone: string; kind: Kind; body: string; students: string | null }>(
      `select m.id::text, c.name, c.phone, m.kind, m.body,
              (select string_agg(distinct s.student_name, ', ') from students s where s.active and c.phone in (s.father_phone, s.mother_phone, s.student_phone)) as students
       from chat_messages m join conversations c on c.id = m.conversation_id
       where m.direction='in' and m.id > $1 order by m.id`, [this.alertedUpTo]);
    if (!rows.length) return;
    this.alertedUpTo = Number(rows[rows.length - 1].id);
    this.lastAlertAt = Date.now();
    const people = new Set(rows.map((r) => r.phone)).size;
    const lines = rows.slice(-8).map((r) => `• ${r.students ? `${r.students} (parent)` : r.name ?? maskPhone(r.phone)}: ${preview(r.kind, r.body).slice(0, 80)}`);
    await this.alerts.send(`inbox-${this.alertedUpTo}`, 'New WhatsApp replies',
      `${rows.length} new message${rows.length === 1 ? '' : 's'} from ${people} ${people === 1 ? 'person' : 'people'}:\n${lines.join('\n')}${rows.length > 8 ? '\n…' : ''}\n\nOpen Inbox: ${config.publicUrl}/inbox`, undefined, true);
  }
}

@Controller('inbox')
export class InboxController {
  constructor(private readonly svc: InboxService) {}
  @Get() list(@Query() q: any) { return this.svc.list(q); }
  @Get('counts') counts() { return this.svc.counts(); }
  @Get('numbers') numbers() { return this.svc.numbers(); }
  @Get('storage') storage() { return this.svc.storage(); }
  @Post('cleanup') cleanup() { return this.svc.cleanup(true); }
  @Get('templates') templates() { return this.svc.templates(); }
  @Get(':id') thread(@Param('id', ParseIntPipe) id: number) { return this.svc.thread(id); }
  @Put(':id') update(@Param('id', ParseIntPipe) id: number, @Body() b: any) { return this.svc.update(id, b ?? {}); }
  @Delete(':id') remove(@Param('id', ParseIntPipe) id: number) { return this.svc.remove(id); }
  @Post(':id/reply') reply(@Param('id', ParseIntPipe) id: number, @Body() b: any) { return this.svc.reply(id, { text: b?.text, mediaId: b?.mediaId ? Number(b.mediaId) : null }); }
  @Post(':id/template') template(@Param('id', ParseIntPipe) id: number, @Body() b: any) { return this.svc.sendTemplate(id, b ?? {}); }
}
