import type { InboxSettings } from '../settings/settings.service';
import { inQuietHours, localDate } from '../common/time';

// Pure helpers for the Inbox: reading WhatsApp payloads (WAHA and Meta) and choosing automatic answers.

export type Kind = 'text' | 'image' | 'video' | 'audio' | 'document' | 'sticker' | 'location' | 'template' | 'reaction' | 'other';

export interface Incoming {
  waId: string | null;
  kind: Kind;
  body: string;                        // text, or the caption of a picture / file
  replyTo: string | null;              // id of the message they answered
  media: { url?: string; id?: string; mimetype?: string; filename?: string } | null;
  name: string | null;                 // their WhatsApp profile name
  at?: Date | null;                    // when they sent it (Meta); a delivery can come much later than that
}

const kindOf = (mimetype?: string | null): Kind => {
  const m = String(mimetype ?? '');
  if (m === 'image/webp') return 'sticker';
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  return m ? 'document' : 'other';
};

/** A WAHA "message" webhook payload (GOWS engine). */
export function fromWaha(p: any): Incoming {
  const media = p?.hasMedia ? { url: p.media?.url ?? undefined, mimetype: p.media?.mimetype ?? undefined, filename: p.media?.filename ?? undefined } : null;
  const loc = p?.location ?? p?._data?.message?.locationMessage;
  let kind: Kind = media ? kindOf(media.mimetype) : 'text';
  let body = String(p?.body ?? '').trim();
  if (!media && loc && (loc.latitude ?? loc.degreesLatitude) !== undefined) {
    kind = 'location';
    const lat = loc.latitude ?? loc.degreesLatitude, lng = loc.longitude ?? loc.degreesLongitude;
    body = `📍 ${loc.description ?? loc.name ?? 'Location'} — https://maps.google.com/?q=${lat},${lng}`;
  }
  if (media && !media.mimetype && !body) kind = 'other';
  return {
    waId: p?.id ? String(p.id) : null, kind, body, media,
    replyTo: p?.replyTo?.id ? String(p.replyTo.id) : p?._data?.message?.extendedTextMessage?.contextInfo?.stanzaId ?? null,
    name: p?._data?.pushName ?? p?._data?.notifyName ?? p?.notifyName ?? null,
  };
}

/** One entry of a Meta webhook's `value.messages`, with the sender's name from `value.contacts`. */
export function fromMeta(m: any, contacts: any[] = []): Incoming {
  const name = contacts.find((c) => c?.wa_id === m?.from)?.profile?.name ?? null;
  const secs = Number(m?.timestamp);
  const base = { waId: m?.id ? String(m.id) : null, replyTo: m?.context?.id ? String(m.context.id) : null, name, at: secs > 0 ? new Date(secs * 1000) : null };
  const t = String(m?.type ?? '');
  if (t === 'text') return { ...base, kind: 'text', body: String(m.text?.body ?? ''), media: null };
  if (['image', 'video', 'audio', 'document', 'sticker'].includes(t)) {
    const x = m[t] ?? {};
    return { ...base, kind: t as Kind, body: String(x.caption ?? ''), media: { id: x.id, mimetype: x.mime_type, filename: x.filename } };
  }
  if (t === 'button') return { ...base, kind: 'text', body: String(m.button?.text ?? ''), media: null };
  if (t === 'interactive') return { ...base, kind: 'text', body: String(m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? ''), media: null };
  if (t === 'location') {
    const l = m.location ?? {};
    return { ...base, kind: 'location', body: `📍 ${l.name ?? l.address ?? 'Location'} — https://maps.google.com/?q=${l.latitude},${l.longitude}`, media: null };
  }
  if (t === 'reaction') return { ...base, replyTo: m.reaction?.message_id ?? base.replyTo, kind: 'reaction', body: `Reacted ${m.reaction?.emoji ?? ''}`.trim(), media: null };
  return { ...base, kind: 'other', body: `[${t || 'unsupported'} message]`, media: null };
}

/** Short line for the conversation list. */
export function preview(kind: Kind, body: string): string {
  const icon: Partial<Record<Kind, string>> = { image: '📷 Photo', video: '🎥 Video', audio: '🎤 Voice message', document: '📄 Document', sticker: 'Sticker', template: '📋 Template' };
  const text = body.replace(/\s+/g, ' ').trim();
  const head = icon[kind];
  return (head ? (text ? `${head}: ${text}` : head) : text || '…').slice(0, 140);
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim();

/** Inside office hours (days + start–end, app timezone)? */
export function inOfficeHours(away: InboxSettings['away'], now = new Date()): boolean {
  const day = new Date(`${localDate(now)}T12:00:00Z`).getUTCDay();
  if (!away.days.includes(day)) return false;
  return inQuietHours(away.start, away.end, now);   // "inside the start–end window"
}

/**
 * The automatic answer for an incoming text, or null. A keyword rule wins; otherwise the away text when
 * outside office hours. At most one per person every `autoReplyEveryHours`.
 */
export function chooseAutoReply(s: InboxSettings, text: string, lastAuto: Date | null, now = new Date()): { reply: string; why: string } | null {
  if (lastAuto && now.getTime() - lastAuto.getTime() < s.autoReplyEveryHours * 3_600_000) return null;
  const t = ` ${norm(text)} `;
  if (s.autoReply.enabled && t.trim()) {
    for (const r of s.autoReply.rules) {
      const hit = r.keywords.find((k) => t.includes(` ${norm(k)} `));
      if (hit) return { reply: r.reply, why: `keyword "${hit}"` };
    }
  }
  if (s.away.enabled && !inOfficeHours(s.away, now)) return { reply: s.away.text, why: 'outside office hours' };
  return null;
}

/** Meta lets the school send free text only within 24 hours of the person's last message. */
export const META_WINDOW_MS = 24 * 3_600_000;
export const metaWindowOpen = (lastIn: Date | null, now = new Date()) => !!lastIn && now.getTime() - lastIn.getTime() < META_WINDOW_MS;
/** Until when a free-text reply is possible; null on WAHA, where there is no limit. */
export const replyUntil = (channel: 'waha' | 'meta', lastIn: Date | null) => (channel === 'meta' && lastIn ? new Date(lastIn.getTime() + META_WINDOW_MS) : null);
