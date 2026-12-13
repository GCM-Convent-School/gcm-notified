import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, fmtDate } from '../api';
import { Badge, Card, Empty, Field, Toggle, useLoad, useToast } from '../components/ui';
import { EngineSwitch } from '../components/engine';

interface Settings { enabled: boolean; time: string; templates: string[] }
interface Kid { id: number; name: string; class: string | null; section: string | null; dob: string; age: string; age_th: string; wished: boolean; parents: string[] }
interface Run {
  id: number; run_day: string; started_at: string; ok: boolean | null; manual: boolean; campaign_id: number | null;
  summary: { children?: number; messages?: number; names?: string[]; noNumber?: string[]; error?: string } | null;
}
interface Status {
  settings: Settings; running: boolean; nextRun: { day: string; at: string; children: number } | null; runs: Run[];
  coverage: { n: number; all: number }; day: string; kids: Kid[]; week: { day: string; names: string[] }[];
}

const VARS: [string, string][] = [['first_name', 'First name'], ['student_name', 'Full name'], ['age', 'Age'], ['age_th', 'Age (10th)'], ['class', 'Class'], ['section', 'Section'], ['parent_name', 'Parent']];
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10);

/** WhatsApp-style formatting for previews: *bold*, _italic_, ~strike~. */
function WaText({ text }: { text: string }) {
  const parts = text.split(/(\*[^*\n]+\*|_[^_\n]+_|~[^~\n]+~)/g);
  return <>{parts.map((p, i) =>
    /^\*.+\*$/.test(p) ? <b key={i}>{p.slice(1, -1)}</b> : /^_.+_$/.test(p) ? <i key={i}>{p.slice(1, -1)}</i> : /^~.+~$/.test(p) ? <s key={i}>{p.slice(1, -1)}</s> : <span key={i}>{p}</span>)}</>;
}

function KidTable({ kids, sel, onToggle }: { kids: Kid[]; sel?: Set<number>; onToggle?: (id: number) => void }) {
  return (
    <table className="table">
      <thead><tr>{sel && <th className="w-8" />}<th>Student</th><th>Class</th><th>Turns</th><th>Goes to</th><th>Status</th></tr></thead>
      <tbody>{kids.map((k) => (
        <tr key={k.id}>
          {sel && <td><input type="checkbox" checked={sel.has(k.id)} disabled={!k.parents.length} onChange={() => onToggle!(k.id)} aria-label={`Select ${k.name}`} /></td>}
          <td className="font-medium">{k.name}<div className="text-xs font-normal text-slate-500">born {fmtDate(k.dob).split(',')[0]}</div></td>
          <td className="text-xs">{k.class}{k.section && <span className="text-slate-500"> · {k.section}</span>}</td>
          <td className="tabular-nums">{k.age || <span className="text-xs text-slate-400">—</span>}</td>
          <td className="text-xs">{k.parents.length ? k.parents.join(' & ') : <span className="text-red-600">no number</span>}</td>
          <td>{k.wished ? <Badge tone="green">Wished</Badge> : <Badge>Not yet</Badge>}</td>
        </tr>))}</tbody>
    </table>
  );
}

/** Automatic birthday wishes: on/off, time, the rotating messages, who has a birthday today and this week. */
export function BirthdayWishes() {
  const toast = useToast();
  const st = useLoad(() => api.get<Status>('/oneclick/birthdays'), [], 30_000);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [open, setOpen] = useState(0);
  const [preview, setPreview] = useState<{ text: string; sample: boolean } | null>(null);
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (st.data && !draft) setDraft(st.data.settings); }, [st.data]);
  const tpl = draft?.templates[open] ?? '';
  useEffect(() => {
    if (!tpl.trim()) { setPreview(null); return; }
    const t = setTimeout(() => api.post('/oneclick/birthdays/preview', { template: tpl })
      .then((r) => { setPreview(r); setPreviewErr(null); }).catch((e) => setPreviewErr((e as Error).message)), 300);
    return () => clearTimeout(t);
  }, [tpl]);
  if (!st.data || !draft) return <Card title="🎂 Birthday wishes"><p className="text-sm text-slate-500">{st.error ?? 'Loading…'}</p></Card>;

  const s = st.data.settings;
  const dirty = JSON.stringify(draft) !== JSON.stringify(s);
  const set = (p: Partial<Settings>) => setDraft({ ...draft, ...p });
  const setTpl = (i: number, v: string) => set({ templates: draft.templates.map((t, j) => (j === i ? v : t)) });
  const save = async (body: Partial<Settings>, msg: string) => {
    setBusy(true);
    try { const r = await api.put<Status>('/oneclick/birthdays', body); st.setData(r); setDraft(r.settings); toast(msg); }
    catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  };
  const toggle = (on: boolean) => {
    const now = new Date().getHours() * 60 + new Date().getMinutes();
    const [h, m] = draft.time.split(':').map(Number);
    const pending = st.data!.kids.filter((k) => !k.wished && k.parents.length).length;
    const soon = pending && now >= h * 60 + m && now <= 21 * 60 ? `\n\nToday's ${pending} birthday${pending === 1 ? '' : 's'} not yet wished will be sent within a minute.` : '';
    if (on && !confirm(`Turn on birthday wishes?\n\nEvery day at ${draft.time}, each child whose birthday it is gets one of your ${draft.templates.length} wishes, sent to both parents (quiet hours do not apply).${soon}`)) return;
    save({ ...draft, enabled: on }, on ? 'Birthday wishes are on' : 'Birthday wishes are off');
  };
  const sendToday = async () => {
    const left = st.data!.kids.filter((k) => !k.wished && k.parents.length).length;
    if (!confirm(`Send birthday wishes now to the parents of ${left} child${left === 1 ? '' : 'ren'} not yet wished today?`)) return;
    setBusy(true);
    try { const r = await api.post('/oneclick/birthdays/send', {}); toast(r.children ? `Wishing ${r.children} child${r.children === 1 ? '' : 'ren'} (${r.messages} messages)` : 'Everyone is already wished'); st.reload(); }
    catch (e) { toast((e as Error).message, 'error'); st.reload(); } finally { setBusy(false); }
  };
  const insertVar = (v: string) => setTpl(open, `${tpl}{{${v}}}`);
  const { kids, week, coverage, nextRun } = st.data;
  const left = kids.filter((k) => !k.wished && k.parents.length).length;

  return (
    <div className="space-y-5">
      <Card>
        <div className="flex flex-wrap items-start gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h2 className="text-base font-semibold text-slate-900">🎂 Birthday wishes</h2>
              <Badge tone={s.enabled ? 'green' : 'slate'}>{s.enabled ? 'On' : 'Off'}</Badge>
              {st.data.running && <Badge tone="amber">Sending…</Badge>}
            </div>
            <p className="mt-1 text-sm text-slate-600">
              Every day at the set time, each child with a birthday gets a warm wish on <b>both parents' numbers</b>, wishing them a long and happy life.
              Up to five messages rotate, so parents in the same class see different words. Nobody is wished twice in a year. You get a summary on WhatsApp.
            </p>
            <p className="mt-1 text-xs text-slate-500">
              {s.enabled && nextRun ? <>Next: {fmtDate(nextRun.at)} — {nextRun.children} child{nextRun.children === 1 ? '' : 'ren'}</> : 'Off — nothing is sent automatically.'}
              {' · '}{coverage.n} of {coverage.all} students have a date of birth in Frappe.
            </p>
          </div>
          <div className="pt-1"><Toggle checked={s.enabled} onChange={toggle} label={s.enabled ? 'On' : 'Off'} /></div>
        </div>
        <div className="mt-3 rounded-lg bg-slate-50 px-3 py-2"><EngineSwitch use="birthday" /></div>
        <div className="mt-4 flex flex-wrap items-end gap-4">
          <Field label="Send at" hint="00:01 = just after midnight on the birthday">
            <input type="time" className="input w-32" value={draft.time} onChange={(e) => set({ time: e.target.value })} />
          </Field>
          <p className="max-w-md pb-1 text-xs text-slate-500">Birthday wishes ignore quiet hours. If the app was down at that time, they still go out the same day until 9 pm.</p>
        </div>
      </Card>

      <Card title={`Today — ${fmtDate(st.data.day).split(',')[0]}`} actions={left > 0 && <button className="btn-secondary" disabled={busy || st.data.running} onClick={sendToday}>Send today's wishes now</button>}>
        {kids.length ? <KidTable kids={kids} /> : <p className="text-sm text-slate-500">No birthdays today.</p>}
        {week.length > 0 && (
          <div className="mt-4 border-t border-slate-100 pt-3">
            <span className="label">Coming up this week</span>
            <ul className="space-y-1 text-sm">{week.map((w) => (
              <li key={w.day}><span className="inline-block w-28 text-xs text-slate-500">{fmtDate(w.day).split(',')[0]}</span>{w.names.join(', ')}</li>))}</ul>
          </div>
        )}
      </Card>

      <Card title="Messages" actions={<span className="text-xs text-slate-500">Each child gets one of these, rotated at random</span>}>
        <div className="mb-3 flex flex-wrap items-center gap-1.5">
          {draft.templates.map((_, i) => (
            <button key={i} onClick={() => setOpen(i)} className={`rounded-lg border px-3 py-1.5 text-sm ${open === i ? 'border-brand-600 bg-brand-50 font-medium text-brand-800' : 'border-slate-200 text-slate-600 hover:bg-slate-50'}`}>Wish {i + 1}</button>))}
          {draft.templates.length < 5 && <button className="btn-ghost px-2 py-1 text-sm" onClick={() => { set({ templates: [...draft.templates, ''] }); setOpen(draft.templates.length); }}>+ Add</button>}
          {draft.templates.length > 1 && <button className="ml-auto text-xs text-red-600 hover:underline" onClick={() => { set({ templates: draft.templates.filter((_, j) => j !== open) }); setOpen(0); }}>Remove wish {open + 1}</button>}
        </div>
        <div className="grid gap-5 lg:grid-cols-2">
          <div>
            <div className="mb-1.5 flex flex-wrap gap-1">
              {VARS.map(([v, l]) => <button key={v} type="button" onClick={() => insertVar(v)} className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-700 hover:bg-brand-50 hover:text-brand-800" title={`Insert {{${v}}}`}>{l}</button>)}
            </div>
            <textarea className="input h-64 font-mono text-[13px] leading-relaxed" value={tpl} onChange={(e) => setTpl(open, e.target.value)} />
            <p className="mt-1 text-xs text-slate-500"><code>*bold*</code> <code>_italic_</code> · <code>{'{{#if age}}…{{else}}…{{/if}}'}</code> for when the age is unknown</p>
          </div>
          <div>
            <span className="label">Preview {preview?.sample && <span className="font-normal text-slate-500">— sample child</span>}</span>
            <div className="rounded-xl bg-[#e7ded4] p-3">
              <div className="ml-auto max-w-[92%] whitespace-pre-wrap rounded-lg rounded-tr-none bg-[#d9fdd3] px-3 py-2 text-sm text-slate-800 shadow-sm">
                {previewErr ? <span className="text-red-700">{previewErr}</span> : preview ? <WaText text={preview.text} /> : <span className="text-slate-500">Write a message to preview it</span>}
              </div>
            </div>
          </div>
        </div>
        {dirty && (
          <div className="mt-4 flex items-center justify-end gap-2">
            <button className="btn-ghost" onClick={() => setDraft(s)}>Undo changes</button>
            <button className="btn-primary" disabled={busy} onClick={() => save(draft, 'Saved')}>Save</button>
          </div>
        )}
      </Card>

      {st.data.runs.length > 0 && (
        <Card title="Last runs">
          <table className="table">
            <thead><tr><th>When</th><th>Birthday</th><th>Result</th><th /></tr></thead>
            <tbody>{st.data.runs.map((r) => (
              <tr key={r.id}>
                <td className="whitespace-nowrap text-xs">{fmtDate(r.started_at)}{r.manual && <div className="text-slate-500">by hand</div>}</td>
                <td className="text-xs">{fmtDate(r.run_day).split(',')[0]}</td>
                <td>{r.ok === null ? <Badge tone="amber">sending</Badge> : !r.ok ? <span className="text-xs text-red-600">{r.summary?.error}</span>
                  : r.summary?.children ? <span className="text-sm">{r.summary.children} children · {r.summary.messages} msgs{r.summary.noNumber?.length ? <span className="text-xs text-amber-700"> · {r.summary.noNumber.length} no number</span> : null}</span>
                  : <span className="text-xs text-slate-500">no birthdays</span>}</td>
                <td>{r.campaign_id && <Link to={`/campaigns/${r.campaign_id}`} className="text-xs text-brand-700 hover:underline">report →</Link>}</td>
              </tr>))}</tbody>
          </table>
        </Card>
      )}
    </div>
  );
}

/** By hand: pick a day (e.g. a missed one), tick children, send — with the same rotating wishes. */
export function BirthdayManual() {
  const toast = useToast();
  const [day, setDay] = useState(today());
  const st = useLoad(() => api.get<Status>(`/oneclick/birthdays?day=${day}`), [day]);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (st.data) setSel(new Set(st.data.kids.filter((k) => !k.wished && k.parents.length).map((k) => k.id))); }, [st.data]);
  const kids = st.data?.kids ?? [];
  const again = kids.some((k) => sel.has(k.id) && k.wished);
  const send = async () => {
    if (!confirm(`Send birthday wishes for ${sel.size} child${sel.size === 1 ? '' : 'ren'} (${fmtDate(day).split(',')[0]}) to both parents${again ? ' — some were already wished this year' : ''}?`)) return;
    setBusy(true);
    try { const r = await api.post('/oneclick/birthdays/send', { day, studentIds: [...sel], again }); toast(`Wishing ${r.children} child${r.children === 1 ? '' : 'ren'} (${r.messages} messages)`); st.reload(); }
    catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  };
  return (
    <Card>
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <Field label="Birthdays on"><input type="date" className="input w-44" value={day} onChange={(e) => e.target.value && setDay(e.target.value)} /></Field>
        <p className="pb-1 text-xs text-slate-500">Uses the rotating messages from the Automatic tab. The age is counted for the day you pick.</p>
      </div>
      {!st.data ? <p className="text-sm text-slate-500">{st.error ?? 'Loading…'}</p> : !kids.length ? <Empty>No birthdays on this day.</Empty> : (
        <>
          <KidTable kids={kids} sel={sel} onToggle={(id) => setSel((x) => { const n = new Set(x); n.has(id) ? n.delete(id) : n.add(id); return n; })} />
          <div className="mt-4 flex items-center justify-between gap-3">
            <span className="text-xs text-slate-500">{again && 'Ticked children who were already wished will get a second message.'}</span>
            <button className="btn-primary" disabled={busy || !sel.size} onClick={send}>{busy ? 'Starting…' : `Send wishes (${sel.size})`}</button>
          </div>
        </>
      )}
    </Card>
  );
}
