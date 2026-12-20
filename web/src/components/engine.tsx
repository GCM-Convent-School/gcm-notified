import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { Badge, useToast } from './ui';

export type Use = 'marks_daily' | 'marks_weekly' | 'marks_batch' | 'marks_manual' | 'fees' | 'birthday';
export type Engine = 'waha' | 'meta';
export const USE_LABEL: Record<Use, string> = {
  marks_daily: '📊 Daily Marks Report', marks_weekly: '🗓 Weekly Marks Report', marks_batch: '🧩 Batch marks summaries', marks_manual: '📝 Marks (manual)', fees: '💰 Fee reminders (scheduled & manual)', birthday: '🎂 Birthday wishes',
};
export const TEMPLATE_FOR: Record<Use, string> = {
  marks_daily: 'gcm_marks_update', marks_manual: 'gcm_marks_update', marks_weekly: 'gcm_marks_weekly', marks_batch: 'gcm_marks_summary', fees: 'gcm_fee_reminder', birthday: 'gcm_birthday_wish',
};

export interface MetaConfig {
  phoneNumberId: string; wabaId: string; apiVersion: string; perSecond: number; hasToken: boolean; tokenEnds: string; hasAppSecret: boolean;
  verifyToken: string; webhookUrl: string; ready: boolean; engines: Record<Use, Engine>; sendingEnabled: boolean;
  numbers: MetaNumber[];
}
export interface MetaNumber {
  phone_number_id: string; display_phone: string | null; verified_name: string | null; quality: string | null; status: string | null;
  name_status: string | null; test_number: boolean; seen_in_account: boolean; sends: boolean;
}
export interface MetaTemplate {
  name: string; language: string; category: 'UTILITY' | 'MARKETING'; body: string; footer: string; note: string;
  params: { n: number; expr: string; example: string }[]; uses: string[];
  status: string; metaCategory: string | null; reason: string | null; checkedAt: string | null;
}

// One shared copy for every switch on the page, so flipping one updates the others
let cache: { config: MetaConfig; templates: MetaTemplate[] } | null = null;
const subs = new Set<(c: typeof cache) => void>();
const publish = (c: typeof cache) => { cache = c; subs.forEach((f) => f(c)); };
export async function loadMeta() {
  const [config, templates] = await Promise.all([api.get<MetaConfig>('/meta'), api.get<MetaTemplate[]>('/meta/templates')]);
  publish({ config, templates });
  return cache!;
}
export const setMetaCache = (p: Partial<NonNullable<typeof cache>>) => cache && publish({ ...cache, ...p });

export function useMeta() {
  const [c, setC] = useState(cache);
  useEffect(() => {
    subs.add(setC);
    if (!cache) loadMeta().catch(() => undefined);
    return () => { subs.delete(setC); };
  }, []);
  return c;
}

export const STATUS_TONE: Record<string, string> = { APPROVED: 'green', PENDING: 'amber', IN_APPEAL: 'amber', REJECTED: 'red', PAUSED: 'red', DISABLED: 'red', NOT_SUBMITTED: 'slate' };
export const statusText = (s: string) => (s === 'NOT_SUBMITTED' ? 'not submitted' : s.toLowerCase().replace('_', ' '));

/** Why the Meta engine can't be picked for this notification yet, or null if it can. */
function blocker(c: NonNullable<typeof cache>, use: Use): string | null {
  if (!c.config.ready) return 'Set up the Meta Cloud API first (Settings → Meta Cloud API)';
  const t = c.templates.find((x) => x.name === TEMPLATE_FOR[use]);
  if (t?.status !== 'APPROVED') return `Template "${TEMPLATE_FOR[use]}" is ${statusText(t?.status ?? 'NOT_SUBMITTED')} — Meta must approve it first`;
  return null;
}

/** WAHA ⇄ Meta Cloud API for one notification. */
export function EngineSwitch({ use, label }: { use: Use; label?: string }) {
  const c = useMeta();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  if (!c) return null;
  const cur = c.config.engines[use] ?? 'waha';
  const why = blocker(c, use);
  const pick = async (e: Engine) => {
    if (e === cur) return;
    if (e === 'meta' && why) return toast(why, 'error');
    setBusy(true);
    try {
      const config = await api.put<MetaConfig>('/meta/engine', { use, engine: e });
      setMetaCache({ config });
      toast(`${USE_LABEL[use].replace(/^\S+\s/, '')} now sends with ${e === 'meta' ? 'the Meta Cloud API' : 'WAHA'}`);
    } catch (err) { toast((err as Error).message, 'error'); } finally { setBusy(false); }
  };
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      {label !== undefined && <span className="min-w-0 flex-1 text-slate-700">{label}</span>}
      <span className="text-xs text-slate-500">Send with</span>
      <div className="flex gap-0.5 rounded-lg bg-slate-100 p-0.5" role="radiogroup" aria-label="Sending engine">
        {([['waha', '📱 WAHA'], ['meta', '☁️ Meta Cloud API']] as const).map(([k, l]) => (
          <button key={k} type="button" role="radio" aria-checked={cur === k} disabled={busy} onClick={() => pick(k)}
            title={k === 'meta' && why ? why : undefined}
            className={`rounded-md px-2.5 py-1 text-xs ${cur === k ? 'bg-white font-semibold text-slate-900 shadow-sm' : k === 'meta' && why ? 'text-slate-400' : 'text-slate-600 hover:text-slate-900'}`}>{l}</button>))}
      </div>
      {cur === 'meta' && <span className="text-xs text-slate-500">template <code>{TEMPLATE_FOR[use]}</code></span>}
    </div>
  );
}

/** Every Special notification's engine in one place. */
export function EnginesCard({ showLink = true }: { showLink?: boolean }) {
  const c = useMeta();
  if (!c) return null;
  const onMeta = (Object.keys(USE_LABEL) as Use[]).filter((u) => c.config.engines[u] === 'meta').length;
  return (
    <div className="card p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="text-base font-semibold text-slate-900">Sending engine</h2>
        <Badge tone={onMeta ? 'blue' : 'slate'}>{onMeta ? `${onMeta} on Meta Cloud API` : 'All on WAHA'}</Badge>
        {showLink && <Link to="/settings?tab=meta" className="ml-auto text-xs text-brand-700 hover:underline">Meta Cloud API setup & templates →</Link>}
      </div>
      <p className="mb-3 text-xs text-slate-500">
        <b>WAHA</b> sends your own message text from the school's connected numbers. <b>Meta Cloud API</b> sends the official template Meta approved,
        from the school's WhatsApp Business number — no ban risk, but the wording is fixed and Meta charges per message. Switch any time; messages already waiting keep their engine.
      </p>
      <div className="divide-y divide-slate-100">
        {(Object.keys(USE_LABEL) as Use[]).map((u) => <div key={u} className="py-2"><EngineSwitch use={u} label={USE_LABEL[u]} /></div>)}
      </div>
    </div>
  );
}
