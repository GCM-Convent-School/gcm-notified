import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, fmtDate } from '../api';
import { Badge, Card, Field, Modal, Toggle, useLoad, useToast } from '../components/ui';
import { EngineSwitch } from '../components/engine';
import { ListPicker } from './CampaignEditor';
import type { GroupNode } from './Contacts';

type Recurrence = { mode: 'weekly'; days: number[] } | { mode: 'every'; every: number; start: string } | { mode: 'monthly'; day: number | 'last' };
interface RunSummary { students?: number; messages?: number; tests?: string[]; period?: string; error?: string }
interface LastRun { id: number; started_at: string; ok: boolean | null; manual: boolean; campaign_id: number | null; summary: RunSummary | null }
interface Batch {
  id: number; name: string; groupIds: number[]; classes: string[]; recurrence: Recurrence; time: string; skipHolidays: boolean;
  enabled: boolean; template: string; description: string; running: boolean; nextRuns: string[]; lastRun: LastRun | null;
}
interface BatchRun extends LastRun { schedule_id: number; name: string; since: string | null; until: string | null }
interface List { defaultTemplate: string; schedules: Batch[]; runs: BatchRun[] }
interface Draft { id: number | null; name: string; groupIds: number[]; recurrence: Recurrence; time: string; skipHolidays: boolean; enabled: boolean; template: string }

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const today = () => new Date().toLocaleDateString('en-CA');
const shortDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const ordinal = (n: number) => `${n}${[11, 12, 13].includes(n % 100) ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;

/** "Every 14 days from 18 Dec · Fri 17:00", "Every Mon + Thu · 09:30", "Monthly on the 1st · 08:00". */
export function whenText(r: Recurrence, time: string) {
  if (r.mode === 'weekly') return `${r.days.length === 7 ? 'Every day' : `Every ${r.days.map((d) => DAYS[d]).join(' + ')}`} · ${time}`;
  if (r.mode === 'every') {
    const wd = r.every % 7 === 0 ? `${DAYS[new Date(`${r.start}T12:00:00Z`).getUTCDay()]} ` : '';
    return `${r.every === 1 ? 'Every day' : `Every ${r.every} days`} from ${shortDay(r.start)} · ${wd}${time}`;
  }
  return `Monthly on the ${r.day === 'last' ? 'last day' : ordinal(r.day)} · ${time}`;
}

const runResult = (r: LastRun) => r.ok === null ? <Badge tone="amber">running</Badge>
  : !r.ok ? <span className="text-xs text-red-600">failed — {r.summary?.error}</span>
    : r.summary?.students ? <span className="text-sm">{r.summary.students} students · {r.summary.messages} msgs</span>
      : <span className="text-xs text-slate-500">no new marks</span>;

/**
 * Batch schedules: groups of classes, each with its own day(s) for the marks summary —
 * e.g. Primary every Friday, Class 9–10 every 14 days. One summary per student of the tests approved in UpMark since that batch's last run.
 */
export function BatchSchedules() {
  const toast = useToast();
  const st = useLoad(() => api.get<List>('/oneclick/schedules'), [], 30_000);
  const { data: tree } = useLoad(() => api.get<GroupNode[]>('/groups'), []);
  const schoolTree = (tree ?? []).filter((g) => g.source === 'frappe');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState<number | 'save' | null>(null);
  if (!st.data) return <Card title="🧩 Batch schedules"><p className="text-sm text-slate-500">{st.error ?? 'Loading…'}</p></Card>;
  const { schedules, runs, defaultTemplate } = st.data;

  const add = () => setDraft({ id: null, name: '', groupIds: [], recurrence: { mode: 'weekly', days: [5] }, time: '17:00', skipHolidays: true, enabled: true, template: defaultTemplate });
  const edit = (b: Batch) => setDraft({ id: b.id, name: b.name, groupIds: b.groupIds, recurrence: b.recurrence, time: b.time, skipHolidays: b.skipHolidays, enabled: b.enabled, template: b.template });
  const call = async (id: number | 'save', fn: () => Promise<unknown>, msg?: string) => {
    setBusy(id);
    try { await fn(); if (msg) toast(msg); st.reload(); return true; } catch (e) { toast((e as Error).message, 'error'); st.reload(); return false; } finally { setBusy(null); }
  };
  const toggle = (b: Batch, on: boolean) => {
    if (on && !confirm(`Switch on "${b.name}"?\n\n${whenText(b.recurrence, b.time)}: parents of ${b.classes.join(', ')} get one marks summary per student.`)) return;
    call(b.id, () => api.put(`/oneclick/schedules/${b.id}`, { enabled: on }), on ? `${b.name} is on` : `${b.name} is off — nothing more will be sent`);
  };
  const runNow = (b: Batch) => {
    if (!confirm(`Send the marks summary for "${b.name}" now?\n\nIt covers tests approved in UpMark since this batch's last run. The next scheduled summary then starts from now, so nothing is sent twice.`)) return;
    setBusy(b.id);
    api.post<RunSummary & { started?: boolean }>(`/oneclick/schedules/${b.id}/run`)
      .then((r) => toast(r.started ? 'Reading the marks from UpMark — this takes a few minutes for a big batch. It shows under Last runs when done.'
        : r.students ? `Sending for ${r.students} students (${r.messages} messages)` : 'No newly approved marks for this batch'))
      .catch((e) => toast((e as Error).message, 'error'))
      .finally(() => { setBusy(null); st.reload(); });
  };
  const remove = (b: Batch) => {
    if (!confirm(`Delete the batch "${b.name}"?\n\nIts schedule and run history are removed. Messages already sent stay in Campaigns.`)) return;
    call(b.id, () => api.del(`/oneclick/schedules/${b.id}`), `${b.name} deleted`);
  };
  const save = async () => {
    if (!draft) return;
    const { id, ...body } = draft;
    const ok = await call('save', () => (id ? api.put(`/oneclick/schedules/${id}`, body) : api.post('/oneclick/schedules', body)), id ? 'Batch saved' : 'Batch added');
    if (ok) setDraft(null);
  };

  return (
    <Card>
      <div className="flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 className="text-base font-semibold text-slate-900">🧩 Batch schedules</h2>
            <Badge tone={schedules.some((b) => b.enabled) ? 'green' : 'slate'}>{schedules.filter((b) => b.enabled).length} on</Badge>
          </div>
          <p className="mt-1 text-sm text-slate-600">
            Group classes into batches, each with its own day for the marks summary — e.g. Primary every Friday, Class 9–10 every 14 days.
            <b> Both parents</b> get one summary per student of the tests approved in UpMark since that batch's last run: subject-wise marks with ranks (the average when a
            subject had several tests), the class rank and how it moved since the period before, the monthly average and a link to the child's score card.
            A class can be in only one batch that is on.
          </p>
        </div>
        <button className="btn-primary" onClick={add}>+ Add batch</button>
      </div>
      <div className="mt-3 rounded-lg bg-slate-50 px-3 py-2"><EngineSwitch use="marks_batch" /></div>

      {schedules.length ? (
        <div className="mt-4 divide-y divide-slate-100 rounded-lg border border-slate-100">
          {schedules.map((b) => (
            <div key={b.id} className="flex flex-wrap items-start gap-3 px-3 py-3">
              <div className="pt-0.5"><Toggle checked={b.enabled} onChange={(v) => toggle(b, v)} label="" /></div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-slate-900">{b.name}</span>
                  <Badge tone={b.enabled ? 'green' : 'slate'}>{b.enabled ? 'On' : 'Off'}</Badge>
                  {b.running && <Badge tone="amber">Sending…</Badge>}
                  <span className="text-sm text-slate-600">{whenText(b.recurrence, b.time)}</span>
                  {b.skipHolidays && <span className="text-xs text-slate-400">· not on holidays</span>}
                </div>
                <div className="mt-1 flex flex-wrap gap-1">{b.classes.map((c) => <span key={c} className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-600">{c}</span>)}</div>
                <p className="mt-1 text-xs text-slate-500">
                  {b.enabled ? <>Next: {b.nextRuns.length ? b.nextRuns.map((d) => fmtDate(d)).join(' · ') : 'none coming up'}</> : 'Off — nothing is sent automatically.'}
                  {b.lastRun && <> · Last run {fmtDate(b.lastRun.started_at)}: {runResult(b.lastRun)}</>}
                </p>
              </div>
              <div className="flex gap-1">
                <button className="btn-ghost px-2 py-1 text-xs" disabled={busy !== null || b.running} onClick={() => runNow(b)}>{busy === b.id ? '…' : 'Run now'}</button>
                <button className="btn-ghost px-2 py-1 text-xs" disabled={busy !== null || b.running} onClick={() => edit(b)}>Edit</button>
                <button className="btn-ghost px-2 py-1 text-xs text-red-600" disabled={busy !== null || b.running} onClick={() => remove(b)}>Delete</button>
              </div>
            </div>
          ))}
        </div>
      ) : <p className="mt-4 text-sm text-slate-500">No batches yet. Add one to send marks summaries to some classes on their own days.</p>}

      {runs.length > 0 && (
        <details className="mt-4 border-t border-slate-100 pt-3">
          <summary className="cursor-pointer text-sm font-medium text-slate-700">Last runs</summary>
          <table className="table mt-2">
            <thead><tr><th>When</th><th>Batch</th><th>Period</th><th>Result</th><th>Tests</th><th /></tr></thead>
            <tbody>{runs.map((r) => (
              <tr key={r.id}>
                <td className="whitespace-nowrap text-xs">{fmtDate(r.started_at)}{r.manual && <div className="text-slate-500">run now</div>}</td>
                <td className="text-sm">{r.name}</td>
                <td className="whitespace-nowrap text-xs">{r.summary?.period ?? '—'}</td>
                <td>{runResult(r)}</td>
                <td className="text-xs text-slate-600">{r.summary?.tests?.join(', ') || '—'}</td>
                <td>{r.campaign_id && <Link to={`/campaigns/${r.campaign_id}`} className="text-xs text-brand-700 hover:underline">report →</Link>}</td>
              </tr>))}</tbody>
          </table>
        </details>
      )}

      <Modal open={!!draft} onClose={() => setDraft(null)} title={draft?.id ? `Edit batch — ${draft.name}` : 'Add a batch'} wide>
        {draft && <BatchEditor draft={draft} onChange={setDraft} tree={schoolTree} defaultTemplate={defaultTemplate} />}
        <div className="mt-4 flex items-center justify-end gap-2">
          <button className="btn-ghost" onClick={() => setDraft(null)}>Cancel</button>
          <button className="btn-primary" disabled={busy === 'save'} onClick={save}>{busy === 'save' ? 'Saving…' : draft?.id ? 'Save' : 'Add batch'}</button>
        </div>
      </Modal>
    </Card>
  );
}

function BatchEditor({ draft, onChange, tree, defaultTemplate }: { draft: Draft; onChange: (d: Draft) => void; tree: GroupNode[]; defaultTemplate: string }) {
  const set = (p: Partial<Draft>) => onChange({ ...draft, ...p });
  const r = draft.recurrence;
  const mode = (m: Recurrence['mode']) => {
    if (m === r.mode) return;
    set({ recurrence: m === 'weekly' ? { mode: 'weekly', days: [5] } : m === 'every' ? { mode: 'every', every: 14, start: today() } : { mode: 'monthly', day: 1 } });
  };
  return (
    <div className="space-y-4">
      <div className="grid gap-4 md:grid-cols-[1fr_auto]">
        <Field label="Batch name"><input className="input" placeholder="e.g. Primary wing" value={draft.name} onChange={(e) => set({ name: e.target.value })} /></Field>
        <div className="pt-6"><Toggle checked={draft.enabled} onChange={(v) => set({ enabled: v })} label="On" /></div>
      </div>
      <div>
        <span className="label">Classes & sections</span>
        <ListPicker tree={tree} ids={draft.groupIds} onChange={(groupIds) => set({ groupIds })} />
        <p className="mt-1 text-xs text-slate-500">A whole class includes its sections. A class can be in only one batch that is on.</p>
      </div>

      <div>
        <span className="label">Repeats</span>
        <div className="flex w-fit gap-1 rounded-lg bg-slate-100 p-1 text-sm">
          {([['weekly', 'On weekdays'], ['every', 'Every N days'], ['monthly', 'Monthly']] as const).map(([k, l]) => (
            <button key={k} type="button" onClick={() => mode(k)} className={`rounded-md px-3 py-1 ${r.mode === k ? 'bg-white font-medium shadow-sm' : 'text-slate-600'}`}>{l}</button>))}
        </div>
        <div className="mt-3">
          {r.mode === 'weekly' && (
            <div className="flex flex-wrap gap-1.5">
              {DAYS.map((d, i) => {
                const on = r.days.includes(i);
                return <button key={d} type="button" onClick={() => set({ recurrence: { mode: 'weekly', days: on ? r.days.filter((x) => x !== i) : [...r.days, i].sort() } })}
                  className={`rounded-lg border px-2.5 py-1.5 text-sm ${on ? 'border-brand-600 bg-brand-50 font-medium text-brand-800' : 'border-slate-200 text-slate-500 hover:bg-slate-50'}`}>{d}</button>;
              })}
            </div>
          )}
          {r.mode === 'every' && (
            <div className="flex flex-wrap items-end gap-3">
              <Field label="Every">
                <div className="flex items-center gap-2">
                  <input type="number" min={1} max={90} className="input w-24" value={r.every} onChange={(e) => set({ recurrence: { ...r, every: Number(e.target.value) } })} />
                  <span className="text-sm text-slate-600">days</span>
                  {[7, 14, 28].map((n) => <button key={n} type="button" className="btn-ghost px-2 py-1 text-xs" onClick={() => set({ recurrence: { ...r, every: n } })}>{n}</button>)}
                </div>
              </Field>
              <Field label="First run on"><input type="date" className="input" value={r.start} onChange={(e) => set({ recurrence: { ...r, start: e.target.value } })} /></Field>
            </div>
          )}
          {r.mode === 'monthly' && (
            <Field label="Day of the month" hint="29–31 fall on the last day in shorter months.">
              <select className="input w-48" value={String(r.day)} onChange={(e) => set({ recurrence: { mode: 'monthly', day: e.target.value === 'last' ? 'last' : Number(e.target.value) } })}>
                {Array.from({ length: 31 }, (_, i) => <option key={i + 1} value={i + 1}>{ordinal(i + 1)}</option>)}
                <option value="last">Last day of the month</option>
              </select>
            </Field>
          )}
        </div>
      </div>

      <div className="grid gap-4 md:grid-cols-[auto_1fr]">
        <Field label="Send at"><input type="time" className="input w-32" value={draft.time} onChange={(e) => set({ time: e.target.value })} /></Field>
        <div className="pt-6"><Toggle checked={draft.skipHolidays} onChange={(v) => set({ skipHolidays: v })} label="Skip school holidays" hint="A run on a holiday is skipped; its marks go in the next summary." /></div>
      </div>
      <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
        {whenText(r, draft.time)} — each summary covers the tests approved in UpMark since this batch's last run (at most 31 days).
      </p>

      <Field label="Message (WAHA)" hint={<>Fields: <code>{'{{period}}'}</code> <code>{'{{marks}}'}</code> (subject-wise, with ranks) <code>{'{{total}}'}</code> <code>{'{{max}}'}</code> <code>{'{{percent}}'}</code> <code>{'{{rank_line}}'}</code> (class rank + movement) <code>{'{{monthly_line}}'}</code> <code>{'{{scorecard_link}}'}</code> <code>{'{{student_name}}'}</code> <code>{'{{section}}'}</code> <code>{'{{batch}}'}</code>. On the Meta Cloud API the approved template <code>gcm_marks_report</code> is sent instead, with a “View score card” button.</>}>
        <textarea className="input h-56 font-mono text-[13px]" value={draft.template} onChange={(e) => set({ template: e.target.value })} />
      </Field>
      {draft.template.trim() !== defaultTemplate.trim() && <button type="button" className="btn-ghost text-xs" onClick={() => set({ template: defaultTemplate })}>Reset message to default</button>}
    </div>
  );
}
