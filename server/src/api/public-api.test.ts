import '../common/__fixtures__/test-env';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiService } from './public-api';
import { ApiMediaService, decodeBase64, isPrivateAddress, sniffImage } from './api-media';

function mockDb(rows: any[] = [], queryHandler?: (sql: string, params?: any[]) => any) {
  return {
    async query(sql: string, params?: any[]) {
      if (queryHandler) return queryHandler(sql, params);
      return rows;
    },
    async one(sql: string, params?: any[]) {
      if (queryHandler) return queryHandler(sql, params);
      return rows[0] ?? null;
    },
    async event() {},
  } as any;
}

const mockSettings = {
  async get() {
    return {
      api: { perMinute: 60 },
      quietHours: { enabled: false, start: '21:00', end: '07:00' },
      optOutKeywords: ['stop'],
    };
  },
} as any;

test('createKey generates key with autosend_ prefix', async () => {
  let inserted: any = null;
  const db = {
    async one(sql: string, params?: any[]) {
      inserted = params;
      return { id: 1, name: params?.[0], prefix: params?.[1], created_at: new Date() };
    },
    async event() {},
  } as any;

  const api = new ApiService(db, mockSettings, new ApiMediaService(db));
  const result = await api.createKey('Test Webhook');

  assert.ok(result.key.startsWith('autosend_'));
  assert.equal(result.prefix.startsWith('autosend_'), true);
  assert.equal(inserted[1].startsWith('autosend_'), true);
});

test('authenticate works with Bearer header, X-API-Key, and query token', async () => {
  const storedKey = 'autosend_secret123';
  const { createHash } = await import('crypto');
  const keyHash = createHash('sha256').update(storedKey).digest('hex');

  const db = {
    async one(sql: string, params?: any[]) {
      if (params?.[0] === keyHash) {
        return { id: 1, name: 'Webhook Client', prefix: 'autosend_sec', created_at: new Date(), revoked_at: null };
      }
      return null;
    },
    async query() {},
  } as any;

  const api = new ApiService(db, mockSettings, new ApiMediaService(db));

  // 1. Authorization: Bearer
  const k1 = await api.authenticate('Bearer autosend_secret123');
  assert.equal(k1.id, 1);

  // 2. x-api-key header
  const k2 = await api.authenticate(undefined, 'autosend_secret123');
  assert.equal(k2.id, 1);

  // 3. Query token (?token=...)
  const k3 = await api.authenticate(undefined, undefined, 'autosend_secret123');
  assert.equal(k3.id, 1);
});

test('pickNumber performs smart load balancing across available numbers', async () => {
  // Three connected numbers with different daily caps and sent counts:
  // Number 1: cap 100, sent 80 -> remaining 20
  // Number 2: cap 100, sent 10 -> remaining 90 (BEST)
  // Number 3: cap 100, sent 50 -> remaining 50
  // Number 4: cap 200, but paused -> ignored
  const numbers = [
    { id: 1, label: 'Office 1', session: 's1', phone: '919876543211', status: 'WORKING', paused: false, auto_use: true, daily_cap: 100, max_cap: 100, sent_today: 80, ramp_enabled: false },
    { id: 2, label: 'Office 2', session: 's2', phone: '919876543212', status: 'WORKING', paused: false, auto_use: true, daily_cap: 100, max_cap: 100, sent_today: 10, ramp_enabled: false },
    { id: 3, label: 'Office 3', session: 's3', phone: '919876543213', status: 'WORKING', paused: false, auto_use: true, daily_cap: 100, max_cap: 100, sent_today: 50, ramp_enabled: false },
    { id: 4, label: 'Office 4', session: 's4', phone: '919876543214', status: 'WORKING', paused: true, auto_use: true, daily_cap: 200, max_cap: 200, sent_today: 0, ramp_enabled: false },
  ];

  const db = mockDb(numbers);
  const api = new ApiService(db, mockSettings, new ApiMediaService(db));

  // Without specifying a sender number (or passing 'any'), smart load balancing should pick Number 2 (remaining 90)
  const pickedAuto = await api.pickNumber(undefined);
  assert.equal(pickedAuto.id, 2);

  const pickedAny = await api.pickNumber('any');
  assert.equal(pickedAny.id, 2);

  // When asking for a specific number explicitly, it should pick that specific number
  const pickedSpecific = await api.pickNumber('1');
  assert.equal(pickedSpecific.id, 1);
});

test('send accepts mobile/phone and message/text flexibly', async () => {
  const number = { id: 5, label: 'Main', session: 's5', phone: '919876543215', status: 'WORKING', paused: false, auto_use: true, daily_cap: 100, max_cap: 100, sent_today: 0, ramp_enabled: false };

  let insertedMessage: any = null;
  const db = {
    async query(sql: string) {
      if (sql.includes('from wa_numbers')) return [number];
      return [];
    },
    async one(sql: string, params?: any[]) {
      if (sql.includes('from wa_numbers')) return number;
      if (sql.includes('from opt_outs')) return null;
      if (sql.includes('from phone_checks')) return null;
      if (sql.includes('insert into messages')) {
        insertedMessage = params;
        return { id: 42 };
      }
      if (sql.includes('from messages m left join wa_numbers')) {
        return { id: 42, status: 'queued', phone: '919876543210', client_ref: null, created_at: new Date(), number_id: 5, label: 'Main', number_phone: '919876543215' };
      }
      return null;
    },
    async event() {},
  } as any;

  const api = new ApiService(db, mockSettings, new ApiMediaService(db));
  const key = { id: 9, name: 'ERP Webhook', prefix: 'autosend_erp', created_at: new Date(), last_used_at: null, revoked_at: null };

  // Call with `mobile` and `text` (instead of `phone` and `message`)
  const res = await api.send(key, {
    mobile: '9876543210',
    text: 'Test notification',
  });

  assert.equal(res.id, 42);
  assert.equal(res.status, 'queued');
  assert.equal(insertedMessage[0], 5); // Picked number 5
  assert.equal(insertedMessage[2], '919876543210'); // Normalized phone
  assert.equal(insertedMessage[4], 'Test notification'); // Body
});

// ---------- images ----------
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

test('sniffImage trusts the bytes, not the name', () => {
  assert.equal(sniffImage(PNG), 'image/png');
  assert.equal(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])), 'image/jpeg');
  assert.equal(sniffImage(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')])), 'image/webp');
  assert.equal(sniffImage(Buffer.from('%PDF-1.7')), null);
  assert.equal(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
});

test('decodeBase64 accepts raw base64 and data URLs, rejects junk', () => {
  assert.ok(decodeBase64(PNG.toString('base64')).equals(PNG));
  assert.ok(decodeBase64(`data:image/png;base64,${PNG.toString('base64')}`).equals(PNG));
  assert.throws(() => decodeBase64('not base64!'), (e: any) => e.response.error === 'invalid_image');
});

test('image downloads cannot reach this server or the internal network', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.18.0.5', '192.168.1.10', '169.254.169.254', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1'])
    assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ['8.8.8.8', '142.250.183.14', '2606:4700::1111']) assert.equal(isPrivateAddress(ip), false, ip);
});

test('send with a base64 image stores it once and uses the message as caption', async () => {
  const number = { id: 5, label: 'Main', session: 's5', phone: '919876543215', status: 'WORKING', paused: false, auto_use: true, daily_cap: 100, max_cap: 100, sent_today: 0, ramp_enabled: false };
  const media: any[] = [];
  let inserted: any = null;
  const db = {
    async query(sql: string) { return sql.includes('from wa_numbers') ? [number] : []; },
    async one(sql: string, params?: any[]) {
      if (sql.includes('from media where sha256')) return media.find((m) => m.sha256 === params![0]) ?? null;
      if (sql.includes('insert into media')) { const m = { id: media.length + 1, filename: params![0], mimetype: params![1], size_bytes: params![2], sha256: params![4] }; media.push(m); return m; }
      if (sql.includes('insert into messages')) { inserted = params; return { id: 7 }; }
      if (sql.includes('from messages m left join wa_numbers')) return { id: 7, status: 'queued', phone: '919876543210', created_at: new Date(), number_id: 5, label: 'Main', image_id: 1, image_filename: 'circular.png' };
      return null;
    },
    async event() {},
  } as any;
  const api = new ApiService(db, mockSettings, new ApiMediaService(db));
  const key = { id: 9, name: 'ERP', prefix: 'autosend_erp', created_at: new Date(), last_used_at: null, revoked_at: null };
  const image = PNG.toString('base64');

  const r = await api.send(key, { phone: '9876543210', caption: 'Holiday notice', image, filename: 'circular' });
  assert.equal(inserted[4], 'Holiday notice');
  assert.equal(inserted[7], 1);                      // media_id
  assert.deepEqual((r as any).image, { id: 1, filename: 'circular.png' });
  assert.equal(media[0].filename, 'circular.png');   // extension from the real type

  await api.send(key, { phone: '9876543211', image });  // image only, same picture
  assert.equal(media.length, 1);                     // stored once
  assert.equal(inserted[4], '');

  await assert.rejects(api.send(key, { phone: '9876543210' }), (e: any) => e.response.error === 'message_required');
  await assert.rejects(api.send(key, { phone: '9876543210', message: 'x'.repeat(1100), image }), (e: any) => e.response.error === 'caption_too_long');
  await assert.rejects(api.send(key, { phone: '9876543210', image: Buffer.from('%PDF-1.7 hello').toString('base64') }), (e: any) => e.response.error === 'unsupported_image_type');
  await assert.rejects(api.send(key, { phone: '9876543210', image, image_url: 'https://example.com/a.png' }), (e: any) => e.response.error === 'invalid_image');
  await assert.rejects(api.send(key, { phone: '9876543210', image_url: 'http://127.0.0.1:3000/x.png' }), (e: any) => e.response.error === 'invalid_image_url');
});

test('expires_in is optional and bounded', async () => {
  const { expiresIn } = await import('./public-api');
  assert.equal(expiresIn(undefined), null);
  assert.equal(expiresIn(''), null);
  assert.equal(expiresIn('600'), 600);
  assert.throws(() => expiresIn(5));
  assert.throws(() => expiresIn(100_000));
  assert.throws(() => expiresIn('soon'));
});

test('clearQueued drops only waiting API messages and reports the count', async () => {
  let sql = '';
  let params: any[] | undefined;
  const db = mockDb([], (q, p) => { sql = q; params = p; return [{ id: 1 }, { id: 2 }, { id: 3 }]; });
  const api = new ApiService(db, mockSettings, new ApiMediaService(db));
  assert.deepEqual(await api.clearQueued(), { cleared: 3 });
  assert.match(sql, /status = 'queued' and api_key_id is not null/);
  assert.deepEqual(params, [null, null, 'Cleared from the queue by an admin', false]);
  await api.clearQueued(4);
  assert.deepEqual(params?.slice(0, 2), [4, null]);
});

test('queued totals waiting API messages per number', async () => {
  const db = mockDb([
    { number_id: 2, label: 'rocky', n: 40, oldest: new Date('2026-12-05T10:00:00Z') },
    { number_id: 3, label: 'office', n: 5, oldest: new Date('2026-12-05T08:00:00Z') },
  ]);
  const api = new ApiService(db, mockSettings, new ApiMediaService(db));
  const q = await api.queued();
  assert.equal(q.total, 45);
  assert.equal(q.oldest?.toISOString(), '2026-12-05T08:00:00.000Z');
});

test('clearing through the API only touches that key\'s own waiting messages', async () => {
  let call: any = null;
  const db = { async query(sql: string, params: any[]) { call = { sql, params }; return [{ id: 1 }, { id: 2 }]; }, async event() {} } as any;
  const api = new ApiService(db, mockSettings, new ApiMediaService(db));
  const key = { id: 9, name: 'ERP', prefix: 'autosend_erp', created_at: new Date(), last_used_at: null, revoked_at: null };
  assert.deepEqual(await api.clearQueued(undefined, key), { cleared: 2 });
  assert.match(call.sql, /status = 'queued'/);
  assert.equal(call.params[1], 9);                                   // only key 9
  assert.match(call.params[2], /through the API by "ERP"/);
  await api.clearQueued(3);
  assert.deepEqual(call.params.slice(0, 2), [3, null]);              // dashboard: all keys, one number
});

test('template params: a list or {"1": …}, cleaned for Meta, and counted against the template', async () => {
  const { templateParams, fillTemplate } = await import('./public-api');
  assert.deepEqual(templateParams(['Aarav', 6000], 2), ['Aarav', '6000']);
  assert.deepEqual(templateParams({ 2: 'b', 1: 'a' }, 2), ['a', 'b']);
  assert.deepEqual(templateParams('["x","y"]', 2), ['x', 'y']);                         // form field holding JSON
  assert.deepEqual(templateParams(['• Maths: 18/20\n• Science: 15/20'], 1), ['Maths: 18/20; Science: 15/20']);
  assert.deepEqual(templateParams(undefined, 0), []);
  assert.throws(() => templateParams(['a'], 2), (e: any) => e.getResponse().error === 'invalid_params');
  assert.throws(() => templateParams(['a', ' '], 2), (e: any) => /\{\{2\}\} is empty/.test(e.getResponse().message));
  assert.throws(() => templateParams({ name: 'a' }, 1), (e: any) => e.getResponse().error === 'invalid_params');
  assert.equal(fillTemplate('Hi {{1}}, due {{2}}.', 't', ['A', '₹5']), 'Hi A, due ₹5.');
  assert.equal(fillTemplate(null, 'promo', ['A', 'B']), '[promo] A | B');
});

test('clearing only Meta messages adds that condition', async () => {
  let params: any[] = [];
  const db = { async query(_s: string, p: any[]) { params = p; return [{ id: 1 }]; }, async one() { return null; }, async event() {} } as any;
  const api = new ApiService(db, mockSettings, new ApiMediaService(db));
  assert.deepEqual(await api.clearQueued(undefined, undefined, true), { cleared: 1 });
  assert.equal(params[3], true);
  await api.clearQueued(2);
  assert.equal(params[3], false);
});
