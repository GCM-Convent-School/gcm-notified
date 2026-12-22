import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, fmtDate } from '../api';
import { Badge, useLoad, useToast } from '../components/ui';
import { Phone } from '../components/phone';

type Tag = 'useful' | 'not_useful' | null;
interface ConvRow {
  id: number; channel: 'waha' | 'meta'; number_label: string | null; phone: string; name: string | null; status: 'open' | 'closed'; tag: Tag;
  unread: number; last_at: string | null; last_preview: string | null; last_direction: 'in' | 'out' | null; students: string | null;
  reply_until: string | null;          // Meta: free text is possible until then
}
interface Item {
  type: 'chat' | 'notification'; id: number; created_at: string; body: string;
  direction?: 'in' | 'out'; kind?: string; media_id?: number | null; filename?: string | null; mimetype?: string | null;
  reply_to_body?: string | null; status?: string | null; error?: string | null; sent_by?: string | null;
  campaign?: string | null; template?: string | null;
}
interface Thread {
  conversation: ConvRow & { chat_id: string; last_in_at: string | null; number: { label: string; phone: string; status: string } | null; metaWindowOpen: boolean | null; optedOutAt: string | null };
  students: { id: number; student_name: string; program: string | null; section: string | null; relation: string }[];
  items: Item[];
}
interface Settings { inbox: { quickReplies: string[] } }
/** A number parents write to: "m:<Meta phone number id>" or "w:<WAHA number id>". */
interface InboxNumber { key: string; channel: 'meta' | 'waha'; label: string; phone: string | null; test: boolean; sends: boolean; conversations: number; unread: number; open: number; waiting: number }
const NUMBER_KEY = 'inbox.number';

const FILTERS = [['open', 'Open'], ['waiting', 'To answer'], ['unread', 'Unread'], ['closed', 'Closed'], ['all', 'All']] as const;
const TAGS: Record<'useful' | 'not_useful', [string, string]> = { useful: ['⭐ Useful', 'green'], not_useful: ['Not useful', 'slate'] };
const TICK: Record<string, string> = { sent: '✓', delivered: '✓✓', read: '✓✓' };

/** The current time, refreshed so countdowns move on their own. */
function useNow(everyMs = 15_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), everyMs); return () => clearInterval(t); }, [everyMs]);
  return now;
}
const HOUR = 3_600_000;
const leftText = (ms: number, short = false) => {
  const m = Math.max(1, Math.floor(ms / 60_000)), h = Math.floor(m / 60);
  return h ? `${h} h${short || !(m % 60) ? '' : ` ${m % 60} min`}` : `${m} min`;
};
const leftTone = (ms: number) => (ms <= HOUR ? 'text-red-600' : ms <= 4 * HOUR ? 'text-amber-700' : 'text-slate-500');

/** WhatsApp-style *bold* / _italic_ / ~strike~ and clickable links. */
function WaText({ text }: { text: string }) {
  const parts = text.split(/(\*[^*\n]+\*|_[^_\n]+_|~[^~\n]+~|https?:\/\/\S+)/g);
  return <>{parts.map((p, i) => /^https?:\/\//.test(p) ? <a key={i} href={p} target="_blank" rel="noreferrer" className="break-all text-brand-700 underline">{p}</a>
    : /^\*.+\*$/.test(p) ? <b key={i}>{p.slice(1, -1)}</b> : /^_.+_$/.test(p) ? <i key={i}>{p.slice(1, -1)}</i> : /^~.+~$/.test(p) ? <s key={i}>{p.slice(1, -1)}</s> : <span key={i}>{p}</span>)}</>;
}

export default function Inbox() {
  const [params, setParams] = useSearchParams();
  const selected = Number(params.get('c')) || null;
  const [filter, setFilter] = useState<string>('open');
  const [tag, setTag] = useState('');
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => { const t = setTimeout(() => setQ(search), 300); return () => clearTimeout(t); }, [search]);
  // Which of our numbers to show: remembered; the first time, the Meta number (the one parents reply to on the official API)
  const numbers = useLoad(() => api.get<InboxNumber[]>('/inbox/numbers'), [], 15000);
  const [number, setNumberState] = useState<string | null>(() => localStorage.getItem(NUMBER_KEY));
  const setNumber = (k: string) => { localStorage.setItem(NUMBER_KEY, k); setNumberState(k); };
  useEffect(() => {
    if (!numbers.data) return;
    if (number === null || (number !== 'all' && !numbers.data.some((n) => n.key === number))) {
      setNumberState(numbers.data.find((n) => n.channel === 'meta')?.key ?? 'all');
    }
  }, [numbers.data, number]);
  const shown = number ?? 'all';
  const list = useLoad(() => number === null ? Promise.resolve(null as unknown as ConvRow[]) : api.get<ConvRow[]>(`/inbox?filter=${filter}&tag=${tag}&number=${shown === 'all' ? '' : encodeURIComponent(shown)}&search=${encodeURIComponent(q)}`),
    [filter, tag, q, shown, number === null], 8000);
  const current = numbers.data?.find((n) => n.key === shown);
  // The list on screen is the fresher count
  const waiting = filter === 'waiting' && !q && !tag && list.data ? list.data.length : shown === 'all' ? (numbers.data ?? []).reduce((a, n) => a + n.waiting, 0) : current?.waiting ?? 0;
  const now = useNow();
  const open = (id: number) => setParams({ c: String(id) });

  return (
    <div className="-m-4 flex h-[calc(100vh-3.5rem)] md:-m-6 md:h-screen">
      <aside className={`${selected ? 'hidden md:flex' : 'flex'} w-full flex-col border-r border-slate-200 bg-white md:w-96`}>
        <div className="space-y-2 border-b border-slate-100 p-3">
          <div className="flex items-center justify-between">
            <h1 className="text-lg font-semibold text-slate-900">Inbox</h1>
            <Link to="/settings?tab=inbox" className="text-xs text-brand-700 hover:underline">Auto-replies & alerts</Link>
          </div>
          {numbers.data && numbers.data.length > 0 && (
            <select className="input py-1.5 text-sm" value={shown} onChange={(e) => setNumber(e.target.value)} aria-label="Number">
              <option value="all">All numbers ({numbers.data.reduce((a, n) => a + n.unread, 0)} unread)</option>
              {numbers.data.map((n) => (
                <option key={n.key} value={n.key}>
                  {n.channel === 'meta' ? '☁️' : '📱'} {n.label}{n.phone ? ` · ${n.phone}` : ''}{n.test ? ' (test number)' : ''} — {n.unread} unread / {n.conversations}
                </option>))}
            </select>
          )}
          <input className="input" placeholder="Search name, phone or student" value={search} onChange={(e) => setSearch(e.target.value)} />
          <div className="flex gap-1 rounded-lg bg-slate-100 p-1 text-xs">
            {FILTERS.map(([k, l]) => (
              <button key={k} onClick={() => setFilter(k)} className={`flex-auto whitespace-nowrap rounded-md px-1.5 py-1 ${filter === k ? 'bg-white font-semibold shadow-sm' : 'text-slate-600'}`}>{l}{k === 'waiting' && waiting > 0 && ` ${waiting}`}</button>))}
          </div>
          <select className="input py-1 text-xs" value={tag} onChange={(e) => setTag(e.target.value)} aria-label="Tag">
            <option value="">Any tag</option><option value="useful">⭐ Useful</option><option value="not_useful">Not useful</option><option value="untagged">Untagged</option>
          </select>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {list.error && <p className="p-4 text-sm text-red-600">{list.error}</p>}
          {list.data && !list.data.length && <p className="p-6 text-center text-sm text-slate-500">
            {filter === 'waiting' ? 'Nothing to answer. Chats show up here while nobody has replied and a reply is still possible, the first to run out on top.'
              : current ? <>No conversations here for {current.label}{current.phone ? ` (${current.phone})` : ''}. Messages sent to this number show up in this list.</>
              : 'No conversations here. When parents reply on WhatsApp, they show up in this list.'}
          </p>}
          {list.data?.map((c) => (
            <button key={c.id} onClick={() => open(c.id)}
              className={`block w-full border-b border-slate-50 px-3 py-2.5 text-left hover:bg-slate-50 ${selected === c.id ? 'bg-brand-50' : ''}`}>
              <div className="flex items-baseline gap-2">
                <span className={`min-w-0 flex-1 truncate text-sm ${c.unread ? 'font-semibold text-slate-900' : 'text-slate-800'}`}>
                  {c.students ? `${c.students}` : c.name ?? <Phone value={c.phone} />}
                </span>
                <span className="shrink-0 text-[11px] text-slate-400">{fmtDate(c.last_at)}</span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className={`min-w-0 flex-1 truncate text-xs ${c.unread ? 'text-slate-800' : 'text-slate-500'}`}>{c.last_direction === 'out' && 'You: '}{c.last_preview}</span>
                {c.tag && <Badge tone={TAGS[c.tag][1]}>{TAGS[c.tag][0]}</Badge>}
                {c.unread > 0 && <span className="rounded-full bg-green-600 px-1.5 text-[11px] font-semibold text-white">{c.unread}</span>}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-400">{c.students && (c.name ?? '')} {c.channel === 'meta' ? `☁️ ${c.number_label ?? 'Meta'}` : `📱 ${c.number_label ?? ''}`}{c.status === 'closed' && ' · closed'}
                {c.reply_until && (Date.parse(c.reply_until) > now
                  ? <span className={leftTone(Date.parse(c.reply_until) - now)} title={`Free reply until ${fmtDate(c.reply_until)}`}> · ⏳ {leftText(Date.parse(c.reply_until) - now, true)} left</span>
                  : <span title="More than 24 hours since they wrote: only an approved template can be sent"> · template only</span>)}</div>
            </button>
          ))}
        </div>
      </aside>
      <section className={`${selected ? 'flex' : 'hidden md:flex'} min-w-0 flex-1 flex-col bg-[#efeae2]`}>
        {selected ? <ThreadView key={selected} id={selected} onBack={() => setParams({})} onChange={() => { list.reload(); numbers.reload(); }} />
          : <div className="m-auto text-sm text-slate-500">Pick a conversation</div>}
      </section>
    </div>
  );
}

function ThreadView({ id, onBack, onChange }: { id: number; onBack: () => void; onChange: () => void }) {
  const toast = useToast();
  const t = useLoad(() => api.get<Thread>(`/inbox/${id}`), [id], 5000);
  const { data: settings } = useLoad(() => api.get<Settings>('/settings'), []);
  const [text, setText] = useState('');
  const [file, setFile] = useState<{ id: number; filename: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [showQuick, setShowQuick] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const now = useNow();
  const count = t.data?.items.length ?? 0;
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [count]);
  useEffect(() => { onChange(); }, [id]);   // unread cleared

  if (!t.data) return <div className="m-auto text-sm text-slate-500">{t.error ?? 'Loading…'}</div>;
  const c = t.data.conversation;
  const left = c.reply_until ? Date.parse(c.reply_until) - now : null;
  const blockedMeta = c.channel === 'meta' && (!c.metaWindowOpen || left === null || left <= 0);

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    try { await fn(); if (ok) toast(ok); t.reload(); onChange(); } catch (e) { toast((e as Error).message, 'error'); t.reload(); } finally { setBusy(false); }
  };
  const send = () => act(async () => {
    await api.post(`/inbox/${id}/reply`, { text, mediaId: file?.id ?? null });
    setText(''); setFile(null);
  });
  const attach = async (f?: File) => {
    if (!f) return;
    setBusy(true);
    try { const m = await api.upload<{ id: number; filename: string }>('/media', f); setFile(m); } catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  };
  const update = (patch: Record<string, unknown>, ok: string) => act(() => api.put(`/inbox/${id}`, patch), ok);
  const remove = () => {
    if (!confirm('Delete this whole conversation and the files in it? This cannot be undone.')) return;
    act(async () => { await api.del(`/inbox/${id}`); onBack(); }, 'Conversation deleted');
  };

  return (
    <>
      <header className="flex flex-wrap items-center gap-2 border-b border-slate-200 bg-white px-3 py-2">
        <button className="btn-ghost px-2 md:hidden" onClick={onBack} aria-label="Back">←</button>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-slate-900">
            {t.data.students.length ? t.data.students.map((s) => `${s.relation} of ${s.student_name}${s.section ? ` (${s.section})` : ''}`).join(' · ') : c.name ?? 'Unknown contact'}
          </div>
          <div className="text-xs text-slate-500">
            <Phone value={c.phone} />{c.name && t.data.students.length > 0 && ` · ${c.name}`} · {c.channel === 'meta' ? `☁️ wrote to ${c.number?.phone || c.number?.label || 'the Meta number'}` : `📱 wrote to ${c.number?.label ?? 'a removed number'}`}
            {c.optedOutAt && <span className="text-amber-700"> · replied STOP {fmtDate(c.optedOutAt)}</span>}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {(['useful', 'not_useful'] as const).map((k) => (
            <button key={k} disabled={busy} onClick={() => update({ tag: c.tag === k ? null : k }, c.tag === k ? 'Tag removed' : `Tagged ${TAGS[k][0]}`)}
              className={`rounded-full border px-2.5 py-1 text-xs ${c.tag === k ? 'border-brand-600 bg-brand-50 font-semibold text-brand-800' : 'border-slate-200 text-slate-600 hover:bg-slate-50'}`}>{TAGS[k][0]}</button>))}
          {c.status === 'open'
            ? <button className="btn-secondary px-3 py-1 text-xs" disabled={busy} onClick={() => update({ status: 'closed' }, 'Closed')}>✓ Close</button>
            : <button className="btn-secondary px-3 py-1 text-xs" disabled={busy} onClick={() => update({ status: 'open' }, 'Reopened')}>Reopen</button>}
          <button className="btn-ghost px-2 py-1 text-xs" disabled={busy} onClick={() => update({ unread: true }, 'Marked unread')}>Unread</button>
          <button className="btn-ghost px-2 py-1 text-xs text-red-600" disabled={busy} onClick={remove}>Delete</button>
        </div>
      </header>

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-4 md:px-8">
        {t.data.items.map((m) => <Bubble key={`${m.type}-${m.id}`} m={m} />)}
        <div ref={end} />
      </div>

      <footer className="border-t border-slate-200 bg-white p-2">
        {blockedMeta ? <TemplateSender id={id} closedAt={c.reply_until} draft={text} onSent={() => { t.reload(); onChange(); }} />
          : c.channel === 'waha' && c.number && c.number.status !== 'WORKING'
            ? <p className="px-2 py-3 text-sm text-amber-700">"{c.number.label}" is not connected — reconnect it in <Link to="/numbers" className="underline">Numbers</Link> to reply.</p>
            : (
              <div className="space-y-2">
                {left !== null && (
                  <p className={`px-1 text-xs ${leftTone(left)}`}>⏳ <b>{leftText(left)}</b> left to reply freely (until {fmtDate(c.reply_until)}). After that Meta only allows an approved template, until they write again.</p>)}
                {showQuick && (
                  <div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto">
                    {(settings?.inbox.quickReplies ?? []).map((r, i) => (
                      <button key={i} onClick={() => { setText(r); setShowQuick(false); }} className="max-w-full truncate rounded-full bg-slate-100 px-3 py-1 text-xs text-slate-700 hover:bg-brand-50">{r}</button>))}
                    {!settings?.inbox.quickReplies.length && <span className="text-xs text-slate-500">No quick replies yet — add them in Settings → Inbox.</span>}
                  </div>
                )}
                {file && <div className="flex items-center gap-2 text-xs text-slate-600">📎 {file.filename}<button className="text-red-600" onClick={() => setFile(null)}>remove</button></div>}
                <div className="flex items-end gap-2">
                  <button className="btn-ghost px-2" title="Quick replies" onClick={() => setShowQuick(!showQuick)}>⚡</button>
                  <label className="btn-ghost cursor-pointer px-2" title="Attach a photo or file">📎<input type="file" className="hidden" accept="image/*,application/pdf,video/mp4,.doc,.docx,.xls,.xlsx" onChange={(e) => attach(e.target.files?.[0])} /></label>
                  <textarea className="input max-h-40 min-h-[2.5rem] flex-1 resize-y" rows={1} placeholder="Type a reply" value={text} onChange={(e) => setText(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && (text.trim() || file)) { e.preventDefault(); send(); } }} />
                  <button className="btn-primary" disabled={busy || (!text.trim() && !file)} onClick={send}>{busy ? '…' : 'Send'}</button>
                </div>
                <p className="px-1 text-[11px] text-slate-400">Enter sends · Shift+Enter for a new line · goes from {c.channel === 'meta' ? (c.number?.phone || 'the Meta number') : `"${c.number?.label}"`}</p>
              </div>
            )}
      </footer>
    </>
  );
}

function Bubble({ m }: { m: Item }) {
  if (m.type === 'notification') {
    return (
      <div className="mx-auto max-w-[85%] rounded-lg border border-slate-200 bg-white/80 px-3 py-2 text-xs text-slate-600 shadow-sm">
        <div className="mb-1 font-medium text-slate-700">📣 {m.campaign ?? (m.template ? `Template ${m.template}` : 'Sent through the API')} · {fmtDate(m.created_at)}</div>
        <div className="line-clamp-4 whitespace-pre-wrap"><WaText text={m.body} /></div>
      </div>
    );
  }
  const out = m.direction === 'out';
  const img = m.media_id && m.mimetype?.startsWith('image/');
  return (
    <div className={`flex ${out ? 'justify-end' : 'justify-start'}`}>
      <div className={`max-w-[85%] rounded-lg px-3 py-2 text-sm shadow-sm md:max-w-[65%] ${out ? 'rounded-tr-none bg-[#d9fdd3]' : 'rounded-tl-none bg-white'} ${m.status === 'failed' ? 'ring-1 ring-red-300' : ''}`}>
        {m.reply_to_body && (
          <div className="mb-1.5 border-l-4 border-green-600 bg-black/5 px-2 py-1 text-xs text-slate-600">
            <div className="font-medium text-green-700">Replying to</div>
            <div className="line-clamp-3 whitespace-pre-wrap">{m.reply_to_body}</div>
          </div>
        )}
        {img && <a href={`/api/media/${m.media_id}`} target="_blank" rel="noreferrer"><img src={`/api/media/${m.media_id}`} alt={m.filename ?? 'photo'} className="mb-1 max-h-72 rounded" /></a>}
        {m.media_id && !img && (
          m.mimetype?.startsWith('audio/') ? <audio controls src={`/api/media/${m.media_id}`} className="mb-1 max-w-full" />
            : <a href={`/api/media/${m.media_id}`} target="_blank" rel="noreferrer" className="mb-1 block rounded bg-black/5 px-2 py-1.5 text-xs text-brand-700 hover:underline">📄 {m.filename ?? 'file'}</a>
        )}
        {!m.media_id && m.kind && !['text', 'location', 'reaction', 'template'].includes(m.kind) && <div className="mb-1 text-xs italic text-slate-500">[{m.kind} — not downloaded]</div>}
        {m.body && <div className="whitespace-pre-wrap break-words"><WaText text={m.body} /></div>}
        <div className="mt-0.5 flex justify-end gap-1.5 text-[10px] text-slate-500">
          {m.sent_by === 'auto' && <span>automatic</span>}
          {m.kind === 'template' && <span>template</span>}
          <span>{fmtDate(m.created_at)}</span>
          {out && m.status && <span className={m.status === 'read' ? 'text-sky-600' : m.status === 'failed' ? 'text-red-600' : ''}>{m.status === 'failed' ? '⚠ not sent' : TICK[m.status] ?? ''}</span>}
        </div>
        {m.error && <div className="mt-1 text-[11px] text-red-600">{m.error}</div>}
      </div>
    </div>
  );
}

/** Meta, 24 hours after their last message: only an approved template can go out. */
function TemplateSender({ id, closedAt, draft, onSent }: { id: number; closedAt: string | null; draft: string; onSent: () => void }) {
  const toast = useToast();
  const { data } = useLoad(() => api.get<{ name: string; language: string; params: number | null; body: string | null }[]>('/inbox/templates'), []);
  const [key, setKey] = useState('');
  const [vals, setVals] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const t = (data ?? []).find((x) => `${x.name}|${x.language}` === key);
  useEffect(() => { setVals(Array.from({ length: t?.params ?? 0 }, () => '')); }, [key]);
  const send = async () => {
    setBusy(true);
    try { await api.post(`/inbox/${id}/template`, { name: t!.name, language: t!.language, params: vals }); toast('Template sent'); setKey(''); onSent(); }
    catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  };
  return (
    <div className="space-y-2 p-1">
      <p className="text-xs text-amber-800">
        The 24-hour reply time {closedAt ? `ended ${fmtDate(closedAt)}` : 'has ended'}, so Meta only allows an approved template (charged per message). Once they write again, you can reply freely.
        {draft.trim() && ' Your unsent reply is kept while this chat stays open.'}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <select className="input w-64" value={key} onChange={(e) => setKey(e.target.value)}>
          <option value="">{data && !data.length ? 'No approved templates yet' : 'Choose an approved template…'}</option>
          {(data ?? []).map((x) => <option key={`${x.name}|${x.language}`} value={`${x.name}|${x.language}`}>{x.name} ({x.language})</option>)}
        </select>
        {vals.map((v, i) => (
          <input key={i} className="input w-40" placeholder={`{{${i + 1}}}`} value={v} onChange={(e) => setVals(vals.map((x, j) => (j === i ? e.target.value : x)))} />))}
        <button className="btn-primary" disabled={busy || !t || vals.some((v) => !v.trim())} onClick={send}>Send template</button>
      </div>
      {t?.body && <p className="whitespace-pre-wrap rounded bg-slate-50 px-2 py-1 text-xs text-slate-600">{t.body}</p>}
    </div>
  );
}
