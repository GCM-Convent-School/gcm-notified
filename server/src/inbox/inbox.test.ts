import '../common/__fixtures__/test-env';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseAutoReply, fromMeta, fromWaha, inOfficeHours, metaWindowOpen, preview, replyUntil } from './inbox';
import { cleanInbox } from '../settings/settings.service';

const at = (iso: string) => new Date(iso);   // UTC; app timezone is Asia/Kolkata (+05:30)

test('WAHA payloads: text with the message it answered, a photo, a location', () => {
  const t = fromWaha({ id: 'true_91999@c.us_ABC', body: ' Received, thanks ', replyTo: { id: 'false_91999@c.us_XYZ' }, _data: { pushName: 'Ravi' } });
  assert.deepEqual([t.kind, t.body, t.replyTo, t.name, t.media], ['text', 'Received, thanks', 'false_91999@c.us_XYZ', 'Ravi', null]);
  const img = fromWaha({ id: 'x', body: 'fee receipt', hasMedia: true, media: { url: 'http://waha/api/files/a.jpg', mimetype: 'image/jpeg' } });
  assert.equal(img.kind, 'image');
  assert.equal(img.media?.url, 'http://waha/api/files/a.jpg');
  assert.equal(fromWaha({ id: 'v', hasMedia: true, media: { mimetype: 'audio/ogg; codecs=opus' } }).kind, 'audio');
  const loc = fromWaha({ id: 'l', body: '', location: { latitude: 28.6, longitude: 77.2, description: 'Gate 2' } });
  assert.equal(loc.kind, 'location');
  assert.match(loc.body, /Gate 2 — https:\/\/maps\.google\.com\/\?q=28\.6,77\.2/);
});

test('Meta payloads: text, a reply to a template, a document, button and reaction', () => {
  const contacts = [{ wa_id: '919876543210', profile: { name: 'Sunita' } }];
  const t = fromMeta({ from: '919876543210', id: 'wamid.1', type: 'text', text: { body: 'Will pay tomorrow' }, context: { id: 'wamid.SENT' } }, contacts);
  assert.deepEqual([t.kind, t.body, t.replyTo, t.name], ['text', 'Will pay tomorrow', 'wamid.SENT', 'Sunita']);
  const d = fromMeta({ id: 'wamid.2', type: 'document', document: { id: 'MEDIA1', mime_type: 'application/pdf', filename: 'receipt.pdf', caption: 'paid' } });
  assert.deepEqual([d.kind, d.body, d.media?.id, d.media?.filename], ['document', 'paid', 'MEDIA1', 'receipt.pdf']);
  assert.equal(fromMeta({ id: 'w3', type: 'button', button: { text: 'STOP' } }).body, 'STOP');
  const r = fromMeta({ id: 'w4', type: 'reaction', reaction: { message_id: 'wamid.SENT', emoji: '👍' } });
  assert.deepEqual([r.kind, r.body, r.replyTo], ['reaction', 'Reacted 👍', 'wamid.SENT']);
});

test('list preview', () => {
  assert.equal(preview('image', ''), '📷 Photo');
  assert.equal(preview('document', 'receipt\nattached'), '📄 Document: receipt attached');
  assert.equal(preview('text', 'x'.repeat(200)).length, 140);
});

test('automatic answers: keyword first, else away outside office hours, at most once per window', () => {
  const s = cleanInbox({
    autoReply: { enabled: true, rules: [{ keywords: ['fee', 'fees'], reply: 'FEES' }] },
    away: { enabled: true, start: '08:00', end: '15:00', days: [1, 2, 3, 4, 5, 6], text: 'AWAY' },
    autoReplyEveryHours: 12,
  });
  const monMorning = at('2026-12-14T05:00:00Z');    // Mon 10:30 IST
  const monNight = at('2026-12-14T16:00:00Z');      // Mon 21:30 IST
  const sunday = at('2026-12-13T05:00:00Z');        // Sun 10:30 IST
  assert.equal(chooseAutoReply(s, 'When are the fees due?', null, monMorning)?.reply, 'FEES');
  assert.equal(chooseAutoReply(s, 'coffee please', null, monMorning), null);          // "fee" must be a whole word
  assert.equal(chooseAutoReply(s, 'Hello', null, monMorning), null);                  // office hours, no keyword
  assert.equal(chooseAutoReply(s, 'Hello', null, monNight)?.reply, 'AWAY');
  assert.equal(chooseAutoReply(s, 'Hello', null, sunday)?.reply, 'AWAY');
  assert.equal(chooseAutoReply(s, 'fees?', at('2026-12-14T00:00:00Z'), monMorning), null);   // answered 5 h ago
  assert.equal(chooseAutoReply(s, 'fees?', at('2026-12-13T12:00:00Z'), monMorning)?.reply, 'FEES');
  assert.equal(inOfficeHours(s.away, monMorning), true);
  assert.equal(chooseAutoReply(cleanInbox({}), 'fees', null, monNight), null);        // all off by default
});

test('Meta 24-hour window', () => {
  const now = at('2026-12-14T12:00:00Z');
  assert.equal(metaWindowOpen(at('2026-12-13T13:00:00Z'), now), true);
  assert.equal(metaWindowOpen(at('2026-12-13T11:00:00Z'), now), false);
  assert.equal(metaWindowOpen(null, now), false);
  assert.equal(replyUntil('meta', at('2026-12-13T13:00:00Z'))?.toISOString(), '2026-12-14T13:00:00.000Z');
  assert.equal(replyUntil('waha', at('2026-12-13T13:00:00Z')), null);
  // The clock starts when they sent it, not when Meta delivered it to us
  assert.equal(fromMeta({ id: 'w9', type: 'text', timestamp: '1797163200', text: { body: 'hi' } }).at?.toISOString(), '2026-12-13T12:00:00.000Z');
  assert.equal(fromMeta({ id: 'w9', type: 'text', text: { body: 'hi' } }).at, null);
});

test('inbox settings are cleaned', () => {
  const c = cleanInbox({ alertEveryMinutes: 1, quickReplies: [' a ', '', 'b'], autoReply: { enabled: true, rules: [{ keywords: 'Fee, FEES ,' as any, reply: ' ok ' }, { keywords: [], reply: 'x' }] }, away: { start: '25:00' } as any });
  assert.equal(c.alertEveryMinutes, 5);
  assert.deepEqual(c.quickReplies, ['a', 'b']);
  assert.deepEqual(c.autoReply.rules, [{ keywords: ['fee', 'fees'], reply: 'ok' }]);
  assert.equal(c.away.start, '08:00');
});

test('storage cleanup deletes not useful → untagged → useful → open, oldest first, down to 90% of the limit', async () => {
  const { pickForCleanup } = await import('./inbox.service');
  const d = (day: number) => new Date(`2026-12-${String(day).padStart(2, '0')}T00:00:00Z`);
  const rows = [
    { id: 1, status: 'open', tag: null, bytes: 30, last_at: d(1) },
    { id: 2, status: 'closed', tag: 'useful', bytes: 30, last_at: d(2) },
    { id: 3, status: 'closed', tag: null, bytes: 30, last_at: d(9) },
    { id: 4, status: 'closed', tag: 'not_useful', bytes: 30, last_at: d(10) },
    { id: 5, status: 'closed', tag: null, bytes: 30, last_at: d(3) },
    { id: 6, status: 'open', tag: 'not_useful', bytes: 30, last_at: d(12) },
  ];
  assert.deepEqual(pickForCleanup(rows, 180, 200), []);                 // under the limit
  assert.deepEqual(pickForCleanup(rows, 180, 150), [4, 5]);             // 180 → 120 ≤ 135
  assert.deepEqual(pickForCleanup(rows, 180, 100), [4, 5, 3]);          // → 90 ≤ 90
  assert.deepEqual(pickForCleanup(rows, 180, 30), [4, 5, 3, 2, 6, 1]);  // open last, not useful first among them
});
