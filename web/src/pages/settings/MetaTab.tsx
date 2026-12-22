import { useEffect, useState } from 'react';
import { api, fmtDate } from '../../api';
import { Badge, Card, Field, Fold, useLoad, useToast } from '../../components/ui';
import { loadMeta, MetaConfig, MetaNumber, MetaTemplate, setMetaCache, STATUS_TONE, statusText, useMeta } from '../../components/engine';

/** Settings → Meta Cloud API: the connection (numbers, receiving, Meta app) or the templates to get approved. */
export function MetaTab({ view }: { view: 'connection' | 'templates' }) {
  const meta = useMeta();
  const toast = useToast();
  const [form, setForm] = useState({ phoneNumberId: '', wabaId: '', accessToken: '', appSecret: '', apiVersion: 'v21.0', perSecond: 5 });
  const [busy, setBusy] = useState('');
  const [tested, setTested] = useState<{ number: string; name: string; quality: string; limit: string | null } | null>(null);
  useEffect(() => { loadMeta().catch((e) => toast((e as Error).message, 'error')); }, []);
  // Choosing a sender changes only the phone number ID: keep any unsaved edits in the other fields
  useEffect(() => { if (meta) setForm((f) => ({ ...f, phoneNumberId: meta.config.phoneNumberId })); }, [meta?.config.phoneNumberId]);
  useEffect(() => {
    if (meta) setForm((f) => ({ ...f, wabaId: meta.config.wabaId, apiVersion: meta.config.apiVersion, perSecond: meta.config.perSecond }));
  }, [meta?.config.wabaId, meta?.config.apiVersion, meta?.config.perSecond]);
  if (!meta) return <Card title="Meta Cloud API"><p className="text-sm text-slate-500">Loading…</p></Card>;
  const c = meta.config;

  const act = async <T,>(key: string, fn: () => Promise<T>, ok?: (r: T) => string) => {
    setBusy(key);
    try { const r = await fn(); if (ok) toast(ok(r)); return r; }
    catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(''); }
  };
  const save = () => act('save', async () => {
    const config = await api.put<MetaConfig>('/meta', form);
    setMetaCache({ config });
    setForm((f) => ({ ...f, accessToken: '', appSecret: '' }));
    return config;
  }, () => 'Saved');
  const test = () => act('test', async () => { const r = await api.post('/meta/test'); setTested(r); return r; }, (r: any) => `Connected: ${r.number} (${r.name})`);
  const sync = () => act('sync', async () => { const templates = await api.post<MetaTemplate[]>('/meta/templates/sync'); setMetaCache({ templates }); return templates; }, () => 'Template status updated from Meta');
  const submit = (t: MetaTemplate) => {
    if (t.note && /MARKETING/.test(t.note) && t.category === 'UTILITY' && !confirm(`${t.note}\n\nSubmit "${t.name}" anyway?`)) return;
    if (t.category === 'MARKETING' && !confirm(`"${t.name}" is a greeting, so Meta files it under MARKETING (costlier, and parents can turn marketing off). Submit anyway?`)) return;
    act(`submit-${t.name}`, async () => { const templates = await api.post<MetaTemplate[]>(`/meta/templates/${t.name}/submit`); setMetaCache({ templates }); return templates; },
      () => `"${t.name}" sent to Meta for approval — usually reviewed within minutes to a day`);
  };
  // Re-read the whole config afterwards (not a copy from before the request): the sender, "ready" and engines may have changed
  const findNumbers = () => act('numbers', async () => { const n = await api.post<MetaNumber[]>('/meta/numbers/refresh'); await loadMeta(); return n; }, (n) => `${n.filter((x) => x.seen_in_account).length} number${n.filter((x) => x.seen_in_account).length === 1 ? '' : 's'} in this WhatsApp account`);
  const makeSender = (n: MetaNumber) => act(`sender-${n.phone_number_id}`, async () => { const r = await api.put<MetaNumber[]>('/meta/numbers/sender', { phoneNumberId: n.phone_number_id }); await loadMeta(); return r; },
    () => `Notifications now go from ${n.display_phone ?? n.phone_number_id}`);
  const copy = (text: string, what: string) => navigator.clipboard.writeText(text).then(() => toast(`${what} copied`));
  const set = (k: keyof typeof form, v: string | number) => setForm({ ...form, [k]: v });

  if (view === 'templates') return (
      <Card title="Templates for approval" actions={<button className="btn-secondary" disabled={!!busy || !c.ready} onClick={sync}>{busy === 'sync' ? 'Checking…' : '↻ Check status'}</button>}>
        <p className="mb-4 text-sm text-slate-600">
          Meta only delivers pre-approved templates to parents who have not written first. Marks and fee templates are plain facts about the parent's own child,
          so they are submitted as <b>UTILITY</b> (cheapest, can't be muted as marketing). The <code>{'{{1}}'}</code> slots are filled from the same data (UpMark for marks, Frappe for fees and birthdays) as the WAHA messages.
        </p>
        <div className="space-y-4">
          {meta.templates.map((t) => (
            <div key={t.name} className="rounded-xl border border-slate-200 p-4">
              <div className="flex flex-wrap items-center gap-2">
                <code className="text-sm font-semibold text-slate-900">{t.name}</code>
                <Badge tone={t.category === 'UTILITY' ? 'blue' : 'violet'}>{t.metaCategory && t.metaCategory !== t.category ? `${t.metaCategory} (Meta changed it)` : t.category}</Badge>
                <Badge tone={STATUS_TONE[t.status] ?? 'slate'}>{statusText(t.status)}</Badge>
                <span className="text-xs text-slate-500">{t.language} · for {t.uses.join(', ')}</span>
                <span className="ml-auto" />
                {(t.status === 'NOT_SUBMITTED' || t.status === 'REJECTED') && (
                  <button className="btn-primary px-3 py-1 text-xs" disabled={!!busy || !c.ready} onClick={() => submit(t)}>
                    {busy === `submit-${t.name}` ? 'Submitting…' : t.status === 'REJECTED' ? 'Submit again' : 'Submit to Meta'}</button>)}
              </div>
              {t.reason && <p className="mt-2 text-xs text-red-700">Meta's reason: {t.reason}</p>}
              {t.note && <p className="mt-2 text-xs text-amber-700">{t.note}</p>}
              <div className="mt-3 grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,15rem)]">
                <div className="whitespace-pre-wrap rounded-lg bg-[#d9fdd3] px-3 py-2 text-sm text-slate-800">
                  {t.body.split(/({{\d+}})/).map((p, i) => /^{{\d+}}$/.test(p)
                    ? <mark key={i} className="rounded bg-white/70 px-0.5 text-slate-900" title={t.params[Number(p.slice(2, -2)) - 1]?.expr}>{t.params[Number(p.slice(2, -2)) - 1]?.example}</mark>
                    : <span key={i}>{p}</span>)}
                  {t.footer && <div className="mt-1 text-xs text-slate-500">{t.footer}</div>}
                  {t.button && <div className="mt-2 border-t border-black/10 pt-1.5 text-center text-sm font-medium text-sky-700" title={t.button.url}>🔗 {t.button.text}</div>}
                </div>
                <table className="self-start text-xs">
                  <tbody>{t.params.map((p) => (
                    <tr key={p.n}><td className="pr-2 align-top font-mono text-slate-500">{`{{${p.n}}}`}</td><td className="break-all align-top font-mono text-slate-700">{p.expr}</td></tr>))}
                    {t.button && <tr><td className="pr-2 align-top text-slate-500">button</td><td className="break-all align-top font-mono text-slate-700">{t.button.url}</td></tr>}</tbody>
                </table>
              </div>
              {t.checkedAt && <p className="mt-2 text-[11px] text-slate-400">Checked {fmtDate(t.checkedAt)}</p>}
            </div>
          ))}
        </div>
        <p className="mt-4 text-xs text-slate-500">
          Rather do it by hand? In WhatsApp Manager → Message templates → Create, pick <b>Utility</b>, use the same name and language (English, <code>en</code>), and paste the text
          exactly — the app finds it by name. Templates Meta doesn't have yet are submitted automatically, and their status is re-checked every 30 minutes.
        </p>
      </Card>
  );

  // Until it is fully set up, the Meta app's fields come first
  const setUp = c.ready && c.hasAppSecret;
  const app = (
      <Card title="Meta app" actions={<Badge tone={c.ready ? 'green' : 'amber'}>{c.ready ? 'Set up' : 'Not set up'}</Badge>}>
        <p className="mb-4 text-sm text-slate-600">
          From <b>Meta Business Suite → WhatsApp Manager</b> and your app on <b>developers.facebook.com</b> (WhatsApp → API Setup). Use a
          <b> System User</b> token with <code>whatsapp_business_messaging</code> and <code>whatsapp_business_management</code> — temporary tokens expire in 24 hours.
        </p>
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Phone number ID" hint="Not the phone number itself — the long ID next to it. With several numbers, pick the sender below instead."><input className="input font-mono" value={form.phoneNumberId} onChange={(e) => set('phoneNumberId', e.target.value)} placeholder="1234567890123456" /></Field>
          <Field label="WhatsApp Business Account ID"><input className="input font-mono" value={form.wabaId} onChange={(e) => set('wabaId', e.target.value)} placeholder="1234567890123456" /></Field>
          <Field label="Access token" hint={c.hasToken ? `Saved (ends in …${c.tokenEnds}). Leave empty to keep it.` : 'Stored on the server only; never shown again.'}>
            <input className="input font-mono" type="password" autoComplete="off" value={form.accessToken} onChange={(e) => set('accessToken', e.target.value)} placeholder={c.hasToken ? '••••••••  (saved)' : 'EAAG…'} />
          </Field>
          <Field label="App secret" hint={c.hasAppSecret ? 'Saved. Leave empty to keep it.' : 'App settings → Basic. Needed to trust delivery receipts and STOP replies.'}>
            <input className="input font-mono" type="password" autoComplete="off" value={form.appSecret} onChange={(e) => set('appSecret', e.target.value)} placeholder={c.hasAppSecret ? '••••••••  (saved)' : ''} />
          </Field>
          <Field label="Graph API version"><input className="input w-32 font-mono" value={form.apiVersion} onChange={(e) => set('apiVersion', e.target.value)} /></Field>
          <Field label="Messages per second" hint="Meta allows far more; a gentle pace keeps the number's quality rating safe">
            <input className="input w-32" type="number" min={1} max={50} value={form.perSecond} onChange={(e) => set('perSecond', Number(e.target.value))} />
          </Field>
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button className="btn-primary" disabled={!!busy} onClick={save}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
          <button className="btn-secondary" disabled={!!busy || !c.ready} onClick={test}>{busy === 'test' ? 'Checking…' : 'Test connection'}</button>
          {tested && <span className="text-sm text-slate-600">✓ {tested.number} · {tested.name} · quality {tested.quality?.toLowerCase() ?? '?'}{tested.limit ? ` · ${tested.limit.replace('TIER_', '')} people/day` : ''}</span>}
          {!c.sendingEnabled && <Badge tone="amber">dry-run: nothing is really sent</Badge>}
        </div>
      </Card>
  );
  return (
    <div className="space-y-5">
      {!setUp && app}

      <ReceivingCard hasAppSecret={c.hasAppSecret} />

      <Card title="Numbers in this WhatsApp account" actions={<button className="btn-secondary" disabled={!!busy || !c.hasToken || !c.wabaId} onClick={findNumbers}>{busy === 'numbers' ? 'Looking…' : '↻ Find numbers'}</button>}>
        <p className="mb-3 text-sm text-slate-600">
          Every number here receives parents' replies into the <b>Inbox</b>, and a reply always goes back from the number the parent wrote to.
          Notifications (marks, fees, birthdays) go from the number marked <b>Sends notifications</b>.
        </p>
        {!c.numbers?.length ? <p className="text-sm text-slate-500">{c.hasToken && c.wabaId ? 'Click "Find numbers" to list them.' : 'Save the account ID and access token first.'}</p> : (
          <div className="divide-y divide-slate-100 rounded-lg border border-slate-200">
            {c.numbers.map((n) => (
              <div key={n.phone_number_id} className={`flex flex-wrap items-center gap-3 px-3 py-2.5 ${n.seen_in_account ? '' : 'opacity-50'}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-slate-900">{n.display_phone ?? 'Unknown number'} {n.verified_name && <span className="font-normal text-slate-500">· {n.verified_name}</span>}</div>
                  <div className="font-mono text-[11px] text-slate-400">ID {n.phone_number_id}</div>
                  {n.test_number && <div className="text-xs text-amber-700">Meta test number — can only message the up to 5 numbers verified under API Setup → To. Replies to it still reach the Inbox.</div>}
                  {!n.seen_in_account && <div className="text-xs text-red-600">Not found in this WhatsApp account — it can't send notifications. ↻ Find numbers checks again.</div>}
                  {n.name_status && !['APPROVED', 'AVAILABLE_WITHOUT_REVIEW', 'NONE'].includes(n.name_status) && <div className="text-xs text-amber-700">
                    {n.name_status === 'PENDING_REVIEW' ? 'Display name is being reviewed by Meta.'
                      : n.name_status === 'DECLINED' ? 'Meta declined this display name. If you have asked for a new name, it may still be in review — WhatsApp Manager → Phone numbers shows it.'
                      : `Display name: ${n.name_status.toLowerCase().replace(/_/g, ' ')}`}
                  </div>}
                </div>
                {n.quality && <Badge tone={n.quality === 'GREEN' ? 'green' : n.quality === 'YELLOW' ? 'amber' : n.quality === 'RED' ? 'red' : 'slate'}>quality {n.quality.toLowerCase()}</Badge>}
                {n.status && <Badge tone={n.status === 'CONNECTED' ? 'green' : 'slate'}>{n.status.toLowerCase()}</Badge>}
                {n.sends ? <Badge tone="green">✓ Sends notifications</Badge>
                  : <button className="btn-secondary px-3 py-1 text-xs" disabled={!!busy || !n.seen_in_account} onClick={() => makeSender(n)}>Send notifications from this</button>}
              </div>
            ))}
          </div>
        )}
      </Card>

      {setUp && app}

      <Fold title="Webhook details" hint="Only needed to set up receiving by hand, instead of with Connect receiving.">
        <p className="mb-3 text-sm text-slate-600">In your Meta app: <b>WhatsApp → Configuration → Webhook → Edit</b>, paste these two, then <b>Manage</b> and subscribe to <code>messages</code> and <code>message_template_status_update</code>.</p>
        <div className="space-y-2">
          {([['Callback URL', c.webhookUrl], ['Verify token', c.verifyToken]] as const).map(([l, v]) => (
            <div key={l} className="flex items-center gap-2">
              <span className="w-28 shrink-0 text-xs text-slate-500">{l}</span>
              <code className="min-w-0 flex-1 truncate rounded bg-slate-50 px-2 py-1.5 text-xs">{v}</code>
              <button className="btn-ghost px-2 py-1 text-xs" onClick={() => copy(v, l)}>Copy</button>
            </div>))}
        </div>
        {!c.hasAppSecret && <p className="mt-3 text-xs text-amber-700">Save the App secret above — until then the app ignores webhook calls (it cannot tell they really come from Meta).</p>}
      </Fold>
    </div>
  );
}

interface Receiving {
  app: { id: string; name: string } | null; error: string | null; webhookLastAt: string | null; messageLastAt: string | null;
  steps: { key: 'secret' | 'callback' | 'account' | 'message'; ok: boolean | null; label: string; detail: string }[];
  dropped: { at: string; why: 'no_secret' | 'bad_signature' } | null;
}

/** What a parent's message to a Meta number needs to reach the Inbox, checked at Meta, with a button that sets up what the app can. */
function ReceivingCard({ hasAppSecret }: { hasAppSecret: boolean }) {
  const toast = useToast();
  const r = useLoad(() => api.get<Receiving>('/meta/receiving'), [hasAppSecret]);
  const [busy, setBusy] = useState(false);
  const connect = async () => {
    if (!confirm('Connect receiving?\n\nThis changes the Meta app: its WhatsApp webhook will point to this app (replacing any other address), and the WhatsApp account is linked to it.')) return;
    setBusy(true);
    try { await api.post('/meta/receiving/connect'); toast('Receiving is connected at Meta'); } catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); r.reload(); }
  };
  const d = r.data;
  const todo = d?.steps.some((s) => (s.key === 'callback' || s.key === 'account') && !s.ok);
  return (
    <Card title="Receiving messages (Inbox)" actions={<button className="btn-secondary" onClick={r.reload}>↻ Check again</button>}>
      <p className="mb-3 text-sm text-slate-600">What a parent's message to a Meta number needs to reach the <b>Inbox</b>. Delivery ticks and STOP replies need the same.</p>
      {r.error && <p className="text-sm text-red-700">{r.error}</p>}
      {!d ? !r.error && <p className="text-sm text-slate-500">Checking with Meta…</p> : (
        <>
          <ol className="space-y-2">
            {d.steps.map((s) => (
              <li key={s.key} className="flex gap-2 text-sm">
                <span aria-label={s.ok ? 'done' : s.ok === false ? 'to fix' : 'not known yet'}>{s.ok ? '✅' : s.ok === false ? '❌' : '⏳'}</span>
                <span><span className="font-medium text-slate-900">{s.label}</span>
                  {s.key === 'message' && d.messageLastAt && <span className="text-slate-500"> — last one {fmtDate(d.messageLastAt)}</span>}
                  {s.detail && <span className="block break-words text-xs text-slate-600">{s.detail}</span>}</span>
              </li>))}
          </ol>
          {d.error && <p className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{d.error}</p>}
          {d.dropped && <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            A call to the webhook was dropped on {fmtDate(d.dropped.at)}: {d.dropped.why === 'no_secret' ? 'no App secret is saved.' : 'its signature did not match. If it came from Meta, the saved App secret is not this app’s.'}</p>}
          {todo && <button className="btn-primary mt-3" disabled={busy || !hasAppSecret} title={hasAppSecret ? '' : 'Save the App secret first'} onClick={connect}>{busy ? 'Connecting…' : 'Connect receiving'}</button>}
          {d.app && <p className="mt-3 text-xs text-slate-500">Meta app: {d.app.name} ({d.app.id})</p>}
        </>
      )}
    </Card>
  );
}
