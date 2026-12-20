import { useEffect, useState } from 'react';
import { api } from '../../api';
import { Badge, Card, ErrorNote, Field, useLoad, useToast } from '../../components/ui';

type Status = { url: string; hasKey: boolean; keyEnds: string; fromEnv: boolean };
type Test = { ok: boolean; key: string; scopes: string[]; classes: string[]; ratePerMin: number; students: number | null; missing: string[] };

/** Where the marks come from: UpMark's address and API key, and a button that checks them. */
export function UpmarkTab() {
  const toast = useToast();
  const st = useLoad(() => api.get<Status>('/upmark'), []);
  const [url, setUrl] = useState('');
  const [key, setKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<Test | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  useEffect(() => { if (st.data) setUrl(st.data.url); }, [st.data?.url]);

  const save = async () => {
    setSaving(true);
    try {
      await api.put('/upmark', { url, ...(key.trim() ? { apiKey: key.trim() } : {}) });
      setKey(''); st.reload(); toast('UpMark settings saved');
      run();
    } catch (e) { toast((e as Error).message, 'error'); } finally { setSaving(false); }
  };
  const run = async () => {
    setTesting(true); setTest(null); setTestError(null);
    try { setTest(await api.post<Test>('/upmark/test', {})); } catch (e) { setTestError((e as Error).message); } finally { setTesting(false); }
  };

  const s = st.data;
  return (
    <div className="space-y-5">
      <Card title="UpMark connection">
        {st.error && <ErrorNote error={st.error} />}
        <p className="mb-3 text-sm text-slate-600">
          Marks summaries read the approved marks, class ranks and averages from UpMark. The "View score card" button in the message opens the child's score card on UpMark.
        </p>
        <div className="space-y-3">
          <Field label="UpMark address"><input className="input" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://upmark.gcmconventschool.in" /></Field>
          <Field label="API key" hint={s?.hasKey ? `A key ending …${s.keyEnds} is saved${s.fromEnv ? ' (from the server environment)' : ''}. Paste a new one only to replace it.` : 'Create one in UpMark → Admin → API keys. It starts with upk_.'}>
            <input className="input font-mono" type="password" autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)} placeholder={s?.hasKey ? `upk_…${s.keyEnds}` : 'upk_live_…'} />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <button className="btn-primary" disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save'}</button>
            <button className="btn-secondary" disabled={testing || !s?.hasKey} onClick={run}>{testing ? 'Checking…' : 'Test connection'}</button>
            {s && (s.hasKey ? <Badge tone="green">key saved</Badge> : <Badge tone="amber">no key yet</Badge>)}
          </div>
        </div>
        {testError && <p className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{testError}</p>}
        {test && (
          <div className={`mt-3 rounded-lg border px-3 py-2 text-sm ${test.ok ? 'border-green-200 bg-green-50 text-green-800' : 'border-amber-200 bg-amber-50 text-amber-800'}`}>
            <p className="font-medium">{test.ok ? 'Connected' : 'Connected, but the key is missing permissions'} — key "{test.key}"</p>
            <ul className="mt-1 space-y-0.5 text-xs">
              {test.students !== null && <li>{test.students} active students in UpMark</li>}
              <li>Classes: {test.classes?.length ? test.classes.join(', ') : 'all'}</li>
              <li>Permissions: {test.scopes.join(', ')}</li>
              <li>Up to {test.ratePerMin} requests a minute</li>
              {test.missing.length > 0 && <li className="font-medium">Ask the UpMark admin to add: {test.missing.join(', ')}</li>}
            </ul>
          </div>
        )}
      </Card>
      <Card title="How it fits together">
        <ul className="list-disc space-y-1 pl-5 text-sm text-slate-600">
          <li>Only tests the UpMark admin has approved are sent. Drafts never go out.</li>
          <li>Students are matched on admission number, so both systems need the same numbers.</li>
          <li>Ranks are class-wide (all sections), as UpMark shows them. The fairness rules under Message types still decide when a rank is shown.</li>
          <li>Score card links go through this app (…/s/…) and then to UpMark, so the WhatsApp template never needs to change.</li>
        </ul>
      </Card>
    </div>
  );
}
