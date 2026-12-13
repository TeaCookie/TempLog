import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isSessionExpired,
  purgeExpiredSessions,
  SESSION_RETENTION_DAYS,
  SESSION_RETENTION_MS,
  sessionRetentionCutoff,
  sessionRetentionWindow,
} from './retention.js';

test('retention window is 90 days measured back from now, exclusive at the cutoff (#35, #23)', () => {
  const now = new Date('2027-03-12T08:00:00.000Z');
  assert.equal(SESSION_RETENTION_DAYS, 90);
  assert.equal(SESSION_RETENTION_MS, 90 * 24 * 60 * 60 * 1000);
  assert.equal(sessionRetentionCutoff(now).toISOString(), '2026-12-12T08:00:00.000Z');
  assert.deepEqual(sessionRetentionWindow(now), {
    start: new Date('2026-12-12T08:00:00.000Z'),
    end: now,
    days: 90,
  });
  // Exactly at the cutoff the slot is still retained (strict <); one
  // millisecond older is expired. This is the late-upload boundary (#23).
  assert.equal(isSessionExpired('2026-12-12T08:00:00.000Z', now), false);
  assert.equal(isSessionExpired('2026-12-12T07:59:59.999Z', now), true);
  assert.equal(isSessionExpired('2026-12-12T08:00:00.001Z', now), false);
  assert.throws(() => isSessionExpired('not-a-date', now));
  assert.throws(() => sessionRetentionCutoff(new Date(Number.NaN)));
});

test('purge deletes by hour-slot cutoff parameter, never by upload time (#35, #23)', async () => {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const database = {
    async query(sql: string, values?: unknown[]) {
      calls.push({ sql, values });
      return { rows: [], rowCount: 3 };
    },
  };
  const removed = await purgeExpiredSessions(database, new Date('2027-03-12T08:00:00.000Z'));
  assert.equal(removed, 3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sql, 'DELETE FROM sessions WHERE hour_slot < $1');
  assert.deepEqual(calls[0].values, ['2026-12-12T08:00:00.000Z']);
});
