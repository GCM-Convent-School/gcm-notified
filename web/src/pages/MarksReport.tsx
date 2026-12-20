import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, fmtDate } from '../api';
import { Badge, Card, Field, Toggle, useLoad, useToast } from '../components/ui';
import { EngineSwitch } from '../components/engine';
import { ListPicker } from './CampaignEditor';
import type { GroupNode } from './Contacts';

interface RankSettings {
  rules: { minRanked: number; minEnteredPct: number; topPct: number };
  lines: { rankLine: string; bottomLine: string };
}

/**
 * Who sees a rank in marks messages (batch summaries and manual marks) and how the rank line reads.
 * Used to sit inside the Daily Marks Report, which is gone: recurring marks now run only as batch schedules.
 */
export function MarksRankSettings() {
  const toast = useToast();
  const st = useLoad(() => api.get<RankSettings>('/oneclick/marks-settings'), []);
  const [draft, setDraft] = useState<RankSettings | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (st.data && !draft) setDraft(st.data); }, [st.data]);
  if (!st.data || !draft) return <Card title="🏅 Ranks in marks messages"><p className="text-sm text-slate-500">{st.error ?? 'Loading…'}</p></Card>;
  const dirty = JSON.stringify(draft) !== JSON.stringify(st.data);
  const rules = (p: Partial<RankSettings['rules']>) => setDraft({ ...draft, rules: { ...draft.rules, ...p } });
  const lines = (p: Partial<RankSettings['lines']>) => setDraft({ ...draft, lines: { ...draft.lines, ...p } });
  const save = async () => {
    setBusy(true);
    try { const r = await api.put<RankSettings>('/oneclick/marks-settings', draft); st.setData(r); setDraft(r); toast('Rank rules saved'); }
    catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  };
  return (
    <Card title="🏅 Ranks in marks messages">
      <p className="mb-3 text-sm text-slate-600">
        Every marks message shows each subject's marks (the <b>average</b> when a subject had several tests) with its rank, the <b>class rank</b> and how it
        moved since the period before (<i>since last week</i> for a weekly batch), the <b>monthly average</b> with its grade and how it changed from last month,
        and a link to the child's <b>score card</b>. The rules below decide when a rank is fair to show.
      </p>
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="space-y-3">
          <div className="grid grid-cols-3 gap-3">
            <Field label="Rank only if ≥ students" hint="ranked in the section"><input type="number" className="input" min={2} value={draft.rules.minRanked} onChange={(e) => rules({ minRanked: Number(e.target.value) })} /></Field>
            <Field label="…and ≥ % of section" hint="else no rank line"><input type="number" className="input" min={0} max={100} value={draft.rules.minEnteredPct} onChange={(e) => rules({ minEnteredPct: Number(e.target.value) })} /></Field>
            <Field label="Show rank to top %" hint="the rest get the note"><input type="number" className="input" min={1} max={100} value={draft.rules.topPct} onChange={(e) => rules({ topPct: Number(e.target.value) })} /></Field>
          </div>
          <p className="text-xs text-slate-500">A student absent (0) in any of the tests gets their marks but no rank. Equal scores share a rank. Subject ranks follow the same rules.</p>
        </div>
        <div className="space-y-3">
          <Field label={`Rank line (top ${draft.rules.topPct}%)`} hint={<>Fields: <code>{'{{rank}}'}</code> <code>{'{{of}}'}</code> <code>{'{{section}}'}</code> <code>{'{{first_name}}'}</code> <code>{'{{rank_move}}'}</code> — the movement is added at the end when the line doesn't place it.</>}>
            <input className="input" value={draft.lines.rankLine} onChange={(e) => lines({ rankLine: e.target.value })} />
          </Field>
          <Field label={`Note instead of rank (bottom ${100 - draft.rules.topPct}%)`} hint="No rank number is ever shown to this group.">
            <textarea className="input h-20" value={draft.lines.bottomLine} onChange={(e) => lines({ bottomLine: e.target.value })} />
          </Field>
        </div>
      </div>
      {dirty && (
        <div className="mt-4 flex items-center justify-end gap-2">
          <button className="btn-ghost" onClick={() => setDraft(st.data ?? null)}>Undo changes</button>
          <button className="btn-primary" disabled={busy} onClick={save}>Save</button>
        </div>
      )}
    </Card>
  );
}

// ---------- manual: pick tests ----------
const today = () => new Date().toLocaleDateString('en-CA');
interface Test { plan: string; heldOn: string | null; name: string; course: string; type: string; class: string; section: string; results: number; size: number; sent: number; addedFrom: string; addedTo: string }
export interface MarksPick { plans: string[]; includeSent: boolean; from: string; to: string; dateField: 'added' | 'held'; groupIds: number[] }

/** Classes → dates (marks added / test held) → test types → tick tests. */
export function MarksPicker({ tree, minPct, onChange }: { tree: GroupNode[]; minPct: number; onChange: (p: MarksPick) => void }) {
  const [groupIds, setGroupIds] = useState<number[]>([]);
  const [from, setFrom] = useState(today());
  const [to, setTo] = useState(today());
  const [dateField, setDateField] = useState<'added' | 'held'>('added');
  const [found, setFound] = useState<{ tests: Test[]; types: string[]; testDates: boolean } | null>(null);
  const [types, setTypes] = useState<Set<string>>(new Set());
  const [plans, setPlans] = useState<Set<string>>(new Set());
  const [includeSent, setIncludeSent] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const find = async () => {
    setLoading(true); setError(null);
    try {
      const r = await api.post<{ tests: Test[]; types: string[]; testDates: boolean }>('/oneclick/marks/tests', { from, to, dateField, groupIds });
      setFound(r); setTypes(new Set());
      setPlans(new Set(r.tests.filter((t) => t.sent < t.results).map((t) => t.plan)));
    } catch (e) { setError((e as Error).message); setFound(null); } finally { setLoading(false); }
  };
  const shown = useMemo(() => (found?.tests ?? []).filter((t) => !types.size || types.has(t.type)), [found, types]);
  const picked = shown.filter((t) => plans.has(t.plan)).map((t) => t.plan);
  useEffect(() => { onChange({ plans: picked, includeSent, from, to, dateField, groupIds }); }, [picked.join(','), includeSent, from, to, dateField, groupIds.join(',')]);
  const flip = (p: string) => setPlans((s) => { const n = new Set(s); n.has(p) ? n.delete(p) : n.add(p); return n; });

  return (
    <div className="space-y-4">
      <div className="grid gap-4 md:grid-cols-3">
        <div className="md:col-span-3">
          <span className="label">Classes (empty = whole school)</span>
          <ListPicker tree={tree} ids={groupIds} onChange={setGroupIds} />
        </div>
        <Field label="From"><input type="date" className="input" value={from} onChange={(e) => { setFrom(e.target.value); if (e.target.value > to) setTo(e.target.value); }} /></Field>
        <Field label="To"><input type="date" className="input" value={to} min={from} onChange={(e) => setTo(e.target.value)} /></Field>
        <div>
          <span className="label">Dates mean</span>
          <div className="flex gap-1 rounded-lg bg-slate-100 p-1 text-sm">
            {([['added', 'Marks added'], ['held', 'Test held']] as const).map(([k, l]) => (
              <button key={k} type="button" onClick={() => setDateField(k)} className={`flex-1 rounded-md px-2 py-1 ${dateField === k ? 'bg-white font-medium shadow-sm' : 'text-slate-600'}`}>{l}</button>))}
          </div>
        </div>
      </div>
      <button className="btn-secondary" disabled={loading} onClick={find}>{loading ? 'Looking in Frappe…' : found ? '↻ Find tests again' : 'Find tests'}</button>
      {error && <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}
        {error.includes('Assessment Plan') && <p className="mt-1 text-xs">"Test held" needs Frappe → Role Permission Manager → Assessment Plan → role <b>GCM Notified Reader</b> → <b>Read</b>. "Marks added" works without it.</p>}</div>}

      {found && (!found.tests.length ? <p className="text-sm text-slate-500">No tests with marks for these dates and classes.</p> : (
        <div className="space-y-2">
          {found.types.length > 1 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-slate-500">Type:</span>
              {found.types.map((t) => (
                <button key={t} type="button" onClick={() => setTypes((s) => { const n = new Set(s); n.has(t) ? n.delete(t) : n.add(t); return n; })}
                  className={`rounded-full px-3 py-1 text-xs ${types.has(t) ? 'bg-brand-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>{t}</button>))}
            </div>
          )}
          {!found.testDates && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              Test dates are not shown: in Frappe, give the role <b>GCM Notified Reader</b> <b>Read</b> on <b>Assessment Plan</b> (Role Permission Manager). This also turns on "Test held".
            </p>
          )}
          <div className="flex items-center gap-2 text-xs">
            <span className="text-slate-500">{picked.length} of {shown.length} tests ticked</span>
            <button className="btn-ghost px-2 py-0.5 text-xs" onClick={() => setPlans(new Set([...plans, ...shown.map((t) => t.plan)]))}>Tick all</button>
            <button className="btn-ghost px-2 py-0.5 text-xs" onClick={() => setPlans(new Set([...plans].filter((p) => !shown.some((t) => t.plan === p))))}>Clear</button>
          </div>
          <div className="max-h-72 overflow-auto rounded-lg border border-slate-100">
            <table className="table">
              <thead className="sticky top-0 bg-white"><tr><th className="w-8" /><th>Test</th><th>Section</th>{found.testDates && <th>Test date</th>}<th>Marks entered</th><th>Added</th><th>Sent</th></tr></thead>
              <tbody>{shown.map((t) => {
                const partial = t.size > 0 && t.results * 100 < t.size * minPct;
                return (
                  <tr key={t.plan} className="cursor-pointer" onClick={() => flip(t.plan)}>
                    <td><input type="checkbox" checked={plans.has(t.plan)} onChange={() => flip(t.plan)} onClick={(e) => e.stopPropagation()} aria-label={`Tick ${t.name}`} /></td>
                    <td><div className="font-medium">{t.course || t.name}</div><div className="text-xs text-slate-500">{t.type}</div></td>
                    <td className="text-xs">{t.section}</td>
                    {found.testDates && <td className="text-xs">{t.heldOn ?? '—'}</td>}
                    <td className="text-sm tabular-nums">{t.results}{t.size ? `/${t.size}` : ''} {partial && <Badge tone="amber">incomplete — no ranks</Badge>}</td>
                    <td className="text-xs text-slate-500">{t.addedFrom === t.addedTo ? t.addedFrom : `${t.addedFrom} → ${t.addedTo}`}</td>
                    <td>{t.sent ? <Badge tone={t.sent >= t.results ? 'green' : 'amber'}>{t.sent >= t.results ? 'sent' : `${t.sent} sent`}</Badge> : <span className="text-xs text-slate-400">—</span>}</td>
                  </tr>);
              })}</tbody>
            </table>
          </div>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={includeSent} onChange={(e) => setIncludeSent(e.target.checked)} />
            Include marks already sent <span className="text-xs text-slate-500">(a full statement; otherwise parents only get what they have not had yet)</span></label>
        </div>
      ))}
    </div>
  );
}
