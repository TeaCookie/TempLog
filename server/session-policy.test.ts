import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dailySmsSessionExpiresAt, isValidDailySmsSession } from './session-policy.js';

test('daily SMS sessions require a phone factor from the current UTC date', () => {
  const now = Date.parse('2026-12-05T00:10:00Z');
  const today = Date.parse('2026-12-05T00:00:00Z') / 1000;
  const yesterday = Date.parse('2026-12-04T23:59:00Z') / 1000;

  assert.equal(isValidDailySmsSession(today, 'phone', now), true);
  assert.equal(isValidDailySmsSession(today, undefined, now), false);
  assert.equal(isValidDailySmsSession(yesterday, 'phone', now), false);
  assert.equal(isValidDailySmsSession(today - 16 * 60 * 60 - 1, 'phone', now), false);
});

test('daily SMS session expiry is capped by both UTC midnight and 16 hours', () => {
  const lateSignIn = Date.parse('2026-12-05T23:50:00Z') / 1000;
  const earlySignIn = Date.parse('2026-12-05T02:00:00Z') / 1000;

  assert.equal(dailySmsSessionExpiresAt(lateSignIn), Date.parse('2026-12-06T00:00:00Z'));
  assert.equal(dailySmsSessionExpiresAt(earlySignIn), Date.parse('2026-12-05T18:00:00Z'));
});
