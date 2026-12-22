import { ReactNode, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { Badge, Card, ErrorNote, Field, Fold, PageHeader, Toggle, useLoad, useToast } from '../components/ui';
import { EnginesCard } from '../components/engine';
import { MessageTypes } from './settings/MessageTypes';
import { ApiTab } from './settings/ApiTab';
import { MetaTab } from './settings/MetaTab';
import { InboxTab } from './settings/InboxTab';
import { UpmarkTab } from './settings/UpmarkTab';
import { CallsTab, WaCheckTab } from './settings/NumbersTabs';

/** One screen of settings. `find` holds extra words for the search box. Keys are in links (?tab=…), so keep them. */
interface Page { key: string; label: string; hint: string; find: string }
const SECTIONS = [
  { key: 'general', icon: '⚙️', label: 'General', hint: 'Times, parents, alerts', pages: [
    { key: 'timing', label: 'When to send', hint: 'Quiet hours, the daily limit per person and holidays.', find: 'night time schedule scheduling cap per day flood holiday' },
    { key: 'people', label: 'Parents & privacy', hint: 'Who "the parent" is, and hiding phone numbers on screen.', find: 'father mother primary parent mask hide phone numbers eye' },
    { key: 'alerts', label: 'Alerts', hint: 'Who is told when something goes wrong.', find: 'admin whatsapp number email smtp disconnected test alert' },
  ] },
  { key: 'messages', icon: '✉️', label: 'Messages', hint: 'Engine, types, speed', pages: [
    { key: 'engine', label: 'Sending engine', hint: 'Which notifications go through your own numbers (WAHA) and which through Meta.', find: 'waha meta cloud api switch marks fees birthday' },
    { key: 'types', label: 'Message types', hint: 'Who gets each kind of message, and how fast.', find: 'emergency notice fee icon recipients both parents' },
    { key: 'sending', label: 'Speed & safety', hint: 'Protects your numbers from being banned.', find: 'delay pause burst preset urgent normal safe warm-up cap limit auto-pause failure rate' },
  ] },
  { key: 'inbox', icon: '💬', label: 'Inbox', hint: 'Replies, STOP, storage', pages: [
    { key: 'inbox', label: 'Replies', hint: 'Alerts for new replies, quick replies and automatic answers.', find: 'auto-reply away message office hours keyword quick replies' },
    { key: 'optout', label: 'STOP replies', hint: 'How a parent stops receiving messages.', find: 'opt-out unsubscribe stop keywords' },
    { key: 'storage', label: 'Storage', hint: 'How much space conversations may use.', find: 'delete old conversations cleanup mb space photos files' },
  ] },
  { key: 'numbers', icon: '📱', label: 'WhatsApp numbers', hint: 'Calls, who is on WhatsApp', pages: [
    { key: 'calls', label: 'Numbers & calls', hint: 'Automatic use of each number, and what happens when someone calls it.', find: 'incoming call decline reject personal number' },
    { key: 'wacheck', label: 'WhatsApp check', hint: 'Finds which contacts are on WhatsApp.', find: 'verify green dot no whatsapp re-check' },
  ] },
  { key: 'meta', icon: '☁️', label: 'Meta Cloud API', hint: 'Official number, templates', pages: [
    { key: 'meta', label: 'Connection', hint: 'The official WhatsApp numbers, receiving messages, and the Meta app.', find: 'app secret access token phone number id waba webhook callback verify receive incoming sender' },
    { key: 'templates', label: 'Templates', hint: 'The message texts Meta has to approve.', find: 'template approval utility marketing submit status' },
  ] },
  { key: 'connections', icon: '🔌', label: 'Connected systems', hint: 'UpMark, Frappe, API', pages: [
    { key: 'upmark', label: 'UpMark', hint: 'Marks, ranks and score cards.', find: 'api key marks rank score card' },
    { key: 'school', label: 'School system', hint: 'Students, parents and fees from Frappe.', find: 'frappe sync academic year programs erp' },
    { key: 'api', label: 'API', hint: 'Lets other systems send messages through this app.', find: 'api key developer curl waiting queue expire requests per minute' },
    { key: 'status', label: 'System status', hint: 'What is connected and working.', find: 'waha smtp email frappe live dry-run timezone' },
  ] },
] as const satisfies readonly { key: string; icon: string; label: string; hint: string; pages: readonly Page[] }[];
type Tab = (typeof SECTIONS)[number]['pages'][number]['key'];
const PAGES = SECTIONS.flatMap((sec) => sec.pages.map((p) => ({ ...p, section: sec })));
/** Addresses from before the settings were grouped. */
const MOVED: Record<string, Tab> = { general: 'timing', scheduling: 'timing' };

export default function Settings() {
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const asked = params.get('tab') ?? '';
  const page = PAGES.find((p) => p.key === (MOVED[asked] ?? asked)) ?? PAGES[0];
  const tab: Tab = page.key;
  const [q, setQ] = useState('');
  const { data, error } = useLoad(() => api.get('/settings'), []);
  const { data: sys } = useLoad(() => api.get('/system'), []);
  const [s, setS] = useState<any>(null);
  const [saved, setSaved] = useState<string>('');
  // On a phone the sections and tabs scroll sideways: keep the open one in view
  useEffect(() => {
    for (const el of document.querySelectorAll<HTMLElement>('[data-settings-on]')) {
      const row = el.parentElement!;
      row.scrollLeft = el.offsetLeft - row.offsetLeft - (row.clientWidth - el.clientWidth) / 2;
    }
  }, [tab, !s, !q]);
  useEffect(() => { if (data) { setS(structuredClone(data)); setSaved(JSON.stringify(data)); } }, [data]);
  const dirty = !!s && JSON.stringify(s) !== saved;
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  if (error) return <ErrorNote error={error} />;
  if (!s) return <p className="text-sm text-slate-500">Loading…</p>;

  const set = (path: string, value: unknown) => setS((o: any) => {
    const n = structuredClone(o); const keys = path.split('.'); let t = n;
    for (const k of keys.slice(0, -1)) t = t[k];
    t[keys[keys.length - 1]] = value; return n;
  });
  const save = async () => {
    try {
      // Engines and the schedules are saved by their own screens; sending this page's older copy would undo them
      const { engines: _e, marksWeekly: _w, marksReport: _m, feesReport: _f, birthdays: _b, ...rest } = s;
      const r = await api.put('/settings', rest); setS(r); setSaved(JSON.stringify(r)); toast('Settings saved'); return true; } catch (e) { toast((e as Error).message, 'error'); return false; }
  };
  const testAlert = async () => { if (dirty && !(await save())) return; try { await api.post('/settings/test-alert'); toast('Test alert sent — check WhatsApp / email'); } catch (e) { toast((e as Error).message, 'error'); } };
  const sec = (ms: number) => ms / 1000;
  const go = (k: Tab) => { setQ(''); setParams({ tab: k }, { replace: true }); };
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const found = words.length ? PAGES.filter((p) => { const t = `${p.section.label} ${p.label} ${p.hint} ${p.find}`.toLowerCase(); return words.every((w) => t.includes(w)); }) : [];

  const body: Record<Tab, ReactNode> = {
    timing: (
      <Stack>
        <Card title="Quiet hours (IST)">
          <Toggle checked={s.quietHours.enabled} onChange={(x) => set('quietHours.enabled', x)} label="Don't send at night" hint="Campaigns pause and resume automatically. Message types can opt out (emergencies)." />
          <div className="mt-3 grid grid-cols-2 gap-3">
            <Field label="From"><input className="input" type="time" value={s.quietHours.start} onChange={(e) => set('quietHours.start', e.target.value)} /></Field>
            <Field label="Until"><input className="input" type="time" value={s.quietHours.end} onChange={(e) => set('quietHours.end', e.target.value)} /></Field>
          </div>
        </Card>
        <Card title="Daily limit">
          <Field label="Messages per person per day (all campaigns)" hint="Repeating and date-based schedules can't flood the same parent. Extra messages wait until the next morning. Emergency types and API messages are exempt. 0 = no limit.">
            <input className="input w-32" type="number" min={0} max={50} value={s.frequencyCap.perDay} onChange={(e) => set('frequencyCap.perDay', Number(e.target.value))} />
          </Field>
        </Card>
        <Card title="Holidays">
          <Field label="Extra holidays" hint={`One date per line (YYYY-MM-DD). ${sys?.holidays ? `${sys.holidays} holidays come from the school system.` : 'School holidays from Frappe appear here once it can read the Holiday List.'}`}>
            <textarea className="input h-28 font-mono text-xs" defaultValue={s.holidays.join('\n')} placeholder={'2026-10-20\n2026-11-08'}
              onBlur={(e) => set('holidays', e.target.value.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean))} />
          </Field>
        </Card>
      </Stack>
    ),
    people: (
      <Stack>
        <Card title="Parents">
            <Field label='"Primary parent" means'>
              <select className="input" value={s.primaryParent} onChange={(e) => set('primaryParent', e.target.value)}><option value="father">Father (fallback: mother)</option><option value="mother">Mother (fallback: father)</option></select>
            </Field>
        </Card>
        <Card title="Privacy">
          <div className="space-y-3">
            <Toggle checked={s.privacy.maskPhones} onChange={(v) => set('privacy.maskPhones', v)} label="Hide phone numbers" hint="Numbers show only their last 4 digits on screen. Click the eye to see one." />
            <Field label="Hide again after (seconds)">
              <input className="input w-32" type="number" min={5} max={600} value={s.privacy.rehideSeconds} onChange={(e) => set('privacy.rehideSeconds', Math.min(600, Math.max(5, Number(e.target.value) || 30)))} />
            </Field>
          </div>
        </Card>
      </Stack>
    ),
    optout: (
      <Card title="Stopping messages">
        <div className="space-y-3">
            <Field label="Opt-out keywords" hint="Comma separated. A reply of exactly one of these words opts the sender out.">
              <input className="input" value={s.optOutKeywords.join(', ')} onChange={(e) => set('optOutKeywords', e.target.value.split(',').map((x: string) => x.trim()).filter(Boolean))} />
            </Field>
            <Field label="Reply sent after opting out (empty = no reply)"><textarea className="input h-20" value={s.optOutReply} onChange={(e) => set('optOutReply', e.target.value)} /></Field>
        </div>
      </Card>
    ),
    engine: <EnginesCard />,
    types: <MessageTypes types={s.messageTypes} onChange={(t) => set('messageTypes', t)} />,
    sending: (
      <Stack>
        <Card title="Warm-up safety">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Default max per number / day"><input className="input" type="number" value={s.defaultMaxCap} onChange={(e) => set('defaultMaxCap', Number(e.target.value))} /></Field>
            <div />
            <Field label="Auto-pause at failure rate (%)"><input className="input" type="number" value={s.autoPause.failureRatePct} onChange={(e) => set('autoPause.failureRatePct', Number(e.target.value))} /></Field>
            <Field label="…after at least (messages)"><input className="input" type="number" value={s.autoPause.minSamples} onChange={(e) => set('autoPause.minSamples', Number(e.target.value))} /></Field>
          </div>
          <p className="mt-3 text-xs text-slate-500">Per-number warm-up (age, activity, business profile) is set on the <b>Numbers</b> page.</p>
        </Card>
        <Fold title="Fine-tune the speeds" hint="Delays and pauses behind Urgent, Normal and Safe. The defaults suit most schools; a campaign can still be given its own values.">
          <div className="overflow-x-auto">
            <table className="table">
              <thead><tr><th /><th>Delay (s)</th><th>Pause every (messages)</th><th>Pause (s)</th></tr></thead>
              <tbody>{(['urgent', 'normal', 'safe'] as const).map((k) => {
                const p = s.speedPresets[k];
                const n = (f: string, v: string, mult = 1000) => set(`speedPresets.${k}.${f}`, Math.round(Number(v) * mult));
                return (
                  <tr key={k}>
                    <td className="font-medium capitalize">{k}</td>
                    <td><div className="flex gap-1"><input className="input w-16" type="number" step={0.5} value={sec(p.delayMinMs)} onChange={(e) => n('delayMinMs', e.target.value)} /><input className="input w-16" type="number" step={0.5} value={sec(p.delayMaxMs)} onChange={(e) => n('delayMaxMs', e.target.value)} /></div></td>
                    <td><div className="flex gap-1"><input className="input w-16" type="number" value={p.burstMin} onChange={(e) => n('burstMin', e.target.value, 1)} /><input className="input w-16" type="number" value={p.burstMax} onChange={(e) => n('burstMax', e.target.value, 1)} /></div></td>
                    <td><div className="flex gap-1"><input className="input w-16" type="number" value={sec(p.burstPauseMinMs)} onChange={(e) => n('burstPauseMinMs', e.target.value)} /><input className="input w-16" type="number" value={sec(p.burstPauseMaxMs)} onChange={(e) => n('burstPauseMaxMs', e.target.value)} /></div></td>
                  </tr>);
              })}</tbody>
            </table>
          </div>
        </Fold>
      </Stack>
    ),
    calls: <CallsTab />,
    wacheck: <WaCheckTab value={s.waCheck} onChange={(v) => set('waCheck', v)} />,
    alerts: (
      <Card title="Alerts">
        <p className="mb-3 text-sm text-slate-500">When a number disconnects (for more than 2 minutes), is auto-paused, or WAHA is unreachable.</p>
        <div className="space-y-3">
          <Field label="Admin WhatsApp number" hint="Sent from another connected number, so it still arrives when one number is down."><input className="input" value={s.alerts.adminPhone} onChange={(e) => set('alerts.adminPhone', e.target.value)} placeholder="98765 43210" /></Field>
          <Toggle checked={s.alerts.whatsapp} onChange={(x) => set('alerts.whatsapp', x)} label="WhatsApp alerts" />
          <Field label="Alert email"><input className="input" type="email" value={s.alerts.email} onChange={(e) => set('alerts.email', e.target.value)} /></Field>
          <Toggle checked={s.alerts.emailEnabled} onChange={(x) => set('alerts.emailEnabled', x)} label="Email alerts" hint={sys && !sys.smtp ? 'SMTP is not configured yet (set SMTP_* in Coolify)' : undefined} />
          <button className="btn-secondary" onClick={testAlert}>Send test alert</button>
        </div>
      </Card>
    ),
    api: <ApiTab perMinute={s.api.perMinute} onPerMinute={(n) => set('api.perMinute', n)}
      expireMinutes={s.api.expireMinutes ?? 30} onExpireMinutes={(n) => set('api.expireMinutes', n)}
      speed={s.api.speed ?? 'normal'} onSpeed={(v) => set('api.speed', v)} />,
    meta: <MetaTab view="connection" />,
    templates: <MetaTab view="templates" />,
    inbox: <InboxTab view="replies" v={s.inbox} set={set} adminPhone={s.alerts.adminPhone} />,
    storage: <InboxTab view="storage" v={s.inbox} set={set} adminPhone={s.alerts.adminPhone} />,
    upmark: <UpmarkTab />,
    school: (
      <Card title="Frappe sync">
        <div className="space-y-3">
          <Field label="Academic year" hint="Empty = the year most students are enrolled in"><input className="input" value={s.frappe.academicYear} onChange={(e) => set('frappe.academicYear', e.target.value)} placeholder="2026-2027" /></Field>
          <Field label="Exclude programs" hint="Comma separated"><input className="input" value={s.frappe.excludePrograms.join(', ')} onChange={(e) => set('frappe.excludePrograms', e.target.value.split(',').map((x: string) => x.trim()).filter(Boolean))} /></Field>
          <Field label="Sync every (hours)"><input className="input w-32" type="number" min={1} value={s.frappe.syncEveryHours} onChange={(e) => set('frappe.syncEveryHours', Number(e.target.value))} /></Field>
        </div>
      </Card>
    ),
    status: sys ? (
      <Card title="System">
        <ul className="space-y-1.5 text-sm">
          <li>WhatsApp engine (WAHA): {sys.waha === 'ok' ? <Badge tone="green">reachable</Badge> : <Badge tone="red">{sys.waha}</Badge>}</li>
          <li>Frappe: {sys.frappe ? <Badge tone="green">configured</Badge> : <Badge tone="amber">not configured</Badge>}</li>
          <li>Email (SMTP): {sys.smtp ? <Badge tone="green">configured</Badge> : <Badge tone="amber">not configured</Badge>}</li>
          <li>Sending: {sys.sendingEnabled ? <Badge tone="green">live</Badge> : <Badge tone="amber">dry-run</Badge>}</li>
          <li className="text-xs text-slate-500">{sys.publicUrl} · {sys.timezone}</li>
        </ul>
      </Card>
    ) : <p className="text-sm text-slate-500">Checking…</p>,
  };

  return (
    <>
      <PageHeader title="Settings" />
      <div className="grid gap-5 md:grid-cols-[14rem_1fr]">
        <div className="min-w-0">
          <input className="input mb-3" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a setting…" aria-label="Find a setting"
            onKeyDown={(e) => { if (e.key === 'Enter' && found[0]) go(found[0].key); if (e.key === 'Escape') setQ(''); }} />
          {words.length ? (
            <div className="space-y-1" role="list" aria-label="Matching settings">
              {found.map((p) => (
                <button key={p.key} role="listitem" onClick={() => go(p.key)} className="block w-full rounded-lg px-3 py-2 text-left text-sm text-slate-700 hover:bg-slate-50">
                  {p.label}<span className="block text-[11px] text-slate-500">{p.section.label} · {p.hint}</span>
                </button>))}
              {!found.length && <p className="px-3 text-sm text-slate-500">No setting matches "{q}".</p>}
            </div>
          ) : (
            <nav className="-mx-4 flex gap-1 overflow-x-auto px-4 pb-1 md:mx-0 md:flex-col md:overflow-visible md:px-0" aria-label="Settings sections">
              {SECTIONS.map((x) => {
                const on = x.key === page.section.key;
                return (
                  <button key={x.key} aria-current={on ? 'true' : undefined} data-settings-on={on || undefined} onClick={() => { if (!on) go(x.pages[0].key); }}
                    className={`flex shrink-0 items-start gap-2 rounded-lg px-3 py-2 text-left text-sm md:w-full ${on ? 'bg-brand-50 font-medium text-brand-800' : 'text-slate-600 hover:bg-slate-50'}`}>
                    <span aria-hidden>{x.icon}</span>
                    <span>{x.label}<span className="hidden text-[11px] font-normal text-slate-500 md:block">{x.hint}</span></span>
                  </button>);
              })}
            </nav>
          )}
        </div>
        <div className="min-w-0 pb-20">
          <div className="mb-3 flex gap-1 overflow-x-auto overflow-y-hidden border-b border-slate-200" role="tablist" aria-label={page.section.label}>
            {page.section.pages.map((p) => (
              <button key={p.key} role="tab" aria-selected={p.key === tab} data-settings-on={p.key === tab || undefined} onClick={() => go(p.key)}
                className={`shrink-0 border-b-2 px-3 py-2 text-sm ${p.key === tab ? 'border-brand-600 font-medium text-brand-800' : 'border-transparent text-slate-600 hover:text-slate-900'}`}>{p.label}</button>))}
          </div>
          <p className="mb-4 text-sm text-slate-500">{page.hint}</p>
          {body[tab]}
        </div>
      </div>
      {dirty && (
        <div className="fixed inset-x-0 bottom-0 z-30 border-t border-slate-200 bg-white/95 px-4 py-3 shadow-lg backdrop-blur md:left-60">
          <div className="mx-auto flex max-w-6xl items-center justify-end gap-3">
            <span className="mr-auto text-sm text-slate-600">You have unsaved changes</span>
            <button className="btn-secondary" onClick={() => setS(JSON.parse(saved))}>Discard</button>
            <button className="btn-primary" onClick={save}>Save settings</button>
          </div>
        </div>
      )}
    </>
  );
}

const Stack = ({ children }: { children: ReactNode }) => <div className="space-y-5">{children}</div>;
