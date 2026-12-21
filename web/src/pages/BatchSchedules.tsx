import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, fmtDate } from '../api';
import { Badge, Card, Field, Modal, Toggle, useLoad, useToast } from '../components/ui';
import { EngineSwitch } from '../components/engine';
import { ListPicker } from './CampaignEditor';
import type { GroupNode } from './Contacts';

type Recurrence = { mode: 'weekly'; days: number[] } | { mode: 'every'; every: number; start: string } | { mode: 'monthly'; day: number | 'last' };
interface RunSummary { students?: number; messages?: number; tests?: string[]; period?: string; error?: string; retryAt?: string; sendAt?: string | null }
interface LastRun { id: number; started_at: string; ok: boolean | null; manual: boolean; campaign_id: number | null; summary: RunSummary | null }
interface Batch {
  id: number; name: string; groupIds: number[]; classes: string[]; recurrence: Recurrence; time: string; prepareTime: string | null; skipHolidays: boolean;
  enabled: boolean; template: string; description: string; running: boolean; nextRuns: string[]; lastRun: LastRun | null;
}
interface BatchRun extends LastRun { schedule_id: number; name: string; since: string | null; until: string | null }
interface List { defaultTemplate: string; schedules: Batch[]; runs: BatchRun[] }
interface Draft { id: number | null; name: string; groupIds: number[]; recurrence: Recurrence; time: string; prepareTime: string | null; skipHolidays: boolean; enabled: boolean; template: string }

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const today = () => new Date().toLocaleDateString('en-CA');
const shortDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const ordinal = (n: number) => `${n}${[11, 12, 13].includes(n % 100) ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;

/** "Every 14 days from 18 Dec · Fri 17:00", "Every Mon + Thu · 09:30", "Monthly on the 1st · 08:00". */
export function whenText(r: Recurrence, time: string, prepareTime?: string | null): string {
  if (prepareTime) return `${whenText(r, time)} (prepared from ${prepareTime})`;
  if (r.mode === 'weekly') return `${r.days.length === 7 ? 'Every day' : `Every ${r.days.map((d) => DAYS[d]).join(' + ')}`} · ${time}`;
  if (r.mode === 'every') {
    const wd = r.every % 7 === 0 ? `${DAYS[new Date(`${r.start}T12:00:00Z`).getUTCDay()]} ` : '';
    return `${r.every === 1 ? 'Every day' : `Every ${r.every} days`} from ${shortDay(r.start)} · ${wd}${time}`;
  }
  return `Monthly on the ${r.day === 'last' ? 'last day' : ordinal(r.day)} · ${time}`;
}

const hhmm = (iso: string) => new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false });
const runResult = (r: LastRun) => r.ok === null ? <Badge tone="amber">running</Badge>
  : !r.ok && r.summary?.retryAt ? <span className="text-xs text-amber-700">could not prepare — {r.summary.error}; tried again at {hhmm(r.summary.retryAt)}</span>
  : !r.ok ? <span className="text-xs text-red-600">failed — {r.summary?.error}</span>
    : r.summary?.students && r.summary.sendAt ? <span className="text-sm">{r.summary.students} students · {r.summary.messages} msgs · sent from {hhmm(r.summary.sendAt)}</span>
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
  const [planning, setPlanning] = useState(false);
  if (!st.data) return <Card title="🧩 Batch schedules"><p className="text-sm text-slate-500">{st.error ?? 'Loading…'}</p></Card>;
  const { schedules, runs, defaultTemplate } = st.data;

  const add = () => setDraft({ id: null, name: '', groupIds: [], recurrence: { mode: 'weekly', days: [5] }, time: '17:00', prepareTime: null, skipHolidays: true, enabled: true, template: defaultTemplate });
  const edit = (b: Batch) => setDraft({ id: b.id, name: b.name, groupIds: b.groupIds, recurrence: b.recurrence, time: b.time, prepareTime: b.prepareTime, skipHolidays: b.skipHolidays, enabled: b.enabled, template: b.template });
  const call = async (id: number | 'save', fn: () => Promise<unknown>, msg?: string) => {
    setBusy(id);
    try { await fn(); if (msg) toast(msg); st.reload(); return true; } catch (e) { toast((e as Error).message, 'error'); st.reload(); return false; } finally { setBusy(null); }
  };
  const toggle = (b: Batch, on: boolean) => {
    if (on && !confirm(`Switch on "${b.name}"?\n\n${whenText(b.recurrence, b.time, b.prepareTime)}: parents of ${b.classes.join(', ')} get one marks summary per student.`)) return;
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
        <div className="flex gap-2">
          <button className="btn-secondary" onClick={() => setPlanning(true)}>🗓 Plan batches for me</button>
          <button className="btn-primary" onClick={add}>+ Add batch</button>
        </div>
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
                  <span className="text-sm text-slate-600">{whenText(b.recurrence, b.time, b.prepareTime)}</span>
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

      {planning && <PlanModal onClose={() => setPlanning(false)} onSaved={() => { setPlanning(false); st.reload(); }} />}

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

      <div className="grid gap-4 md:grid-cols-[auto_auto_1fr]">
        <Field label="Send at"><input type="time" className="input w-32" value={draft.time} onChange={(e) => set({ time: e.target.value })} /></Field>
        <Field label="Prepare the data" hint="Earlier on the same day">
          <div className="flex items-center gap-2">
            <input type="checkbox" checked={draft.prepareTime !== null} onChange={(e) => set({ prepareTime: e.target.checked ? '01:00' : null })} aria-label="Prepare the data earlier" />
            <input type="time" className="input w-32" disabled={draft.prepareTime === null} value={draft.prepareTime ?? ''} onChange={(e) => set({ prepareTime: e.target.value })} />
          </div>
        </Field>
        <div className="pt-6"><Toggle checked={draft.skipHolidays} onChange={(v) => set({ skipHolidays: v })} label="Skip school holidays" hint="A run on a holiday is skipped; its marks go in the next summary." /></div>
      </div>
      <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
        {whenText(r, draft.time, draft.prepareTime)} — each summary covers the tests approved in UpMark since this batch's last run (at most 31 days).
        {draft.prepareTime && <> The marks are read from UpMark at {draft.prepareTime} (tried again every 15 minutes for 2 hours if UpMark can't be reached) and parents get them at {draft.time}, even inside quiet hours.</>}
      </p>

      <Field label="Message (WAHA)" hint={<>Fields: <code>{'{{period}}'}</code> <code>{'{{marks}}'}</code> (subject-wise, with ranks) <code>{'{{total}}'}</code> <code>{'{{max}}'}</code> <code>{'{{percent}}'}</code> <code>{'{{rank_line}}'}</code> (class rank + movement) <code>{'{{monthly_line}}'}</code> <code>{'{{scorecard_link}}'}</code> <code>{'{{student_name}}'}</code> <code>{'{{section}}'}</code> <code>{'{{batch}}'}</code>. On the Meta Cloud API the approved template <code>gcm_marks_report</code> is sent instead, with a “View score card” button.</>}>
        <textarea className="input h-56 font-mono text-[13px]" value={draft.template} onChange={(e) => set({ template: e.target.value })} />
      </Field>
      {draft.template.trim() !== defaultTemplate.trim() && <button type="button" className="btn-ghost text-xs" onClick={() => set({ template: defaultTemplate })}>Reset message to default</button>}
    </div>
  );
}

interface PlanClassRow { name: string; groupId: number; groupLabel: string; students: number; inApp: number; sections: string[]; tests: number; preferred: number | null }
interface PlanDayRow { day: number; students: number; existing: { batch: string; class: string; students: number }[]; classes: PlanClassRow[] }
interface Plan { target: { min: number; max: number }; weeks: number; exclude: string[]; days: PlanDayRow[]; skipped: { name: string; students: number; reason: string }[]; warnings: string[] }
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * The batch planner: reads UpMark (class sizes, which weekday each class's tests get approved) and proposes one weekly batch
 * per day, Monday to Saturday, about 150–200 students a day, a class never split. Classes can be moved before saving;
 * saving adds ordinary batches (switched off) that the scheduler runs like any other.
 */
function PlanModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [exclude, setExclude] = useState('Nursery, LKG, UKG');
  const [prepareTime, setPrepareTime] = useState('01:00');
  const [time, setTime] = useState('05:00');
  const [plan, setPlan] = useState<Plan | null>(null);
  const [where, setWhere] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState<'plan' | 'save' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const analyse = async () => {
    setBusy('plan'); setError(null);
    try {
      const p = await api.post<Plan>('/oneclick/schedules/plan', { exclude: exclude.split(',').map((x) => x.trim()).filter(Boolean) });
      setPlan(p);
      setWhere(Object.fromEntries(p.days.flatMap((d) => d.classes.map((c) => [c.name, d.day]))));
    } catch (e) { setError((e as Error).message); } finally { setBusy(null); }
  };
  const classes = plan ? plan.days.flatMap((d) => d.classes) : [];
  const days = (plan?.days ?? []).map((d) => {
    const mine = classes.filter((c) => where[c.name] === d.day);
    const fixed = d.existing.reduce((a, x) => a + x.students, 0);
    return { ...d, mine, total: fixed + mine.reduce((a, c) => a + c.students, 0) };
  });
  const save = async () => {
    if (!plan) return;
    const body = { prepareTime, time, days: days.filter((d) => d.mine.length).map((d) => ({ day: d.day, groupIds: d.mine.map((c) => c.groupId), names: d.mine.map((c) => c.name) })) };
    if (!body.days.length) return toast('Nothing to save — every class is already in a batch', 'error');
    if (!confirm(`Add ${body.days.length} weekly batches (switched off)?\n\nEach prepares the marks at ${prepareTime} and sends at ${time} to both parents. Check them, then switch them on.`)) return;
    setBusy('save');
    try { const r = await api.post<{ created: string[] }>('/oneclick/schedules/plan/apply', body); toast(`${r.created.length} batches added — switch them on when ready`); onSaved(); }
    catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(null); }
  };
  const tone = (n: number) => (!plan ? 'slate' : n >= plan.target.min && n <= plan.target.max ? 'green' : 'amber');

  return (
    <Modal open onClose={onClose} title="Plan batches for me" wide>
      <div className="space-y-4">
        <p className="text-sm text-slate-600">
          Spreads the classes over Monday to Saturday so each day has about 150–200 students. A class is never split, and each class
          goes out once a week, preferably the day after its tests are usually approved in UpMark. Classes already in a batch stay where they are.
        </p>
        <div className="grid gap-3 md:grid-cols-[1fr_auto_auto]">
          <Field label="Leave out" hint="Comma separated"><input className="input" value={exclude} onChange={(e) => setExclude(e.target.value)} /></Field>
          <Field label="Prepare from"><input type="time" className="input w-32" value={prepareTime} onChange={(e) => setPrepareTime(e.target.value)} /></Field>
          <Field label="Send at"><input type="time" className="input w-32" value={time} onChange={(e) => setTime(e.target.value)} /></Field>
        </div>
        <button className="btn-secondary" disabled={busy !== null} onClick={analyse}>{busy === 'plan' ? 'Reading UpMark…' : plan ? '↻ Plan again' : 'Analyse classes'}</button>
        {error && <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

        {plan && (
          <>
            {plan.warnings.map((w) => <p key={w} className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">{w}</p>)}
            <div className="grid gap-3 md:grid-cols-3">
              {days.map((d) => (
                <div key={d.day} className="rounded-lg border border-slate-200 p-3">
                  <div className="flex items-center justify-between">
                    <span className="font-medium text-slate-900">{DAY_NAMES[d.day]}</span>
                    <Badge tone={tone(d.total)}>{d.total} students</Badge>
                  </div>
                  <ul className="mt-2 space-y-1.5">
                    {d.existing.map((x) => <li key={`${x.batch}-${x.class}`} className="text-xs text-slate-400">{x.class} · {x.students} — in “{x.batch}”</li>)}
                    {d.mine.map((c) => (
                      <li key={c.name} className="flex items-center gap-2 text-sm">
                        <span className="min-w-0 flex-1">
                          <span className="font-medium">{c.name}</span> <span className="text-xs text-slate-500">{c.students}{c.inApp < c.students ? ` (${c.inApp} in app)` : ''} · {c.sections.length} section{c.sections.length === 1 ? '' : 's'}</span>
                          {c.preferred !== null && <span className="block text-[11px] text-slate-400">tests usually approved {DAY_NAMES[(c.preferred + 6) % 7]}{c.preferred === 1 ? '/weekend' : ''}</span>}
                        </span>
                        <select className="input w-20 py-0.5 text-xs" value={where[c.name]} onChange={(e) => setWhere({ ...where, [c.name]: Number(e.target.value) })} aria-label={`Day for ${c.name}`}>
                          {plan.days.map((x) => <option key={x.day} value={x.day}>{DAY_NAMES[x.day].slice(0, 3)}</option>)}
                        </select>
                      </li>
                    ))}
                    {!d.mine.length && !d.existing.length && <li className="text-xs text-slate-400">No classes</li>}
                  </ul>
                </div>
              ))}
            </div>
            {plan.skipped.length > 0 && (
              <details className="text-xs text-slate-600">
                <summary className="cursor-pointer">{plan.skipped.length} classes not in this plan</summary>
                <ul className="mt-1 space-y-0.5">{plan.skipped.map((x) => <li key={x.name}>{x.name} ({x.students}) — {x.reason}</li>)}</ul>
              </details>
            )}
          </>
        )}
        <div className="flex items-center justify-end gap-2">
          <button className="btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={!plan || busy !== null} onClick={save}>{busy === 'save' ? 'Saving…' : 'Add these batches (off)'}</button>
        </div>
      </div>
    </Modal>
  );
}
