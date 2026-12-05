import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, fmtDuration } from '../api';
import { Badge, Card, Field, useLoad, useToast } from './ui';

interface Group {
  source: 'api' | 'campaign' | 'other'; campaign_id: number | null; campaign_name: string | null; campaign_status: string | null;
  key_name: string | null; waiting: number; oldest: string; later: number;
}
interface Summary { groups: Group[]; waiting: number; sending: number; settings: { apiExpireMinutes: number; campaignMaxWaitHours: number } }
type Scope = { scope: 'all' } | { scope: 'api' } | { scope: 'other' } | { scope: 'campaign'; campaignId: number };

const age = (iso: string) => fmtDuration(Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000)));

/** Messages still waiting to go out: clear them in one go, or have old ones dropped automatically. */
export function QueueCard({ onChange }: { onChange?: () => void }) {
  const toast = useToast();
  const q = useLoad(() => api.get<Summary>('/queue'), [], 10_000);
  const [busy, setBusy] = useState(false);
  const [limit, setLimit] = useState<string | null>(null);
  useEffect(() => { if (q.data && limit === null) setLimit(String(q.data.settings.campaignMaxWaitHours)); }, [q.data]);
  if (!q.data) return null;
  const d = q.data;

  // API messages come grouped per key; show one row per kind of source
  const api_ = d.groups.filter((g) => g.source === 'api');
  const rows: { key: string; label: React.ReactNode; waiting: number; oldest: string; later: number; scope: Scope }[] = [
    ...(api_.length ? [{
      key: 'api', label: <>API <span className="text-xs text-slate-500">({[...new Set(api_.map((g) => g.key_name))].join(', ')})</span></>,
      waiting: api_.reduce((a, g) => a + g.waiting, 0), oldest: api_.map((g) => g.oldest).sort()[0], later: api_.reduce((a, g) => a + g.later, 0), scope: { scope: 'api' } as Scope,
    }] : []),
    ...d.groups.filter((g) => g.source === 'campaign').map((g) => ({
      key: `c${g.campaign_id}`, label: <><Link to={`/campaigns/${g.campaign_id}`} className="font-medium text-brand-700 hover:underline">{g.campaign_name}</Link>{g.campaign_status === 'paused' && <Badge tone="amber">paused</Badge>}</>,
      waiting: g.waiting, oldest: g.oldest, later: g.later, scope: { scope: 'campaign', campaignId: g.campaign_id! } as Scope,
    })),
    ...d.groups.filter((g) => g.source === 'other').map((g) => ({
      key: 'other', label: <>Other <span className="text-xs text-slate-500">(test sends, alerts)</span></>, waiting: g.waiting, oldest: g.oldest, later: g.later, scope: { scope: 'other' } as Scope,
    })),
  ];

  const clear = async (scope: Scope, what: string, n: number) => {
    if (!confirm(`Clear ${n} waiting message${n === 1 ? '' : 's'} (${what})?\n\nThey will not be sent. They stay in the reports as "skipped". Messages already being sent are not affected.`)) return;
    setBusy(true);
    try { const r = await api.post('/queue/clear', scope); toast(`${r.cleared} message${r.cleared === 1 ? '' : 's'} cleared`); q.reload(); onChange?.(); }
    catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  };
  const saveLimits = async () => {
    setBusy(true);
    try {
      const r = await api.put<Summary>('/queue/settings', { campaignMaxWaitHours: Number(limit) });
      q.setData(r); setLimit(String(r.settings.campaignMaxWaitHours)); toast('Saved');
    } catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  };
  const dirty = limit !== null && Number(limit) !== d.settings.campaignMaxWaitHours;
  const apiMins = d.settings.apiExpireMinutes;

  return (
    <Card title={<>Waiting to send {d.waiting > 0 && <Badge tone="amber">{d.waiting}</Badge>}</>}
      actions={d.waiting > 0 && <button className="rounded-lg border border-red-200 px-3 py-1.5 text-sm font-medium text-red-700 hover:bg-red-50" disabled={busy} onClick={() => clear({ scope: 'all' }, 'everything waiting', d.waiting)}>Clear everything waiting</button>}>
      {rows.length ? (
        <table className="table">
          <thead><tr><th>From</th><th className="text-right">Waiting</th><th>Oldest</th><th /></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.key}>
              <td className="flex flex-wrap items-center gap-1.5">{r.label}</td>
              <td className="text-right tabular-nums">{r.waiting}{r.later > 0 && <div className="text-[11px] text-slate-500">{r.later} scheduled later</div>}</td>
              <td className="text-xs text-slate-500">{age(r.oldest)} ago</td>
              <td className="text-right"><button className="text-xs text-red-600 hover:underline" disabled={busy} onClick={() => clear(r.scope, typeof r.label === 'string' ? r.label : r.key === 'api' ? 'API' : r.key === 'other' ? 'other' : 'this campaign', r.waiting)}>Clear</button></td>
            </tr>))}</tbody>
        </table>
      ) : <p className="text-sm text-slate-500">Nothing is waiting. {d.sending > 0 && `${d.sending} being sent right now.`}</p>}

      {limit !== null && (
        <div className="mt-4 border-t border-slate-100 pt-3">
          <p className="mb-2 text-sm text-slate-600">
            Old messages are dropped instead of sent late — e.g. after WhatsApp was down.
            API messages: {apiMins > 0 ? <>after <b>{apiMins} min</b></> : <b>never</b>} (<Link to="/settings?tab=api" className="text-brand-700 hover:underline">Settings → API</Link>).
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Campaign messages overdue by (hours, 0 = never)" hint="Daily limits can make campaigns wait on purpose">
              <input type="number" min={0} max={720} className="input w-28" value={limit} onChange={(e) => setLimit(e.target.value)} />
            </Field>
            {dirty && <button className="btn-primary" disabled={busy} onClick={saveLimits}>Save</button>}
          </div>
        </div>
      )}
    </Card>
  );
}
