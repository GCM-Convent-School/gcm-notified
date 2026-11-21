import { HttpException, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { createHash, randomUUID } from 'crypto';
import { lookup as dnsLookup, type LookupAddress } from 'dns';
import { mkdirSync, unlinkSync, writeFileSync } from 'fs';
import { get as httpGet, type IncomingMessage } from 'http';
import { get as httpsGet } from 'https';
import { BlockList, isIP } from 'net';
import { join } from 'path';
import { Db } from '../db/db.service';
import { mediaDir } from '../media/media.controller';

// Images sent through the public API: a URL to download, base64 / data URL, an uploaded file, or an id from an earlier upload.
// The same picture sent to 1,000 parents is stored once (matched by content hash) and removed 30 days after its last use.

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_CAPTION = 1024;
const DOWNLOAD_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;
const KEEP_DAYS = 30;

const fail = (status: number, error: string, message: string) => new HttpException({ error, message }, status);
const EXT: Record<string, string> = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };

/** The real type from the first bytes — the declared content type or file name is not trusted. */
export function sniffImage(b: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** Raw base64 or a data URL ("data:image/png;base64,...") → bytes. */
export function decodeBase64(s: string): Buffer {
  const raw = s.trim().replace(/^data:[^,]*;base64,/i, '').replace(/\s+/g, '');
  if (!raw || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(raw)) throw fail(400, 'invalid_image', '"image" must be base64 (or a data:image/...;base64, URL)');
  if (raw.length * 0.75 > MAX_IMAGE_BYTES + 3) throw fail(413, 'image_too_large', `Images can be at most ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
  return Buffer.from(raw, raw.includes('-') || raw.includes('_') ? 'base64url' : 'base64');
}

// Addresses a download must never reach: this server, the Docker network (WAHA, Postgres), cloud metadata.
const blocked = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) blocked.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) blocked.addSubnet(net, bits, 'ipv6');

export function isPrivateAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return isPrivateAddress(mapped[1]);
  const v = isIP(ip);
  return v === 0 || blocked.check(ip, v === 4 ? 'ipv4' : 'ipv6');
}

/** DNS lookup that refuses private addresses — used by the request itself, so a rebinding DNS answer can't slip through. */
function safeLookup(host: string, opts: any, cb: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void) {
  dnsLookup(host, { ...opts, all: true }, (err, addrs: LookupAddress[]) => {
    if (err) return cb(err, '');
    const bad = addrs.find((a) => isPrivateAddress(a.address));
    if (bad || !addrs.length) return cb(Object.assign(new Error('private address'), { code: 'EPRIVATE' }), '');
    opts?.all ? cb(null, addrs) : cb(null, addrs[0].address, addrs[0].family);
  });
}

function download(url: string, redirects = 0): Promise<Buffer> {
  let u: URL;
  try { u = new URL(url); } catch { throw fail(400, 'invalid_image_url', '"image_url" is not a valid URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw fail(400, 'invalid_image_url', '"image_url" must start with https:// or http://');
  if (isIP(u.hostname.replace(/^\[|\]$/g, '')) && isPrivateAddress(u.hostname.replace(/^\[|\]$/g, ''))) {
    throw fail(400, 'invalid_image_url', '"image_url" must be a public address');
  }
  const get = u.protocol === 'https:' ? httpsGet : httpGet;
  return new Promise<Buffer>((resolve, reject) => {
    const req = get(u, { lookup: safeLookup as any, timeout: DOWNLOAD_TIMEOUT_MS, headers: { 'user-agent': 'GCM-Notified/1.0', accept: 'image/*' } }, (res: IncomingMessage) => {
      const code = res.statusCode ?? 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        if (redirects >= MAX_REDIRECTS) return reject(fail(422, 'image_download_failed', 'Too many redirects while downloading "image_url"'));
        return download(new URL(res.headers.location, u).toString(), redirects + 1).then(resolve, reject);
      }
      if (code !== 200) { res.resume(); return reject(fail(422, 'image_download_failed', `Downloading "image_url" returned HTTP ${code}`)); }
      if (Number(res.headers['content-length'] ?? 0) > MAX_IMAGE_BYTES) {
        res.destroy(); return reject(fail(413, 'image_too_large', `Images can be at most ${MAX_IMAGE_BYTES / 1024 / 1024} MB`));
      }
      const parts: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_IMAGE_BYTES) { res.destroy(); reject(fail(413, 'image_too_large', `Images can be at most ${MAX_IMAGE_BYTES / 1024 / 1024} MB`)); }
        else parts.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(parts)));
      res.on('error', () => reject(fail(422, 'image_download_failed', 'The download of "image_url" broke off')));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', (e: NodeJS.ErrnoException) => reject(e.code === 'EPRIVATE'
      ? fail(400, 'invalid_image_url', '"image_url" must be a public address')
      : fail(422, 'image_download_failed', e.code === 'ETIMEDOUT' ? 'Downloading "image_url" took too long' : `Could not download "image_url" (${e.code ?? e.message})`)));
  });
}

export interface ImageInput { image_id?: unknown; image_url?: unknown; image?: unknown; filename?: unknown; file?: { buffer: Buffer; originalname?: string } }
export interface StoredImage { id: number; filename: string; mimetype: string; size_bytes: number; reused: boolean }

@Injectable()
export class ApiMediaService {
  private readonly log = new Logger('ApiMedia');
  constructor(private readonly db: Db) {}

  /** Whether the request carries an image at all. */
  static has(b: ImageInput) {
    return !!b.file || [b.image_id, b.image_url, b.image].some((v) => v !== undefined && v !== null && String(v).trim() !== '');
  }

  /** Resolves whichever image field was sent into a stored media row. */
  async resolve(b: ImageInput): Promise<StoredImage> {
    const given = [b.file, b.image_id, b.image_url, b.image].filter((v) => v !== undefined && v !== null && String(v).trim() !== '');
    if (given.length > 1) throw fail(400, 'invalid_image', 'Send only one of: an uploaded file, "image_id", "image_url" or "image"');
    if (b.image_id !== undefined && b.image_id !== null && String(b.image_id).trim() !== '') {
      const id = Number(b.image_id);
      const m = Number.isInteger(id) && id > 0
        ? await this.db.one<{ id: number; filename: string; mimetype: string; size_bytes: number }>('select id, filename, mimetype, size_bytes from media where id=$1', [id])
        : null;
      if (!m) throw fail(404, 'image_not_found', `No image with id ${String(b.image_id)} — upload it again with POST /api/v1/media`);
      if (!m.mimetype.startsWith('image/')) throw fail(415, 'unsupported_image_type', `File ${m.id} is not an image`);
      return { ...m, reused: true };
    }
    const name = String(b.filename ?? b.file?.originalname ?? '').trim();
    const buf = b.file ? b.file.buffer : b.image_url ? await download(String(b.image_url).trim()) : decodeBase64(String(b.image));
    return this.store(buf, name || (b.image_url ? decodeURIComponent(new URL(String(b.image_url)).pathname.split('/').pop() ?? '') : ''));
  }

  async store(buf: Buffer, name: string): Promise<StoredImage> {
    if (!buf.length) throw fail(400, 'invalid_image', 'The image is empty');
    if (buf.length > MAX_IMAGE_BYTES) throw fail(413, 'image_too_large', `Images can be at most ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
    const mimetype = sniffImage(buf);
    if (!mimetype) throw fail(415, 'unsupported_image_type', 'Only JPG, PNG and WEBP images can be sent');
    const sha = createHash('sha256').update(buf).digest('hex');
    const same = await this.db.one<StoredImage>(`select id, filename, mimetype, size_bytes from media where sha256=$1 and source='api' order by id limit 1`, [sha]);
    if (same) return { ...same, reused: true };

    mkdirSync(mediaDir(), { recursive: true });
    const path = `api-${randomUUID()}${EXT[mimetype]}`;
    writeFileSync(join(mediaDir(), path), buf);
    const filename = (name.replace(/[^\w.\- ()]/g, '_').slice(0, 120) || 'image').replace(/(\.\w+)?$/, (e) => e || EXT[mimetype]);
    const row = await this.db.one<StoredImage>(
      `insert into media(filename, mimetype, size_bytes, path, sha256, source) values ($1,$2,$3,$4,$5,'api') returning id, filename, mimetype, size_bytes`,
      [filename, mimetype, buf.length, path, sha]);
    return { ...row!, reused: false };
  }

  /** API images unused for 30 days are deleted (the message history keeps its text). */
  @Interval(6 * 60 * 60_000)
  async cleanup() {
    const gone = await this.db.query<{ path: string }>(
      `delete from media m where m.source='api' and m.created_at < now() - make_interval(days => $1)
         and not exists (select 1 from messages x where x.media_id=m.id and (x.created_at > now() - make_interval(days => $1) or x.status in ('queued','sending')))
       returning path`, [KEEP_DAYS]);
    for (const g of gone) { try { unlinkSync(join(mediaDir(), g.path)); } catch { /* already gone */ } }
    if (gone.length) this.log.log(`Removed ${gone.length} API images unused for ${KEEP_DAYS} days`);
  }
}
