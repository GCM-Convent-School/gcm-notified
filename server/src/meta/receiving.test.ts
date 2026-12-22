import { test } from 'node:test';
import assert from 'node:assert/strict';
import { receivingSteps, WEBHOOK_FIELDS } from './receiving';

const url = 'https://notify.example.in/api/webhooks/meta';
const good = { hasSecret: true, webhookUrl: url, callback: { url, active: true, fields: [...WEBHOOK_FIELDS, 'account_update'] }, accountSubscribed: true, messageLastAt: new Date() };
const oks = (f: Parameters<typeof receivingSteps>[0]) => receivingSteps(f).map((s) => s.ok);

test('receiving: all set', () => {
  assert.deepEqual(oks(good), [true, true, true, true]);
  assert.ok(receivingSteps(good).every((s) => s.detail === ''));
});
test('receiving: nothing set up — no secret, so the callback cannot be read', () => {
  assert.deepEqual(oks({ hasSecret: false, webhookUrl: url, accountSubscribed: false, messageLastAt: null }), [false, null, false, null]);
});
test('receiving: the callback must be ours, on, and carry messages', () => {
  const cb = (callback: any) => receivingSteps({ ...good, callback })[1];
  assert.match(cb(null).detail, /No callback URL/);
  assert.match(cb({ ...good.callback, url: 'https://other.example' }).detail, /another address: https:\/\/other/);
  assert.match(cb({ ...good.callback, active: false }).detail, /switched off/);
  assert.match(cb({ ...good.callback, fields: ['message_template_status_update'] }).detail, /Not subscribed to: messages$/);
});
