import { useState } from 'react';
import { api } from '../../api';
import { Card, Field, Toggle, useLoad, useToast } from '../../components/ui';

export interface InboxSettings {
  alerts: boolean; alertEveryMinutes: number; quickReplies: string[];
  autoReply: { enabled: boolean; rules: { keywords: string[]; reply: string }[] };
  away: { enabled: boolean; start: string; end: string; days: number[]; text: string };
  autoReplyEveryHours: number; storageLimitMb: number; autoCleanup: boolean;
}
interface Storage { bytes: number; textBytes: number; fileBytes: number; conversations: number; messages: number; limitMb: number; autoCleanup: boolean }
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const mb = (b: number) => `${(b / 1024 / 1024).toFixed(1)} MB`;

/** Settings → Inbox. Edits the page's settings copy; the page's Save button stores it. */
export function InboxTab({ view, v, set, adminPhone }: { view: 'replies' | 'storage'; v: InboxSettings; set: (path: string, value: unknown) => void; adminPhone: string }) {
  const toast = useToast();
  const st = useLoad(() => api.get<Storage>('/inbox/storage'), []);
  const [cleaning, setCleaning] = useState(false);
  const rules = v.autoReply.rules;
  const setRule = (i: number, p: Partial<{ keywords: string[]; reply: string }>) => set('inbox.autoReply.rules', rules.map((r, j) => (j === i ? { ...r, ...p } : r)));
  const free = async () => {
    if (!confirm(`Delete old conversations until the inbox is under ${v.storageLimitMb} MB? Closed "not useful" ones go first, then untagged, then "useful", then open ones. This cannot be undone.`)) return;
    setCleaning(true);
    try { const r = await api.post<{ deleted: number; freedBytes: number }>('/inbox/cleanup'); toast(r.deleted ? `Deleted ${r.deleted} conversations (${mb(r.freedBytes)})` : 'Already under the limit — nothing deleted'); st.reload(); }
    catch (e) { toast((e as Error).message, 'error'); } finally { setCleaning(false); }
  };

  if (view === 'replies') return (
    <div className="space-y-5">
      <Card title="Alerts for new replies">
        <div className="space-y-3">
          <Toggle checked={v.alerts} onChange={(x) => set('inbox.alerts', x)} label="Tell me when parents reply"
            hint={adminPhone ? 'A short summary goes to the admin WhatsApp / email set in Alerts.' : 'Set the admin number in Settings → General → Alerts first.'} />
          <Field label="At most one alert every (minutes)">
            <input className="input w-28" type="number" min={5} max={1440} value={v.alertEveryMinutes} onChange={(e) => set('inbox.alertEveryMinutes', Number(e.target.value))} />
          </Field>
          <p className="text-xs text-slate-500">The Inbox in the menu also shows a green count of unread conversations.</p>
        </div>
      </Card>

      <Card title="Quick replies">
        <p className="mb-3 text-sm text-slate-600">One click in the reply box (⚡). One per line.</p>
        <textarea className="input h-40" value={v.quickReplies.join('\n')} onChange={(e) => set('inbox.quickReplies', e.target.value.split('\n'))} />
      </Card>

      <Card title="Automatic replies">
        <div className="space-y-4">
          <Toggle checked={v.autoReply.enabled} onChange={(x) => set('inbox.autoReply.enabled', x)} label="Answer by keyword"
            hint="When a message contains one of the words, this reply goes out right away. The first matching rule wins." />
          {v.autoReply.enabled && (
            <div className="space-y-3">
              {rules.map((r, i) => (
                <div key={i} className="grid gap-2 rounded-lg border border-slate-200 p-3 md:grid-cols-[14rem_1fr_auto]">
                  <Field label="Words (comma separated)"><input className="input" value={r.keywords.join(', ')} onChange={(e) => setRule(i, { keywords: e.target.value.split(',').map((k) => k.trim()) })} placeholder="fees, fee, payment" /></Field>
                  <Field label="Reply"><textarea className="input h-20" value={r.reply} onChange={(e) => setRule(i, { reply: e.target.value })} /></Field>
                  <button className="btn-ghost self-start text-xs text-red-600" onClick={() => set('inbox.autoReply.rules', rules.filter((_, j) => j !== i))}>Remove</button>
                </div>))}
              <button className="btn-secondary" onClick={() => set('inbox.autoReply.rules', [...rules, { keywords: [], reply: '' }])}>+ Add rule</button>
            </div>
          )}
          <div className="border-t border-slate-100 pt-4">
            <Toggle checked={v.away.enabled} onChange={(x) => set('inbox.away.enabled', x)} label="Away message outside office hours"
              hint="If no keyword matched and the office is closed, this goes out instead." />
            {v.away.enabled && (
              <div className="mt-3 space-y-3">
                <div className="flex flex-wrap items-end gap-3">
                  <Field label="Office opens"><input type="time" className="input w-32" value={v.away.start} onChange={(e) => set('inbox.away.start', e.target.value)} /></Field>
                  <Field label="Closes"><input type="time" className="input w-32" value={v.away.end} onChange={(e) => set('inbox.away.end', e.target.value)} /></Field>
                  <div>
                    <span className="label">Open on</span>
                    <div className="flex flex-wrap gap-1">
                      {DAYS.map((d, i) => {
                        const on = v.away.days.includes(i);
                        return <button key={d} type="button" onClick={() => set('inbox.away.days', on ? v.away.days.filter((x) => x !== i) : [...v.away.days, i].sort())}
                          className={`rounded-lg border px-2 py-1 text-sm ${on ? 'border-brand-600 bg-brand-50 font-medium text-brand-800' : 'border-slate-200 text-slate-500'}`}>{d}</button>;
                      })}
                    </div>
                  </div>
                </div>
                <Field label="Away message"><textarea className="input h-20" value={v.away.text} onChange={(e) => set('inbox.away.text', e.target.value)} /></Field>
              </div>
            )}
          </div>
          <Field label="At most one automatic reply per person every (hours)">
            <input className="input w-28" type="number" min={1} max={168} value={v.autoReplyEveryHours} onChange={(e) => set('inbox.autoReplyEveryHours', Number(e.target.value))} />
          </Field>
          <p className="text-xs text-slate-500">Automatic replies go from the number the parent wrote to. "STOP" never gets one. Off by default.</p>
        </div>
      </Card>

    </div>
  );

  return (
      <Card title="Storage">
        <div className="space-y-3 text-sm">
          {st.data && (
            <p className="text-slate-600">
              The inbox uses about <b>{mb(st.data.bytes)}</b> of {v.storageLimitMb} MB ({st.data.conversations} conversations, {st.data.messages} messages; {mb(st.data.fileBytes)} of photos and files).
            </p>
          )}
          <Field label="Keep the inbox under (MB)">
            <input className="input w-28" type="number" min={10} value={v.storageLimitMb} onChange={(e) => set('inbox.storageLimitMb', Number(e.target.value))} />
          </Field>
          <Toggle checked={v.autoCleanup} onChange={(x) => set('inbox.autoCleanup', x)} label="Delete old conversations automatically when over the limit"
            hint="Checked every hour. Deleted first: closed & not useful → closed & untagged → closed & useful → still open. Oldest first in each group, down to 90% of the limit." />
          <button className="btn-secondary" disabled={cleaning} onClick={free}>{cleaning ? 'Deleting…' : 'Free up space now'}</button>
          <p className="text-xs text-slate-500">Tag conversations ⭐ Useful or Not useful from the Inbox to decide what goes first.</p>
        </div>
      </Card>
  );
}
