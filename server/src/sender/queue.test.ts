import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scopeWhere } from './queue.service';

test('clearing only ever touches messages still waiting', () => {
  for (const s of [{ scope: 'all' }, { scope: 'api' }, { scope: 'other' }, { scope: 'campaign', campaignId: 4 }] as const) {
    assert.match(scopeWhere(s).sql, /^status='queued'/);
  }
  assert.match(scopeWhere({ scope: 'api' }).sql, /api_key_id is not null/);
  assert.deepEqual(scopeWhere({ scope: 'campaign', campaignId: 4 }).params, [4]);
  assert.throws(() => scopeWhere({ scope: 'campaign', campaignId: NaN }));
  assert.throws(() => scopeWhere({ scope: 'everything' } as any));
});
