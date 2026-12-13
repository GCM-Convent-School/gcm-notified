import '../common/__fixtures__/test-env';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyMetaError, metaTo } from './meta.service';
import { weekLabel, weekWindow } from '../oneclick/marks-weekly.service';

test('Meta errors: token problems hold everything, rate limits retry, not-on-WhatsApp skips', () => {
  assert.equal(classifyMetaError(190, 401), 'stop');
  assert.equal(classifyMetaError(130429, 400), 'retry');
  assert.equal(classifyMetaError(131056, 400), 'retry');
  assert.equal(classifyMetaError(0, 503), 'retry');
  assert.equal(classifyMetaError(131026, 400), 'skip');
  assert.equal(classifyMetaError(132001, 400), 'fail');   // template missing / wrong language
});

test('Meta numbers are digits with the country code', () => {
  assert.equal(metaTo('919876543210', '919876543210@c.us'), '919876543210');
  assert.equal(metaTo(null, '919876543210@c.us'), '919876543210');
  assert.equal(metaTo('+91 98765-43210', ''), '919876543210');
});

test('weekly window: since the last run, never more than 7 days back', () => {
  const now = '2026-12-12 17:00:05';
  assert.deepEqual(weekWindow(now, null), { since: '2026-12-05 17:00:05', until: now });
  assert.deepEqual(weekWindow(now, '2026-12-05 17:00:01'), { since: '2026-12-05 17:00:01', until: now });
  assert.equal(weekWindow(now, '2026-11-20 17:00:00').since, '2026-12-05 17:00:05');   // a missed week is not sent late
  assert.equal(weekWindow(now, '2026-12-20 10:00:00').since, '2026-12-05 17:00:05');   // clock weirdness
  assert.equal(weekLabel('2026-12-05 17:00:05', now), '6 Dec 2026 – 12 Dec 2026');
  assert.equal(weekLabel('2026-12-06 09:00:00', now), '6 Dec 2026 – 12 Dec 2026');
});
