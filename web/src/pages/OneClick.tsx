import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, fmtDate } from '../api';
import { Badge, Card, Empty, ErrorNote, Field, PageHeader, Stat, statusLabel, statusTone, useLoad, useToast } from '../components/ui';
import { Phone, RevealAll, WaMark } from '../components/phone';
import { SCHOOL_LABEL } from '../components/rules';
import { ListPicker } from './CampaignEditor';
import type { GroupNode } from './Contacts';
import { MarksPick, MarksPicker, MarksRankSettings } from './MarksReport';
import { BatchSchedules } from './BatchSchedules';
import { EnginesCard, EngineSwitch, MetaTemplate, setMetaCache, STATUS_TONE, statusText, useMeta, type Use } from '../components/engine';
import { FeesReminders } from './FeesReport';
import { BirthdayManual, BirthdayWishes } from './Birthdays';

type Kind = 'marks' | 'fees' | 'birthday';
interface Row {
  id: number; name: string; admission_no: string; class: string | null; section: string | null; summary: string;
  to: { relation: string; phone: string; optedOut: boolean; wa: boolean | null }[];
  status: 'ready' | 'no_number' | 'not_on_whatsapp' | 'opted_out';
  lastSent: { at: string; summary: string } | null; selected: boolean;
}
interface Fetched {
  fetchId: string; kind: Kind; label: string; fetchedAt: string; rows: Row[]; notInApp: number; total: string | null; alreadySent: number;
  type: { key: string; name: string; icon: string; school: keyof typeof SCHOOL_LABEL }; template: string;
}

const KINDS: Record<Kind, { icon: string; title: string; text: string; vars: [string, string][] }> = {
  marks: {
    icon: '📝', title: 'Assessment marks', text: 'Both parents get subject-wise marks with ranks, the class rank and how it moved, the monthly average and a link to the full score card.',
    vars: [['marks', 'Subject-wise marks'], ['total', 'Total'], ['max', 'Out of'], ['percent', '%'], ['rank_line', 'Class rank + movement'], ['monthly_line', 'Monthly average'], ['scorecard_link', 'Score card link'], ['period', 'Period'], ['student_name', 'Student'], ['class', 'Class'], ['section', 'Section'], ['parent_name', 'Parent']],
  },
  fees: {
    icon: '💰', title: 'Pending fees', text: "The father gets what's still outstanding for his child, straight from Frappe — weekly or every few days.",
    vars: [['amount', 'Amount due'], ['fee_list', 'Fee list'], ['due_date', 'Earliest due date'], ['fee_count', 'No. of fees'], ['student_name', 'Student'], ['class', 'Class'], ['section', 'Section'], ['parent_name', 'Parent']],
  },
  birthday: {
    icon: '🎂', title: 'Birthdays', text: "Both parents get a warm wish on their child's birthday, just after midnight — five messages rotate so no two parents see the same words.",
    vars: [],
  },
};
const STATUS: Record<Row['status'], [string, string]> = {
  ready: ['Ready', 'green'], no_number: ['No number', 'red'], not_on_whatsapp: ['Not on WhatsApp', 'red'], opted_out: ['Replied STOP', 'amber'],
};

type Tab = 'auto' | 'manual';
type View = 'types' | 'engines' | 'history';
interface HistoryRow {
  row: 'campaign' | 'run'; id: number; campaign_id: number | null; name: string; status: string; kind: Kind; auto: boolean; engine: 'waha' | 'meta' | null;
  total: number; sent: number; delivered: number; read: number; failed: number; created_at: string;
}
interface RunsPage {
  rows: HistoryRow[]; limit: number; offset: number;
  stats: { runs: number; campaigns: number; total: number; sent: number; delivered: number; read: number; failed: number };
}
const AUTO: Record<Kind, { title: string; status: string }> = {
  marks: { title: 'Batch schedules', status: '/oneclick/schedules/status' },
  fees: { title: 'Fee reminders', status: '/oneclick/fees-report' },
  birthday: { title: 'Birthday wishes', status: '/oneclick/birthdays' },
};
/** The engine switches that belong to each type (marks has four: daily, weekly, batch, manual). */
const USES_OF: Record<Kind, Use[]> = { marks: ['marks_batch', 'marks_manual'], fees: ['fees'], birthday: ['birthday'] };
const VIEWS: [View, string][] = [['types', '🗂 Notification types'], ['engines', '⚙️ Sending engines'], ['history', '🕘 History']];
const tabClass = (on: boolean) => `-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm ${on ? 'border-brand-700 font-medium text-brand-800' : 'border-transparent text-slate-500 hover:text-slate-700'}`;

export default function OneClick() {
  const [params, setParams] = useSearchParams();
  const kind = (params.get('kind') as Kind | null) ?? null;
  const inKind = !!(kind && KINDS[kind]);
  const v = params.get('view');
  const view: View = inKind ? 'types' : v === 'engines' || v === 'history' ? v : 'types';
  const tab: Tab = params.get('tab') === 'manual' ? 'manual' : 'auto';
  const meta = useMeta();
  const onMeta = meta ? (Object.keys(meta.config.engines) as Use[]).filter((u) => meta.config.engines[u] === 'meta').length : 0;
  return (
    <>
      <PageHeader title="Special notifications" subtitle="Personalised messages to parents, filled in from the school system — automatically on a schedule, or by hand" />
      <div className="mb-5 flex gap-1 overflow-x-auto border-b border-slate-200">
        {VIEWS.map(([k, l]) => (
          <button key={k} onClick={() => setParams(k === 'types' ? {} : { view: k })} className={tabClass(view === k)}>
            {l}
            {k === 'types' && inKind && <span className="rounded-full bg-slate-100 px-1.5 text-[11px] text-slate-500">{KINDS[kind!].title}</span>}
            {k === 'engines' && meta && <span className="rounded-full bg-slate-100 px-1.5 text-[11px] text-slate-500">{onMeta ? `${onMeta} on Meta` : 'all WAHA'}</span>}
          </button>
        ))}
      </div>
      {view === 'types' && (inKind
        ? <KindView kind={kind!} tab={tab} onTab={(t) => setParams({ kind: kind!, tab: t })} onBack={() => setParams({})} />
        : <Types onPick={(k) => setParams({ kind: k })} />)}
      {view === 'engines' && <Engines />}
      {view === 'history' && <RunHistory />}
    </>
  );
}

// ---------- Tab 1: notification types ----------

function Types({ onPick }: { onPick: (k: Kind) => void }) {
  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-600">Each type runs by itself on its schedule, and can also be sent by hand. Open one to set it up or send it.</p>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {(Object.keys(KINDS) as Kind[]).map((k) => <KindCard key={k} kind={k} onPick={() => onPick(k)} />)}
      </div>
    </div>
  );
}

function KindCard({ kind, onPick }: { kind: Kind; onPick: () => void }) {
  const { data } = useLoad(() => api.get<{ settings: { enabled: boolean }; running: boolean; batches?: number; nextRuns?: string[]; nextRun?: { at: string } | null }>(AUTO[kind].status), [kind], 60_000);
  const meta = useMeta();
  const on = data?.settings.enabled;
  const next = data?.nextRuns?.[0] ?? data?.nextRun?.at;
  const engines = meta ? [...new Set(USES_OF[kind].map((u) => meta.config.engines[u] ?? 'waha'))] : [];
  return (
    <button onClick={onPick} className="card group p-5 text-left transition hover:border-brand-600 hover:shadow-md">
      <div className="flex items-start justify-between gap-3">
        <div className="text-3xl">{KINDS[kind].icon}</div>
        {data && <Badge tone={on ? 'green' : 'slate'}>{data.running ? 'Running…' : data.batches !== undefined ? (data.batches ? `${data.batches} batch${data.batches === 1 ? '' : 'es'} on` : 'No batch on') : on ? 'Automatic: on' : 'Automatic: off'}</Badge>}
      </div>
      <div className="mt-2 text-base font-semibold text-slate-900">{KINDS[kind].title}</div>
      <p className="mt-1 text-sm text-slate-600">{KINDS[kind].text}</p>
      <p className="mt-2 text-xs text-slate-500">
        {AUTO[kind].title}: {!data ? '…' : on ? (next ? `next ${fmtDate(next)}` : 'no run coming up') : 'off'}
      </p>
      {engines.length > 0 && (
        <p className="mt-0.5 text-xs text-slate-500">
          Sends with: {engines.length > 1 ? 'WAHA and Meta Cloud API (batch and manual differ)' : engines[0] === 'meta' ? '☁️ Meta Cloud API' : '📱 WAHA'}
        </p>
      )}
      <span className="mt-3 inline-block text-sm font-medium text-brand-700 group-hover:underline">Open — automatic & manual →</span>
    </button>
  );
}

function KindView({ kind, tab, onTab, onBack }: { kind: Kind; tab: Tab; onTab: (t: Tab) => void; onBack: () => void }) {
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <button className="text-sm text-brand-700 hover:underline" onClick={onBack}>← All types</button>
        <h2 className="text-lg font-semibold text-slate-900">{KINDS[kind].icon} {KINDS[kind].title}</h2>
        <span className="flex-1" />
        <div className="flex w-fit gap-1 rounded-xl bg-slate-100 p-1 text-sm">
          {([['auto', '⏱ Automatic (scheduled)'], ['manual', '✋ Manual']] as const).map(([k, l]) => (
            <button key={k} onClick={() => onTab(k)} className={`rounded-lg px-4 py-1.5 ${tab === k ? 'bg-white font-semibold text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'}`}>{l}</button>))}
        </div>
      </div>
      {tab === 'auto'
        ? (kind === 'marks' ? <><BatchSchedules /><MarksRankSettings /></> : kind === 'fees' ? <FeesReminders /> : <BirthdayWishes />)
        : kind === 'birthday' ? <BirthdayManual /> : <Flow key={kind} kind={kind} />}
      <RecentRuns kind={kind} />
    </div>
  );
}

/** The last few runs of one type, with a way into the full History tab. */
function RecentRuns({ kind }: { kind: Kind }) {
  const { data } = useLoad(() => api.get<RunsPage>(`/oneclick/runs?type=${kind}&limit=5`), [kind], 30_000);
  return (
    <Card title="Recent runs" actions={<Link to={`/notify?view=history&type=${kind}`} className="text-xs text-brand-700 hover:underline">All {KINDS[kind].title.toLowerCase()} runs →</Link>}>
      {data?.rows.length ? <RunsTable rows={data.rows} showKind={false} /> : <p className="text-sm text-slate-500">{data ? 'Nothing has run yet.' : 'Loading…'}</p>}
    </Card>
  );
}

// ---------- Tab 2: sending engines ----------

function Engines() {
  return (
    <div className="space-y-5">
      <EnginesCard />
      <div className="grid gap-5 lg:grid-cols-2">
        <WahaStatus />
        <MetaStatus />
      </div>
    </div>
  );
}

interface WahaNumber { id: number; label: string; phone: string | null; status: string; paused: boolean; pause_reason: string | null; sent_today: number; effective_cap: number }

function WahaStatus() {
  const { data } = useLoad(() => api.get<WahaNumber[]>('/numbers'), [], 30_000);
  const working = (data ?? []).filter((n) => n.status === 'WORKING' && !n.paused).length;
  return (
    <Card title="📱 WAHA — the school's linked phones" actions={<Link to="/numbers" className="text-xs text-brand-700 hover:underline">Manage numbers →</Link>}>
      {!data ? <p className="text-sm text-slate-500">Loading…</p> : !data.length ? <p className="text-sm text-slate-500">No phone linked yet — add one under Numbers.</p> : (
        <>
          <p className="mb-2 text-xs text-slate-500">{working} of {data.length} ready to send. Messages spread across the ready phones, within each phone's daily limit.</p>
          <div className="divide-y divide-slate-100">
            {data.map((n) => (
              <div key={n.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
                <span className="min-w-0 flex-1 truncate font-medium text-slate-800">{n.label} <span className="font-normal text-slate-500"><Phone value={n.phone} /></span></span>
                <span className="text-xs tabular-nums text-slate-500">{n.sent_today}/{n.effective_cap} today</span>
                {n.paused ? <Badge tone="amber">paused</Badge> : <Badge tone={n.status === 'WORKING' ? 'green' : 'red'}>{n.status === 'WORKING' ? 'connected' : n.status.toLowerCase().replace(/_/g, ' ')}</Badge>}
              </div>
            ))}
          </div>
        </>
      )}
    </Card>
  );
}

function MetaStatus() {
  const meta = useMeta();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const check = async () => {
    setBusy(true);
    try { const templates = await api.post<MetaTemplate[]>('/meta/templates/sync'); setMetaCache({ templates }); toast('Template status updated from Meta'); }
    catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  };
  if (!meta) return <Card title="☁️ Meta Cloud API"><p className="text-sm text-slate-500">Loading…</p></Card>;
  const c = meta.config;
  const sender = c.numbers.find((n) => n.sends);
  const approved = meta.templates.filter((t) => t.status === 'APPROVED').length;
  return (
    <Card title="☁️ Meta Cloud API" actions={<Link to="/settings?tab=meta" className="text-xs text-brand-700 hover:underline">Setup & templates →</Link>}>
      <div className="mb-3 space-y-1 text-sm">
        <div className="flex items-center gap-2"><span className="w-40 text-slate-500">Connection</span><Badge tone={c.ready ? 'green' : 'amber'}>{c.ready ? 'set up' : 'not set up'}</Badge></div>
        <div className="flex items-center gap-2"><span className="w-40 text-slate-500">Sends from</span><span className="text-slate-800">{sender ? <>{sender.display_phone ?? sender.phone_number_id}{sender.verified_name && <span className="text-slate-500"> · {sender.verified_name}</span>}</> : '—'}</span></div>
        <div className="flex items-center gap-2"><span className="w-40 text-slate-500">Replies & delivery ticks</span>
          <Badge tone={c.hasAppSecret ? 'green' : 'amber'}>{c.hasAppSecret ? 'received' : 'off — save the app secret'}</Badge></div>
        <div className="flex items-center gap-2"><span className="w-40 text-slate-500">Templates approved</span><span className="text-slate-800">{approved} of {meta.templates.length}</span></div>
      </div>
      <div className="overflow-x-auto"><table className="table">
        <thead><tr><th>Template</th><th>Used for</th><th>Status</th></tr></thead>
        <tbody>{meta.templates.map((t) => (
          <tr key={`${t.name}-${t.language}`}>
            <td className="font-mono text-xs">{t.name}</td>
            <td className="text-xs text-slate-600">{t.uses.length ? t.uses.join(', ') : 'Inbox replies'}</td>
            <td className="whitespace-nowrap">
              <Badge tone={STATUS_TONE[t.status] ?? 'slate'}>{statusText(t.status)}</Badge>
              {t.metaCategory && t.metaCategory !== t.category && <div className="mt-0.5 text-[11px] text-amber-700">Meta filed it as {t.metaCategory.toLowerCase()}</div>}
              {t.reason && <div className="mt-0.5 text-[11px] text-red-600">{t.reason}</div>}
            </td>
          </tr>))}</tbody>
      </table></div>
      <div className="mt-3 flex justify-end"><button className="btn-secondary px-3 py-1 text-xs" disabled={busy || !c.ready} onClick={check}>{busy ? 'Checking…' : '↻ Check status'}</button></div>
    </Card>
  );
}

// ---------- Tab 3: history ----------

const PAGE = 25;

/** Every run, scheduled or by hand, newest first — filterable, a page at a time, with totals for what matches. */
function RunHistory() {
  const [params, setParams] = useSearchParams();
  const f = { type: params.get('type') ?? '', how: params.get('how') ?? '', engine: params.get('engine') ?? '', result: params.get('result') ?? '', q: params.get('q') ?? '' };
  const page = Math.max(0, Number(params.get('page')) || 0);
  const set = (patch: Partial<Record<keyof typeof f | 'page', string>>) => {
    const next = new URLSearchParams(params);
    next.set('view', 'history');
    for (const [k, v] of Object.entries(patch)) { if (v) next.set(k, v); else next.delete(k); }
    if (!('page' in patch)) next.delete('page');
    setParams(next, { replace: true });
  };
  const [search, setSearch] = useState(f.q);
  useEffect(() => { const t = setTimeout(() => { if (search.trim() !== f.q) set({ q: search.trim() }); }, 350); return () => clearTimeout(t); }, [search]);
  const qs = new URLSearchParams({ type: f.type, how: f.how, engine: f.engine, result: f.result, search: f.q, limit: String(PAGE), offset: String(page * PAGE) }).toString();
  const { data, error } = useLoad(() => api.get<RunsPage>(`/oneclick/runs?${qs}`), [qs], 30_000);
  const s = data?.stats;
  const filtered = !!(f.type || f.how || f.engine || f.result || f.q);
  const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : '—');
  return (
    <div className="space-y-4">
      <div className="card flex flex-wrap items-end gap-3 p-3">
        <Field label="Type">
          <select className="input w-40" value={f.type} onChange={(e) => set({ type: e.target.value })}>
            <option value="">All types</option>
            {(Object.keys(KINDS) as Kind[]).map((k) => <option key={k} value={k}>{KINDS[k].icon} {KINDS[k].title}</option>)}
          </select>
        </Field>
        <Field label="How">
          <select className="input w-32" value={f.how} onChange={(e) => set({ how: e.target.value })}>
            <option value="">Any</option><option value="auto">Automatic</option><option value="manual">Manual</option>
          </select>
        </Field>
        <Field label="Engine">
          <select className="input w-36" value={f.engine} onChange={(e) => set({ engine: e.target.value })}>
            <option value="">Any</option><option value="waha">📱 WAHA</option><option value="meta">☁️ Meta Cloud API</option>
          </select>
        </Field>
        <Field label="Result">
          <select className="input w-36" value={f.result} onChange={(e) => set({ result: e.target.value })}>
            <option value="">Any</option><option value="sent">Messages sent</option><option value="failed">Had failures</option><option value="empty">Nothing to send</option>
          </select>
        </Field>
        <Field label="Search">
          <input className="input w-48" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Run name, e.g. 10TH A" />
        </Field>
        {filtered && <button className="btn-ghost mb-0.5 text-xs" onClick={() => { setSearch(''); setParams({ view: 'history' }, { replace: true }); }}>Clear filters</button>}
      </div>

      <ErrorNote error={error} />
      {s && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
          <Stat label="Runs" value={s.runs.toLocaleString('en-IN')} hint={`${s.campaigns.toLocaleString('en-IN')} sent messages`} />
          <Stat label="Messages sent" value={s.sent.toLocaleString('en-IN')} hint={`of ${s.total.toLocaleString('en-IN')} queued`} />
          <Stat label="Delivered" value={s.delivered.toLocaleString('en-IN')} hint={`${pct(s.delivered, s.sent)} of sent`} />
          <Stat label="Read" value={s.read.toLocaleString('en-IN')} hint={`${pct(s.read, s.sent)} of sent`} />
          <Stat label="Failed" value={s.failed.toLocaleString('en-IN')} tone={s.failed ? 'red' : undefined} hint={s.failed ? 'open a run to see why' : 'none'} />
        </div>
      )}

      <Card>
        {!data ? <p className="text-sm text-slate-500">Loading…</p> : data.rows.length ? (
          <>
            <RunsTable rows={data.rows} showKind />
            <div className="mt-3 flex items-center gap-2 text-xs text-slate-500">
              <span>{data.offset + 1}–{data.offset + data.rows.length} of {s!.runs.toLocaleString('en-IN')}</span>
              <span className="flex-1" />
              <button className="btn-secondary px-3 py-1 text-xs" disabled={page === 0} onClick={() => set({ page: String(page - 1) })}>← Newer</button>
              <button className="btn-secondary px-3 py-1 text-xs" disabled={data.offset + data.rows.length >= s!.runs} onClick={() => set({ page: String(page + 1) })}>Older →</button>
            </div>
          </>
        ) : <p className="text-sm text-slate-500">{filtered ? 'No runs match these filters.' : 'Nothing has run yet.'}</p>}
      </Card>
    </div>
  );
}

function RunsTable({ rows, showKind }: { rows: HistoryRow[]; showKind: boolean }) {
  return (
    <div className="overflow-x-auto">
      <table className="table">
        <thead><tr>
          <th>When</th><th>Run</th><th>Status</th>
          <th className="text-right">Sent</th><th className="text-right">Delivered</th><th className="text-right">Read</th><th className="text-right">Failed</th>
        </tr></thead>
        <tbody>{rows.map((h) => (
          <tr key={`${h.row}-${h.id}`}>
            <td className="whitespace-nowrap text-xs text-slate-500">{fmtDate(h.created_at)}</td>
            <td className="min-w-56">
              {h.campaign_id ? <Link to={`/campaigns/${h.campaign_id}`} className="font-medium text-brand-700 hover:underline">{h.name}</Link> : <span className="text-slate-700">{h.name}</span>}
              <div className="mt-0.5 text-[11px] text-slate-500">
                {showKind && <>{KINDS[h.kind]?.icon} {KINDS[h.kind]?.title ?? h.kind} · </>}
                <span className={h.auto ? 'text-violet-700' : 'text-blue-700'}>{h.auto ? 'Automatic' : 'Manual'}</span>
                {h.engine && <> · {h.engine === 'meta' ? '☁️ Meta Cloud API' : '📱 WAHA'}</>}
              </div>
            </td>
            <td><Badge tone={h.status === 'nothing to send' || h.status === 'no birthdays' ? 'slate' : statusTone(h.status)}>{h.status}</Badge></td>
            <td className="whitespace-nowrap text-right tabular-nums">{h.campaign_id ? `${h.sent}/${h.total}` : '—'}</td>
            <td className="text-right tabular-nums">{h.campaign_id ? h.delivered : '—'}</td>
            <td className="text-right tabular-nums">{h.campaign_id ? h.read : '—'}</td>
            <td className={`text-right tabular-nums ${h.failed ? 'text-red-600' : ''}`}>{h.campaign_id ? h.failed : '—'}</td>
          </tr>))}</tbody>
      </table>
    </div>
  );
}

function StepHead({ n, title, done, children }: { n: number; title: string; done?: boolean; children?: React.ReactNode }) {
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2">
      <span className={`grid h-6 w-6 place-items-center rounded-full text-xs font-semibold ${done ? 'bg-emerald-600 text-white' : 'bg-brand-600 text-white'}`}>{done ? '✓' : n}</span>
      <h2 className="text-sm font-semibold text-slate-800">{title}</h2>
      <span className="flex-1" />
      {children}
    </div>
  );
}

function Flow({ kind }: { kind: Kind }) {
  const toast = useToast();
  const nav = useNavigate();
  const K = KINDS[kind];
  const { data: tree } = useLoad(() => api.get<GroupNode[]>('/groups'), []);
  const { data: rankSettings } = useLoad(() => (kind === 'marks' ? api.get<{ rules: { minEnteredPct: number } }>('/oneclick/marks-settings') : Promise.resolve(null)), [kind]);
  const { data: numbers } = useLoad(() => api.get<any[]>('/numbers'), []);
  const [pick, setPick] = useState<MarksPick | null>(null);
  const [groupIds, setGroupIds] = useState<number[]>([]);
  const [dueBy, setDueBy] = useState('');
  const [minAmount, setMinAmount] = useState('');
  const [data, setData] = useState<Fetched | null>(null);
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [q, setQ] = useState('');
  const [show, setShow] = useState<'all' | 'selected' | 'problems' | 'sent'>('all');
  const [focus, setFocus] = useState<number | null>(null);
  const [template, setTemplate] = useState('');
  const [saveTpl, setSaveTpl] = useState(false);
  const [preview, setPreview] = useState<{ to: string; text: string } | null>(null);
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  const [numberIds, setNumberIds] = useState<number[]>([]);
  const [sending, setSending] = useState(false);
  const text = useRef<HTMLTextAreaElement>(null);
  const meta = useMeta();
  const use = kind === 'marks' ? 'marks_manual' : 'fees';
  const onMeta = meta?.config.engines[use] === 'meta';

  useEffect(() => {
    if (numbers && !numberIds.length) setNumberIds(numbers.filter((n) => n.status === 'WORKING' && !n.paused && n.auto_use !== false).map((n) => n.id));
  }, [numbers]);

  const schoolTree = (tree ?? []).filter((g) => g.source === 'frappe');
  const fetchNow = async () => {
    setFetching(true); setFetchError(null);
    try {
      const r = await api.post<Fetched>('/oneclick/fetch', kind === 'marks'
        ? { kind, ...pick }
        : { kind, groupIds, dueBy: dueBy || null, minAmount: Number(minAmount) || 0 });
      setData(r);
      setSel(new Set(r.rows.filter((x) => x.selected).map((x) => x.id)));
      setFocus((r.rows.find((x) => x.selected) ?? r.rows.find((x) => x.status === 'ready') ?? r.rows[0])?.id ?? null);
      setTemplate((t) => t || r.template);
    } catch (e) { setFetchError((e as Error).message); setData(null); } finally { setFetching(false); }
  };

  // Live preview for the student in focus
  useEffect(() => {
    if (!data || focus === null || !template.trim()) { setPreview(null); return; }
    const t = setTimeout(() => {
      api.post('/oneclick/render', { fetchId: data.fetchId, studentId: focus, template })
        .then((r) => { setPreview(r); setPreviewErr(null); }).catch((e) => setPreviewErr((e as Error).message));
    }, 300);
    return () => clearTimeout(t);
  }, [data?.fetchId, focus, template, onMeta]);

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (data?.rows ?? []).filter((r) =>
      (!needle || `${r.name} ${r.admission_no} ${r.class} ${r.section}`.toLowerCase().includes(needle)) &&
      (show === 'all' || (show === 'selected' && sel.has(r.id)) || (show === 'problems' && r.status !== 'ready') || (show === 'sent' && r.lastSent)));
  }, [data, q, show, sel]);

  const counts = useMemo(() => {
    const all = data?.rows ?? [];
    return { all: all.length, ready: all.filter((r) => r.status === 'ready').length, problems: all.filter((r) => r.status !== 'ready').length, sent: all.filter((r) => r.lastSent).length };
  }, [data]);
  const toggle = (id: number) => setSel((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const insertVar = (v: string) => {
    const el = text.current; const tag = `{{${v}}}`;
    if (!el) return setTemplate((t) => t + tag);
    const [a, b] = [el.selectionStart, el.selectionEnd];
    setTemplate((t) => t.slice(0, a) + tag + t.slice(b));
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(a + tag.length, a + tag.length); });
  };
  const parentsCount = useMemo(() => (data?.rows ?? []).filter((r) => sel.has(r.id)).reduce((a, r) => a + r.to.filter((t) => !t.optedOut && t.wa !== false).length, 0), [data, sel]);

  const send = async () => {
    if (!data) return;
    if (!confirm(`Send "${data.label}" to ${parentsCount} parent number${parentsCount === 1 ? '' : 's'} (${sel.size} student${sel.size === 1 ? '' : 's'})?`)) return;
    setSending(true);
    try {
      const r = await api.post('/oneclick/send', { fetchId: data.fetchId, studentIds: [...sel], template, numberIds, saveTemplate: saveTpl });
      toast(`Sending started — ${r.total} messages queued`);
      nav(`/campaigns/${r.campaignId}`);
    } catch (e) { toast((e as Error).message, 'error'); } finally { setSending(false); }
  };

  const fixHint = (fetchError ?? '').includes("can't read");
  return (
    <div className="space-y-5">
      {/* 1. What */}
      <Card>
        <StepHead n={1} title={`${K.icon} ${K.title} — what to send`} done={!!data} />
        {kind === 'marks' ? (
          <MarksPicker tree={schoolTree} minPct={rankSettings?.rules?.minEnteredPct ?? 70} onChange={setPick} />
        ) : (
          <div className="grid gap-4 md:grid-cols-3">
            <Field label="Only fees due by" hint="Empty = everything outstanding"><input className="input" type="date" value={dueBy} onChange={(e) => setDueBy(e.target.value)} /></Field>
            <Field label="Only if at least (₹)"><input className="input" type="number" min={0} value={minAmount} onChange={(e) => setMinAmount(e.target.value)} placeholder="0" /></Field>
            <div>
              <span className="label">Classes (optional)</span>
              <ListPicker tree={schoolTree} ids={groupIds} onChange={setGroupIds} />
            </div>
          </div>
        )}
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <button className="btn-primary" disabled={fetching || (kind === 'marks' && !pick?.plans.length)} onClick={fetchNow}>
            {fetching ? (kind === 'marks' ? 'Reading UpMark…' : 'Fetching from Frappe…') : data ? '↻ Fetch again' : kind === 'marks' ? 'Prepare messages' : 'Fetch from Frappe'}
          </button>
          {data && <span className="text-xs text-slate-500">Fetched {fmtDate(data.fetchedAt)} · {data.rows.length} students{data.total && <> · {data.total} outstanding</>}{data.notInApp > 0 && <> · {data.notInApp} not synced to the app yet</>}{data.alreadySent > 0 && <> · {data.alreadySent} results left out (already sent)</>}</span>}
        </div>
        {fetchError && (
          <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            {fetchError}
            {fixHint && kind === 'fees' && <p className="mt-1 text-xs text-red-600">This is a one-time permission in Frappe: Role Permission Manager → Fees → give the API user's role <b>Read</b>.</p>}
          </div>
        )}
      </Card>

      {data && (
        <>
          {/* 2. Who */}
          <Card>
            <StepHead n={2} title="Check who gets it" done={sel.size > 0}>
              <RevealAll />
            </StepHead>
            {!data.rows.length ? <Empty>Nobody to notify{kind === 'fees' ? ' — no pending fees for these filters' : ' — everything in these tests was already sent (tick "Include marks already sent" for a full statement)'}.</Empty> : (
              <>
                <div className="mb-3 flex flex-wrap items-center gap-2">
                  <input className="input w-56 py-1.5" placeholder="Search student, adm. no, class…" value={q} onChange={(e) => setQ(e.target.value)} />
                  {([['all', `All ${counts.all}`], ['selected', `Selected ${sel.size}`], ['problems', `Can't reach ${counts.problems}`], ['sent', `Already sent ${counts.sent}`]] as const).map(([k, l]) => (
                    <button key={k} onClick={() => setShow(k)} className={`rounded-full px-3 py-1 text-xs ${show === k ? 'bg-brand-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>{l}</button>
                  ))}
                  <span className="flex-1" />
                  <button className="btn-ghost px-2 py-1 text-xs" onClick={() => setSel(new Set(data.rows.filter((r) => r.status === 'ready').map((r) => r.id)))}>Select all reachable</button>
                  <button className="btn-ghost px-2 py-1 text-xs" onClick={() => setSel(new Set())}>Clear</button>
                </div>
                <div className="max-h-[28rem] overflow-auto rounded-lg border border-slate-100">
                  <table className="table">
                    <thead className="sticky top-0 z-10 bg-white"><tr><th className="w-8" /><th>Student</th><th>Class</th><th>{kind === 'marks' ? 'Marks' : 'Due'}</th><th>Goes to</th><th>Status</th></tr></thead>
                    <tbody>{rows.map((r) => (
                      <tr key={r.id} onClick={() => setFocus(r.id)} className={`cursor-pointer ${focus === r.id ? 'bg-brand-50/60' : ''}`}>
                        <td onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={sel.has(r.id)} disabled={r.status !== 'ready' && !sel.has(r.id)} onChange={() => toggle(r.id)} aria-label={`Select ${r.name}`} /></td>
                        <td><div className="font-medium">{r.name}</div><div className="text-xs text-slate-500">{r.admission_no}</div></td>
                        <td className="text-xs">{r.class}{r.section && <div className="text-slate-500">{r.section}</div>}</td>
                        <td className="whitespace-nowrap text-sm tabular-nums">{r.summary}</td>
                        <td className="text-xs">{r.to.length ? r.to.map((t) => (
                          <div key={t.phone} className="flex items-center gap-1.5 whitespace-nowrap"><span className="w-12 text-slate-500">{t.relation}</span><Phone value={t.phone} /><WaMark wa={t.wa} />{t.optedOut && <Badge tone="amber">STOP</Badge>}</div>
                        )) : <span className="text-red-600">no number</span>}</td>
                        <td>
                          <Badge tone={STATUS[r.status][1]}>{STATUS[r.status][0]}</Badge>
                          {r.lastSent && <div className="mt-0.5 text-[11px] text-amber-700">Sent {fmtDate(r.lastSent.at)}{kind === 'fees' ? ` · ${r.lastSent.summary}` : ''}</div>}
                        </td>
                      </tr>))}</tbody>
                  </table>
                </div>
                <p className="mt-2 text-xs text-slate-500">
                  Goes to: <b>{SCHOOL_LABEL[data.type.school]}</b>{kind === 'marks'
                    ? ' (always, for marks — the same number twice gets one message).'
                    : " (always, for fees — students without a father's number can't be reached)."}
                  {counts.sent > 0 && ' Students already notified are not ticked — tick them to send again.'}
                </p>
              </>
            )}
          </Card>

          {/* 3. Message + send */}
          {data.rows.length > 0 && (
            <Card>
              <StepHead n={3} title="Message & send" />
              <div className="mb-4 rounded-lg bg-slate-50 px-3 py-2"><EngineSwitch use={use} /></div>
              <div className="grid gap-5 lg:grid-cols-2">
                {onMeta ? (
                  <div className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900">
                    <p className="font-medium">Sending with the Meta Cloud API</p>
                    <p className="mt-1">Parents get Meta's approved template, filled in with each student's details — the preview shows exactly what they will read.
                      The message text can't be edited here; switch to WAHA to write your own.</p>
                  </div>
                ) : (
                <div>
                  <div className="mb-1.5 flex flex-wrap gap-1">
                    {K.vars.map(([v, l]) => <button key={v} type="button" onClick={() => insertVar(v)} className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-700 hover:bg-brand-50 hover:text-brand-800" title={`Insert {{${v}}}`}>{l}</button>)}
                  </div>
                  <textarea ref={text} className="input h-72 font-mono text-[13px] leading-relaxed" value={template} onChange={(e) => setTemplate(e.target.value)} />
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
                    <span><code>*bold*</code> <code>_italic_</code> · click a field to insert it</span>
                    <label className="flex items-center gap-1.5"><input type="checkbox" checked={saveTpl} onChange={(e) => setSaveTpl(e.target.checked)} />Remember this message for next time</label>
                  </div>
                </div>
                )}
                <div>
                  <span className="label">Preview {preview && <span className="font-normal text-slate-500">— {preview.to}</span>}</span>
                  <div className="rounded-xl bg-[#e7ded4] p-3">
                    <div className="ml-auto max-w-[92%] whitespace-pre-wrap rounded-lg rounded-tr-none bg-[#d9fdd3] px-3 py-2 text-sm text-slate-800 shadow-sm">
                      {previewErr ? <span className="text-red-700">{previewErr}</span> : preview ? <WaText text={preview.text} /> : <span className="text-slate-500">Click a student to preview their message</span>}
                    </div>
                  </div>
                  {!onMeta && <div className="mt-4">
                    <span className="label">Send from</span>
                    <div className="flex flex-wrap gap-2">
                      {numbers?.map((n) => {
                        const on = numberIds.includes(n.id);
                        return (
                          <button key={n.id} type="button" onClick={() => setNumberIds(on ? numberIds.filter((x) => x !== n.id) : [...numberIds, n.id])}
                            className={`rounded-lg border px-3 py-1.5 text-left text-sm ${on ? 'border-brand-600 bg-brand-50 ring-2 ring-brand-100' : 'border-slate-200 hover:bg-slate-50'}`}>
                            <div className="font-medium">{on ? '☑' : '☐'} {n.label}</div>
                            <div className="text-xs text-slate-500">{n.paused ? 'paused' : statusLabel(n.status)} · {n.remaining_today} left today</div>
                          </button>);
                      })}
                    </div>
                  </div>}
                  <button className="btn-primary mt-5 w-full py-2.5 text-base" disabled={sending || !sel.size || (!onMeta && !numberIds.length) || !template.trim() || !!previewErr} onClick={send}>
                    {sending ? 'Starting…' : sel.size ? `Send to ${parentsCount} parent${parentsCount === 1 ? '' : 's'} (${sel.size} student${sel.size === 1 ? '' : 's'})` : 'Select students to send'}
                  </button>
                  <p className="mt-2 text-center text-xs text-slate-500">{onMeta ? 'Goes out through the Meta Cloud API' : <>Goes out with the safe pacing of the {data.type.name} type</>}; quiet hours pause it at night. Progress opens next.</p>
                </div>
              </div>
            </Card>
          )}
        </>
      )}
    </div>
  );
}

/** WhatsApp-style formatting for the preview: *bold*, _italic_, ~strike~. */
function WaText({ text }: { text: string }) {
  const parts = text.split(/(\*[^*\n]+\*|_[^_\n]+_|~[^~\n]+~)/g);
  return <>{parts.map((p, i) =>
    /^\*.+\*$/.test(p) ? <b key={i}>{p.slice(1, -1)}</b> : /^_.+_$/.test(p) ? <i key={i}>{p.slice(1, -1)}</i> : /^~.+~$/.test(p) ? <s key={i}>{p.slice(1, -1)}</s> : <span key={i}>{p}</span>)}</>;
}
