import '../common/__fixtures__/test-env';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apiSpeed, isExpired } from './sender.service';

const now = Date.parse('2026-12-05T12:00:00Z');
const ago = (min: number) => new Date(now - min * 60_000);

test('an API message past the age limit expires; 0 means never', () => {
  assert.equal(isExpired({ created_at: ago(31) }, 30, now), true);
  assert.equal(isExpired({ created_at: ago(29) }, 30, now), false);
  assert.equal(isExpired({ created_at: ago(600) }, 0, now), false);
});

test('a per-message deadline wins over the age limit', () => {
  assert.equal(isExpired({ created_at: ago(1), expires_at: ago(0.5) }, 30, now), true);
  assert.equal(isExpired({ created_at: ago(120), expires_at: new Date(now + 60_000) }, 30, now), false);
});

test('API pacing takes the preset delays and burst pauses', () => {
  const s = apiSpeed({ delayMinMs: 3000, delayMaxMs: 8000, burstMin: 25, burstMax: 40, burstPauseMinMs: 60_000, burstPauseMaxMs: 180_000 });
  assert.equal(s.delay_min_ms, 3000);
  assert.equal(s.burst_max, 40);
  assert.equal(s.burst_pause_max_ms, 180_000);
  assert.equal(s.typing, false);
});
