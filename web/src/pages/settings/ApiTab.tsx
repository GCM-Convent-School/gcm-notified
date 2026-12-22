import { useState } from 'react';
import { api, fmtDate } from '../../api';
import { Badge, Card, Field, Fold, Modal, statusTone, useLoad, useToast } from '../../components/ui';
import { Phone } from '../../components/phone';

const ERRORS: [number, string, string][] = [
  [400, 'invalid_phone · message_required · message_too_long · caption_too_long · invalid_image · invalid_image_url', 'Fix the request'],
  [400, 'invalid_params · template_with_image', 'Template: give one non-empty value per {{n}} slot; templates carry no image'],
  [401, 'missing_api_key · invalid_api_key', 'Check the key (or it was revoked)'],
  [404, 'number_not_found · image_not_found', 'The "number" or "image_id" you passed is not in GCM Notified'],
  [404, 'template_not_approved', 'No approved Meta template with that name / language — see GET /api/v1/templates'],
  [409, 'number_not_active · number_paused · opted_out', 'Pick another number / the person replied STOP'],
  [413, 'image_too_large', 'Images can be at most 5 MB'],
  [415, 'unsupported_image_type', 'Send a JPG, PNG or WEBP image'],
  [422, 'not_on_whatsapp · image_download_failed', 'The phone is not on WhatsApp / your image_url could not be downloaded'],
  [429, 'rate_limited', 'Too many requests this minute'],
  [503, 'no_active_number', 'No current active number — connect one in Numbers'],
  [503, 'meta_not_configured', 'The Meta Cloud API is not set up (Settings → Meta Cloud API)'],
];

function Code({ children }: { children: string }) {
  const toast = useToast();
  return (
    <div className="relative">
      <pre className="overflow-x-auto rounded-lg bg-slate-900 p-3 pr-16 text-xs leading-relaxed text-slate-100">{children}</pre>
      <button className="absolute right-2 top-2 rounded bg-white/10 px-2 py-1 text-[11px] text-white hover:bg-white/20"
        onClick={() => navigator.clipboard.writeText(children).then(() => toast('Copied'), () => toast('Copy failed', 'error'))}>Copy</button>
    </div>
  );
}

type Speed = 'urgent' | 'normal' | 'safe';
const SPEEDS: [Speed, string][] = [['urgent', 'Urgent'], ['normal', 'Normal (recommended)'], ['safe', 'Safe']];

export function ApiTab({ perMinute, onPerMinute, expireMinutes, onExpireMinutes, speed, onSpeed }: {
  perMinute: number; onPerMinute: (n: number) => void;
  expireMinutes: number; onExpireMinutes: (n: number) => void;
  speed: Speed; onSpeed: (s: Speed) => void;
}) {
  const toast = useToast();
  const keys = useLoad(() => api.get<any[]>('/api-keys'), []);
  const numbers = useLoad(() => api.get<any[]>('/api-keys/numbers'), []);
  const recent = useLoad(() => api.get<any[]>('/api-keys/recent'), [], 15_000);
  const queued = useLoad(() => api.get<{ total: number; oldest: string | null; byNumber: { number_id: number | null; label: string | null; meta: boolean; n: number; oldest: string }[] }>('/api-keys/queued'), [], 10_000);
  const [clearing, setClearing] = useState(false);
  const [name, setName] = useState('');
  const [created, setCreated] = useState<{ name: string; key: string } | null>(null);
  const base = `${location.origin}/api/v1`;
  const def = numbers.data?.find((n) => n.default);

  const create = async () => {
    try { const k = await api.post('/api-keys', { name }); setCreated(k); setName(''); keys.reload(); } catch (e) { toast((e as Error).message, 'error'); }
  };
  const revoke = async (k: any) => {
    if (!confirm(`Revoke "${k.name}"? Anything using this key stops working immediately.`)) return;
    try { await api.del(`/api-keys/${k.id}`); keys.reload(); toast('Key revoked'); } catch (e) { toast((e as Error).message, 'error'); }
  };

  const clear = async (numberId?: number | 'meta', label?: string | null) => {
    const n = numberId === undefined ? queued.data?.total : numberId === 'meta' ? queued.data?.byNumber.filter((r) => r.meta).reduce((a, r) => a + r.n, 0)
      : queued.data?.byNumber.find((r) => r.number_id === numberId)?.n;
    if (!confirm(`Clear ${n} waiting message${n === 1 ? '' : 's'}${label ? ` for "${label}"` : ''}? They will not be sent. The systems that sent them are not told — they can send again if still needed.`)) return;
    setClearing(true);
    try {
      const r = await api.post<{ cleared: number }>('/api-keys/clear-queue', numberId === undefined ? {} : numberId === 'meta' ? { meta: true } : { number_id: numberId });
      toast(`Cleared ${r.cleared} message${r.cleared === 1 ? '' : 's'}`); queued.reload(); recent.reload();
    } catch (e) { toast((e as Error).message, 'error'); } finally { setClearing(false); }
  };

  return (
    <div className="space-y-5">
      <Card title="Waiting to send" actions={queued.data?.total ? (
        <button className="btn-danger" disabled={clearing} onClick={() => clear()}>Clear all {queued.data.total}</button>
      ) : undefined}>
        {queued.data?.total ? (
          <div className="space-y-3 text-sm">
            <p className="text-slate-600">
              <b>{queued.data.total}</b> API message{queued.data.total === 1 ? ' is' : 's are'} queued{queued.data.oldest && <> — the oldest since {fmtDate(queued.data.oldest)}</>}.
              They pile up while a number is disconnected, paused or at its daily limit. Clear them so they don't all go out at once when it's back.
            </p>
            <table className="table">
              <thead><tr><th>Number</th><th className="text-right">Waiting</th><th>Oldest</th><th /></tr></thead>
              <tbody>{queued.data.byNumber.map((r) => (
                <tr key={`${r.number_id ?? 0}-${r.meta}`}>
                  <td>{r.label ?? '—'}</td>
                  <td className="text-right tabular-nums">{r.n}</td>
                  <td className="text-xs text-slate-500">{fmtDate(r.oldest)}</td>
                  <td className="text-right">{(r.number_id !== null || r.meta) && <button className="btn-ghost text-xs" disabled={clearing} onClick={() => clear(r.meta ? 'meta' : r.number_id!, r.label)}>Clear</button>}</td>
                </tr>))}</tbody>
            </table>
          </div>
        ) : <p className="text-sm text-slate-500">Nothing waiting — every API message has gone out.</p>}
        <div className="mt-4 flex flex-wrap gap-4 border-t border-slate-100 pt-4">
          <Field label="Drop waiting messages after (minutes, 0 = never)">
            <input className="input w-28" type="number" min={0} max={1440} value={expireMinutes} onChange={(e) => onExpireMinutes(Number(e.target.value))} />
          </Field>
          <Field label="Pace of API messages">
            <select className="input w-56" value={speed} onChange={(e) => onSpeed(e.target.value as Speed)}>
              {SPEEDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </Field>
        </div>
        <p className="mt-2 text-xs text-slate-500">A message that can't go out in time is dropped (status <i>skipped</i>) rather than sent late. Senders can also pass <code>expires_in</code> (seconds) per message, e.g. 600 for a login code. The pace uses the delays and pauses of the speed preset in Messages → Speed &amp; safety.</p>
      </Card>

      <Card title="API keys" actions={<span className="text-xs text-slate-500">Keys are shown once, then stored only as a fingerprint</span>}>
        <div className="mb-4 flex flex-wrap items-end gap-2">
          <Field label="New key for"><input className="input w-64" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. School ERP, Website" onKeyDown={(e) => e.key === 'Enter' && name.trim() && create()} /></Field>
          <button className="btn-primary" disabled={!name.trim()} onClick={create}>Create key</button>
        </div>
        {keys.data?.length ? (
          <table className="table">
            <thead><tr><th>Name</th><th>Key</th><th>Created</th><th>Last used</th><th className="text-right">Messages</th><th /></tr></thead>
            <tbody>{keys.data.map((k) => (
              <tr key={k.id} className={k.revoked_at ? 'opacity-50' : ''}>
                <td className="font-medium">{k.name}</td>
                <td className="font-mono text-xs">{k.prefix}…</td>
                <td className="text-xs text-slate-500">{fmtDate(k.created_at)}</td>
                <td className="text-xs text-slate-500">{k.last_used_at ? fmtDate(k.last_used_at) : 'never'}</td>
                <td className="text-right tabular-nums">{k.sent}</td>
                <td className="text-right">{k.revoked_at ? <Badge>revoked</Badge> : <button className="text-xs text-red-600 hover:underline" onClick={() => revoke(k)}>Revoke</button>}</td>
              </tr>))}</tbody>
          </table>
        ) : <p className="text-sm text-slate-500">No keys yet. Create one for each system that sends messages, so each can be revoked on its own.</p>}
        <div className="mt-4 border-t border-slate-100 pt-4">
          <Field label="Requests per key per minute">
            <input className="input w-28" type="number" min={1} max={600} value={perMinute} onChange={(e) => onPerMinute(Number(e.target.value))} />
          </Field>
        </div>
      </Card>

      <Card title="Recent API messages">
        {recent.data?.length ? (
          <table className="table">
            <thead><tr><th>When</th><th>Key</th><th>To</th><th>From</th><th>Status</th></tr></thead>
            <tbody>{recent.data.map((m) => (
              <tr key={m.id}>
                <td className="text-xs text-slate-500">{fmtDate(m.created_at)}</td>
                <td className="text-xs">{m.key_name}{m.client_ref && <span className="ml-1 text-slate-400">#{m.client_ref}</span>}</td>
                <td><Phone value={m.phone} />{m.media_id && <a href={`/api/media/${m.media_id}`} target="_blank" rel="noreferrer" className="ml-1.5 text-xs text-brand-700 hover:underline" title="Sent with an image">🖼 image</a>}</td>
                <td className="text-xs">{m.number_label}{m.template && <div className="font-mono text-[11px] text-slate-500">{m.template}</div>}</td>
                <td><Badge tone={statusTone(m.status)}>{m.status}</Badge>{m.error && <div className="mt-0.5 text-xs text-slate-500">{m.error}</div>}</td>
              </tr>))}</tbody>
          </table>
        ) : <p className="text-sm text-slate-500">Nothing sent through the API yet.</p>}
      </Card>

      <Fold title="Developer guide" hint="How another system sends messages and templates, checks their status and clears its queue.">
        <div className="space-y-4 text-sm">
          <p className="text-slate-600">
            There are two ways to send: <b>a message</b> (your own text, optionally with an image) through the school's connected WhatsApp numbers (WAHA),
            or <b>an approved template</b> through the Meta Cloud API — see <i>Sending an approved template</i> below. Both use the same address, key, queue and status checks.
          </p>
          <p className="text-slate-600">
            Send a message via HTTP POST. You only need to pass the recipient's mobile number and message.
            The sender number is <b>automatically picked from any available connected WhatsApp number</b> using smart load balancing
            (prioritizing numbers with the highest remaining daily quota) unless you explicitly specify a sender number.
            {numbers.data ? def ? <> Recommended sender right now: <b>{def.label}</b> (<Phone value={def.phone} />).</> : <Badge tone="red">no current active number</Badge> : null}
          </p>
          <Code>{`curl -X POST ${base}/messages \\
  -H "Authorization: Bearer autosend_YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "phone": "9876543210",
    "message": "Dear Parent,\\n*School will remain closed tomorrow* due to heavy rain.\\n_— GCM Convent School_"
  }'`}</Code>
          <p className="text-xs text-slate-500">
            Webhook endpoints <code>POST ${base}/webhook</code> and <code>POST ${base}/webhook/send</code> are also supported.
            You can authenticate with <code>Authorization: Bearer &lt;key&gt;</code>, <code>x-api-key: &lt;key&gt;</code>, or query parameter <code>?token=&lt;key&gt;</code>.
          </p>
          <table className="table">
            <thead><tr><th className="w-28">Field</th><th>Meaning</th></tr></thead>
            <tbody>
              <tr><td className="font-mono text-xs">phone / mobile</td><td>Required. Recipient mobile in any format (98765 43210, +91…, 0…). Other countries with country code.</td></tr>
              <tr><td className="font-mono text-xs">message / text</td><td>Up to 4096 characters (required unless you send an image). WhatsApp formatting: <code>*bold*</code> <code>_italic_</code> <code>~strike~</code> <code>```mono```</code>, new lines with <code>\n</code>. With an image it becomes the caption, up to 1024 characters.</td></tr>
              <tr><td className="font-mono text-xs">image_url</td><td>Optional. A public link to a JPG, PNG or WEBP image (max 5 MB); GCM Notified downloads it.</td></tr>
              <tr><td className="font-mono text-xs">image</td><td>Optional. The image itself as base64 or a <code>data:image/…;base64,</code> URL — or upload it as a file in a <code>multipart/form-data</code> request (field <code>image</code>).</td></tr>
              <tr><td className="font-mono text-xs">image_id</td><td>Optional. An image uploaded earlier with <code>POST /api/v1/media</code> — upload once, send to many.</td></tr>
              <tr><td className="font-mono text-xs">number / from</td><td>Optional. If omitted, smart load balancing chooses the best available active number under daily cap.</td></tr>
              <tr><td className="font-mono text-xs">ref</td><td>Optional. Idempotency reference for your message to prevent duplicate sends on retries.</td></tr>
              <tr><td className="font-mono text-xs">template</td><td>Optional. The name of an approved Meta template — sends through the Meta Cloud API instead (see below). <code>message</code>, images and <code>number</code> are then not used.</td></tr>
              <tr><td className="font-mono text-xs">params</td><td>With <code>template</code>: the values for its <code>{'{{1}}'}</code>, <code>{'{{2}}'}</code>… slots, in order — <code>["Aarav", "₹6,000"]</code> or <code>{'{"1": "Aarav", "2": "₹6,000"}'}</code>.</td></tr>
              <tr><td className="font-mono text-xs">language</td><td>With <code>template</code>, optional. The template's language code (default <code>en</code>, or its only language).</td></tr>
              <tr><td className="font-mono text-xs">expires_in</td><td>Optional. Seconds (30 – 86400). If the message hasn't gone out by then it is dropped (<i>skipped</i>) instead of sent late — e.g. 600 for a login code.</td></tr>
            </tbody>
          </table>
          <p className="pt-2 font-medium text-slate-800">Sending an image</p>
          <p className="text-slate-600">Add an image with one of <code>image_url</code>, <code>image</code> or <code>image_id</code>; the message text becomes its caption. The same picture is stored once however many parents get it, and removed 30 days after it was last sent.</p>
          <Code>{`curl -X POST ${base}/messages \\
  -H "Authorization: Bearer autosend_YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "phone": "9876543210",
    "image_url": "https://example.com/annual-day-invite.jpg",
    "message": "Dear Parent, you are invited to our *Annual Day* on 15 December."
  }'`}</Code>
          <p className="text-slate-600">Or upload the file directly:</p>
          <Code>{`curl -X POST ${base}/messages \\
  -H "Authorization: Bearer autosend_YOUR_API_KEY" \\
  -F phone=9876543210 \\
  -F "message=Report card for Term 1" \\
  -F image=@report-card.jpg`}</Code>
          <p className="text-slate-600">Sending one picture to many parents? Upload it once and pass <code>image_id</code> in each message:</p>
          <Code>{`curl -X POST ${base}/media -H "Authorization: Bearer autosend_YOUR_API_KEY" -F image=@circular.png
→ { "image_id": 57, "filename": "circular.png", "mimetype": "image/png", "size_bytes": 182344, "reused": false }`}</Code>
          <p className="text-slate-600">Answer (<b>202</b>): the message is queued and goes out within seconds, at the pace set under <i>Waiting to send</i>; one that waits longer than its limit is dropped. Check it with <code>GET /api/v1/messages/&lt;id&gt;</code>:</p>
          <Code>{`{ "id": 1234, "status": "queued", "phone": "919876543210", "ref": null,
  "engine": "waha", "template": null,
  "from": { "id": 2, "label": "School office", "phone": "91…" }, "image": null,
  "created_at": "…", "sent_at": null, "delivered_at": null }`}</Code>
          <p className="text-xs text-slate-500">Status moves queued → sent → delivered → read (or failed / skipped with an <code>error</code>). People who replied STOP are refused. API messages ignore quiet hours — your system decides when to send.</p>
          <p className="pt-2 font-medium text-slate-800">Sending an approved template (Meta Cloud API)</p>
          <p className="text-slate-600">
            Pass <code>template</code> and <code>params</code> instead of <code>message</code>. It goes out from the school's official WhatsApp Business number through Meta —
            no risk to the WAHA numbers, and it reaches parents who never wrote to the school. Meta only delivers templates it has approved, so the wording is fixed and
            you only fill the slots. Any template approved for the school's WhatsApp Business Account can be used, including ones made in WhatsApp Manager.
          </p>
          <Code>{`curl -X POST ${base}/messages \
  -H "Authorization: Bearer autosend_YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "phone": "9876543210",
    "template": "gcm_fee_reminder",
    "params": ["₹6,000", "Aarav Sharma", "5TH", "Tuition fee Term 2: ₹4,500; Transport fee Dec: ₹1,500", "10 Dec 2026"],
    "ref": "fee-2026-12-AARAV"
  }'`}</Code>
          <p className="text-slate-600">See which templates you can send and how many values each needs:</p>
          <Code>{`curl ${base}/templates -H "Authorization: Bearer autosend_YOUR_API_KEY"
→ { "meta": true, "templates": [
    { "name": "gcm_fee_reminder", "language": "en", "category": "UTILITY", "params": 5,
      "body": "Dear Parent,\n\nThis is a reminder that fees of {{1}} are pending for {{2}} ({{3}}).…" } ] }`}</Code>
          <p className="text-xs text-slate-500">
            Values can't be empty; new lines in a value become "; " (Meta's rule). The answer and status look the same as for a message, with <code>"engine": "meta"</code> and the template name;
            <code>ref</code>, <code>expires_in</code> and STOP work the same way. A plain <code>message</code> can't go through Meta — WhatsApp only allows free text to people who wrote to the school in the last 24 hours.
            Meta charges per template message; UTILITY is the cheapest category.
          </p>
          <p className="pt-2 font-medium text-slate-800">Clearing your waiting messages</p>
          <p className="text-slate-600">
            If WhatsApp was down and your requests piled up, your system can drop them so they are never sent late.
            Each key only sees and clears <b>its own</b> messages. Messages already being sent are not affected; cleared ones show as <code>skipped</code>.
          </p>
          <Code>{`curl ${base}/queue -H "Authorization: Bearer autosend_YOUR_API_KEY"
→ { "waiting": 42, "oldest": "…", "by_number": [ { "number_id": 2, "label": "School office", "engine": "waha", "waiting": 42, "oldest": "…" } ] }

curl -X POST ${base}/queue/clear -H "Authorization: Bearer autosend_YOUR_API_KEY"
→ { "cleared": 42 }`}</Code>
          <p className="text-xs text-slate-500">Add <code>{'{"number": "2"}'}</code> (id, session or phone) to clear only what waits for one sending number, or <code>{'{"number": "meta"}'}</code> for only your Meta template messages.</p>
          <table className="table">
            <thead><tr><th className="w-16">HTTP</th><th>error</th><th>What to do</th></tr></thead>
            <tbody>{ERRORS.map(([c, e, w]) => <tr key={c}><td className="tabular-nums">{c}</td><td className="font-mono text-xs">{e}</td><td className="text-xs">{w}</td></tr>)}</tbody>
          </table>
        </div>
      </Fold>

      <Modal open={!!created} onClose={() => setCreated(null)} title={`Key for "${created?.name}"`}>
        <p className="mb-3 text-sm text-slate-600">Copy it now and store it in the other system's settings. <b>It won't be shown again</b> — if lost, revoke it and create a new one.</p>
        <Code>{created?.key ?? ''}</Code>
        <div className="mt-4 text-right"><button className="btn-primary" onClick={() => setCreated(null)}>Done</button></div>
      </Modal>
    </div>
  );
}
