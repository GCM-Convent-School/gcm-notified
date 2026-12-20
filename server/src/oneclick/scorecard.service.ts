// The "View score card" link in marks messages: PUBLIC_URL/s/<code>, one random code per student.
//
// Opening it sends the parent on to the child's report in UpMark (the school's marks app). The WhatsApp
// template's button always points here, so UpMark can change its own links without a new Meta template.

import { Controller, Get, Injectable, Logger, Param, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public } from '../auth/auth';
import { Db } from '../db/db.service';
import { UpmarkService } from '../upmark/upmark.service';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** A small page for when the link can't be followed. */
export function messagePage(title: string, text: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title>
<style>body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f4f6f5;color:#18231d}
main{max-width:520px;margin:0 auto;padding:28px 18px}.b{font-weight:600;color:#166534}h1{font-size:19px;margin:18px 0 6px}p{color:#4b5a52;line-height:1.5}</style>
</head><body><main><div class="b">GCM Convent School</div><h1>${esc(title)}</h1><p>${esc(text)}</p></main></body></html>`;
}

const NOT_FOUND = { status: 404, html: messagePage('Score card not found', 'This link is not valid any more. Please use the link in the latest marks message from the school.') };

@Injectable()
export class ScorecardService {
  private readonly log = new Logger('Scorecard');
  private readonly hits = new Map<string, { n: number; reset: number }>();

  constructor(private readonly db: Db, private readonly upmark: UpmarkService) {}

  /** At most 60 opens per address per 10 minutes: plenty for a family, a wall for anyone guessing codes. */
  limited(ip: string): boolean {
    const now = Date.now();
    const h = this.hits.get(ip);
    if (!h || h.reset < now) {
      if (this.hits.size > 5000) this.hits.clear();
      this.hits.set(ip, { n: 1, reset: now + 600_000 });
      return false;
    }
    return ++h.n > 60;
  }

  /** Where the code leads: UpMark's link for that child (asked for once, then kept), or a page saying why not. */
  async target(token: string): Promise<{ url: string } | { status: number; html: string }> {
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return NOT_FOUND;
    const row = await this.db.one<{ student_id: number; admission_no: string; active: boolean; upmark_url: string | null }>(
      `select l.student_id, s.admission_no, s.active, l.upmark_url from scorecard_links l join students s on s.id = l.student_id where l.token = $1`, [token]);
    if (!row || !row.active) return NOT_FOUND;
    await this.db.query(`update scorecard_links set opens = opens + 1, last_opened_at = now() where token = $1`, [token]);
    if (row.upmark_url) return { url: row.upmark_url };
    try {
      const url = await this.upmark.link(row.admission_no);
      if (!/^https?:\/\//.test(url)) throw new Error('UpMark gave an unusable link');
      await this.db.query(`update scorecard_links set upmark_url = $2 where student_id = $1`, [row.student_id, url]);
      return { url };
    } catch (e) {
      this.log.warn(`Score card link not made: ${(e as Error).message}`);
      return { status: 503, html: messagePage('Score card unavailable', "The school's marks app can't be reached right now. Please try again in a few minutes.") };
    }
  }
}

/** GET /s/<code> — outside /api, no login (see main.ts). */
@Public()
@Controller('s')
export class ScorecardController {
  constructor(private readonly svc: ScorecardService) {}

  @Get(':token')
  async open(@Param('token') token: string, @Req() req: Request, @Res() res: Response) {
    res.set({ 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
    if (this.svc.limited(req.ip ?? '')) {
      return res.status(429).type('html').send(messagePage('Too many requests', 'Please wait a few minutes and open the link again.'));
    }
    const t = await this.svc.target(token);
    if ('url' in t) return res.redirect(302, t.url);
    return res.status(t.status).type('html').send(t.html);
  }
}
