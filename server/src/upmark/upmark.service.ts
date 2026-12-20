// UpMark: the school's marks app (teachers enter marks, the admin approves them). Its API engine (/v1) gives
// approved marks only, with averages, class ranks and comparisons. Notify reads it to send marks to parents.
// Docs: <UpMark>/api/docs. Read-only, except asking UpMark for a parent's link.

import { BadRequestException, Body, Controller, Get, Injectable, Logger, Post, Put } from '@nestjs/common';
import { Db } from '../db/db.service';

export const DEFAULT_UPMARK_URL = 'https://upmark.gcmconventschool.in';

export interface UmStudent { admission_no: string; roll_no?: string; class: string; section: string; name: string; active?: boolean }
export interface UmExam {
  exam_id: number; class: string; section: string; category: string; test: string; date: string; topic: string; max: number;
  subjects: string[]; teacher?: string; approved_at: string; scored: number; absent: number; avg_pct: number | null;
}
/** One approved mark: `status` is '' (scored), 'AB' (absent) or 'EX' (excused). */
export interface UmMark {
  exam_id: number; date: string; category: string; test: string; topic: string; subject: string;
  status: '' | 'AB' | 'EX'; score: number | null; max: number; pct: number | null; tag: string | null;
}
/** A student's line in a class summary: average for the period, class-wide rank and the change since the period before. */
export interface UmRanked {
  admission_no: string; name: string; class: string; section: string; avg_pct: number | null; tag: string | null;
  tests: number; absent_tests: number; rank: number | null; of: number | null; percentile: number | null;
  delta_pct: number | null; rank_delta: number | null;
}
export interface UmClassSummary { overall: { students_total: number; students_with_data: number; avg_pct: number | null }; students: UmRanked[] }
export interface UmSubject {
  subject: string; avg_pct: number | null; class_avg_pct?: number | null; tests: number; absent_tests: number;
  tag: string | null; best_pct?: number | null; rank: number | null; of: number | null;
}

export class UpmarkError extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const normAdm = (s: string | null | undefined) => String(s ?? '').trim().toUpperCase();

@Injectable()
export class UpmarkService {
  private readonly log = new Logger('UpMark');
  private nextAt = 0;
  private gapMs = 550;                                   // ~110 calls a minute until UpMark tells us the key's limit
  private roster: { at: number; list: UmStudent[] } | null = null;

  constructor(private readonly db: Db) {}

  /** Where UpMark is and the key: saved in Settings → UpMark, or UPMARK_URL / UPMARK_API_KEY. */
  async config(): Promise<{ url: string; key: string; fromEnv: boolean }> {
    const row = await this.db.one<{ url: string; api_key: string }>('select url, api_key from upmark_config where id=1');
    const url = (row?.url || process.env.UPMARK_URL || DEFAULT_UPMARK_URL).trim().replace(/\/+$/, '');
    const key = row?.api_key || process.env.UPMARK_API_KEY || '';
    return { url, key, fromEnv: !row?.api_key && !!process.env.UPMARK_API_KEY };
  }

  async ready() { return !!(await this.config()).key; }

  /**
   * One call, paced to the key's per-minute limit (read from UpMark's X-RateLimit headers), with retries
   * on "too many calls" and on UpMark being briefly down.
   */
  private async call<T>(method: 'GET' | 'POST', path: string, query?: Record<string, unknown>, body?: unknown): Promise<{ data: T; meta: Record<string, any> }> {
    const { url, key } = await this.config();
    if (!key) throw new BadRequestException('UpMark is not connected yet: add its API key in Settings → UpMark.');
    const qs = query ? new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [k, String(v)])).toString() : '';
    for (let attempt = 0; ; attempt++) {
      const wait = this.nextAt - Date.now();
      if (wait > 0) await sleep(wait);
      this.nextAt = Date.now() + this.gapMs;
      let res: Response;
      try {
        res = await fetch(`${url}${path}${qs ? `?${qs}` : ''}`, {
          method, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000),
          headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        });
      } catch (e) {
        if (attempt < 2) { await sleep(2000 * (attempt + 1)); continue; }
        throw new UpmarkError(`UpMark did not answer (${(e as Error).message})`);
      }
      const limit = Number(res.headers.get('x-ratelimit-limit'));
      if (limit > 0) this.gapMs = Math.ceil(60_000 / limit * 1.1);
      if (res.status === 429 && attempt < 6) { await sleep((Number(res.headers.get('retry-after')) || 15) * 1000); continue; }
      if (res.status >= 500 && attempt < 2) { await sleep(3000 * (attempt + 1)); continue; }
      const text = await res.text();
      let j: any = {};
      try { j = JSON.parse(text); } catch { /* not JSON */ }
      if (!res.ok) {
        const msg = typeof j.error === 'string' ? j.error : j.error?.message ?? text.slice(0, 200);
        throw new UpmarkError(res.status === 401 ? 'UpMark refused the API key — check it in Settings → UpMark.' : `UpMark: ${msg || `HTTP ${res.status}`}`);
      }
      return { data: j.data as T, meta: j.meta ?? {} };
    }
  }

  /** Every page of a list endpoint. */
  private async all<T>(path: string, list: string, query: Record<string, unknown> = {}): Promise<{ items: T[]; first: any }> {
    const items: T[] = [];
    let cursor = '', first: any = null;
    for (let page = 0; page < 200; page++) {
      const { data, meta } = await this.call<any>('GET', path, { ...query, limit: 500, cursor });
      first ??= data;
      items.push(...((data?.[list] ?? []) as T[]));
      cursor = meta.next_cursor ?? '';
      if (!cursor) break;
    }
    return { items, first };
  }

  whoami() { return this.call<{ key: string; scopes: string[]; classes: string[] | null; rate_per_min: number }>('GET', '/v1/whoami').then((r) => r.data); }

  /** Active students (kept 10 minutes: a batch run asks once). */
  async students(): Promise<UmStudent[]> {
    if (this.roster && Date.now() - this.roster.at < 600_000) return this.roster.list;
    const { items } = await this.all<UmStudent>('/v1/students', 'students');
    this.roster = { at: Date.now(), list: items };
    return items;
  }

  /** Approved tests, oldest approval first. */
  async exams(q: { approved_since?: string; from?: string; to?: string; class?: string } = {}): Promise<UmExam[]> {
    return (await this.all<UmExam>('/v1/exams', 'exams', q)).items;
  }

  /** The class for these dates: every student's average, class-wide rank and the change since the period before. */
  async classSummary(cls: string, from: string, to: string): Promise<UmClassSummary> {
    const { items, first } = await this.all<UmRanked>(`/v1/classes/${encodeURIComponent(cls)}/summary`, 'students', { from, to, include: 'students', fields: 'overall,students' });
    return { overall: first?.overall ?? { students_total: 0, students_with_data: 0, avg_pct: null }, students: items };
  }

  /** One student's subjects for these dates, each with its class-wide rank. */
  async subjects(adm: string, from: string, to: string): Promise<UmSubject[]> {
    const { data } = await this.call<{ subjects: UmSubject[] }>('GET', `/v1/students/${encodeURIComponent(adm)}/summary`, { from, to, compare: 'none', fields: 'subjects' });
    return data?.subjects ?? [];
  }

  /** One student's approved marks for these dates. */
  async marks(adm: string, from: string, to: string): Promise<UmMark[]> {
    return (await this.all<UmMark>(`/v1/students/${encodeURIComponent(adm)}/marks`, 'marks', { from, to })).items;
  }

  /** UpMark's link that opens this child's weekly report for the parent. */
  async link(adm: string): Promise<string> {
    const { data } = await this.call<{ url: string }>('POST', '/v1/links', undefined, { admission_no: adm });
    if (!data?.url) throw new UpmarkError('UpMark gave no link');
    return data.url;
  }

  async status() {
    const c = await this.config();
    return { url: c.url, hasKey: !!c.key, keyEnds: c.key ? c.key.slice(-4) : '', fromEnv: c.fromEnv };
  }

  async save(b: { url?: string; apiKey?: string }) {
    const url = b.url === undefined ? null : String(b.url).trim().replace(/\/+$/, '');
    if (url && !/^https?:\/\/[^\s/]+/.test(url)) throw new BadRequestException('The UpMark address should look like https://upmark.example.school');
    const key = b.apiKey === undefined ? null : String(b.apiKey).trim();
    if (key && !/^upk_[A-Za-z0-9_]{8,}$/.test(key)) throw new BadRequestException('That does not look like an UpMark API key (it starts with upk_)');
    await this.db.query(`update upmark_config set url=coalesce($1, url), api_key=coalesce($2, api_key), updated_at=now() where id=1`, [url, key]);
    this.roster = null;
    await this.db.event('settings', key ? `UpMark API key saved (…${key.slice(-4)})` : 'UpMark settings saved');
    return this.status();
  }
}

@Controller('upmark')
export class UpmarkController {
  constructor(private readonly svc: UpmarkService) {}
  @Get() status() { return this.svc.status(); }
  @Put() save(@Body() b: { url?: string; apiKey?: string }) { return this.svc.save(b ?? {}); }

  /** Checks the key: what it may read, and how many active students UpMark has. */
  @Post('test') async test() {
    try {
      const who = await this.svc.whoami();
      const students = who.scopes.includes('students:read') ? (await this.svc.students()).length : null;
      const need = ['marks:read', 'analytics:read', 'students:read', 'links:create'].filter((s) => !who.scopes.includes(s));
      return { ok: !need.length, key: who.key, scopes: who.scopes, classes: who.classes, ratePerMin: who.rate_per_min, students, missing: need };
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }
}
