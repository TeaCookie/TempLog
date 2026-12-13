import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SESSION_RETENTION_DAYS,
  SESSION_RETENTION_MS,
  isSessionExpired,
  sessionRetentionCutoff,
  sessionRetentionWindow,
} from './retention.js';

const NOW = new Date('2026-12-10T12:00:00.000Z');

test('retention is a single 90-day value measured from the hour slot', () => {
  assert.equal(SESSION_RETENTION_DAYS, 90);
  assert.equal(SESSION_RETENTION_MS, 90 * 24 * 60 * 60 * 1000);
  assert.equal(sessionRetentionCutoff(NOW).toISOString(), '2026-09-11T12:00:00.000Z');

  const window = sessionRetentionWindow(NOW);
  assert.equal(window.days, 90);
  assert.equal(window.start.toISOString(), '2026-09-11T12:00:00.000Z');
  assert.equal(window.end.toISOString(), NOW.toISOString());
});

test('expiry is strict: a slot exactly at the cutoff is retained', () => {
  const cutoff = sessionRetentionCutoff(NOW);
  assert.equal(isSessionExpired(cutoff, NOW), false);
  assert.equal(isSessionExpired(new Date(cutoff.getTime() - 1), NOW), true);
  assert.equal(isSessionExpired(new Date(cutoff.getTime() + 1), NOW), false);
  assert.equal(isSessionExpired('2026-09-11T12:00:00.000Z', NOW), false);
  assert.equal(isSessionExpired('2026-09-11T11:59:59.999Z', NOW), true);
});

test('invalid dates are rejected instead of silently expiring everything', () => {
  assert.throws(() => sessionRetentionCutoff(new Date('not-a-date')), /valid date/);
  assert.throws(() => isSessionExpired('not-a-date', NOW), /valid hour slot/);
});
