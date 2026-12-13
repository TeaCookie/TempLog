import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  purgeExpiredSessions, purgeForRestore, isSessionExpired, sessionRetentionCutoff, sessionRetentionWindow,
  SESSION_RETENTION_DAYS, SESSION_RETENTION_MS,
} from './retention.js';
import { ROUTINE_SECURITY_RETENTION_MS } from './security-events.js';

const NOW = new Date('2027-03-12T08:00:00.000Z');
const SLOT = '2026-12-12T08:00:00.000Z'; // exactly 90 days before NOW

test('single retention value: 90 days from the hour slot, shared with routine security events', () => {
  assert.equal(SESSION_RETENTION_DAYS, 90);
  assert.equal(SESSION_RETENTION_MS, 90 * 24 * 60 * 60 * 1000);
  assert.equal(ROUTINE_SECURITY_RETENTION_MS, SESSION_RETENTION_MS);
  assert.equal(sessionRetentionCutoff(NOW).toISOString(), SLOT);
  const window = sessionRetentionWindow(NOW);
  assert.equal(window.start.toISOString(), SLOT);
  assert.equal(window.end.toISOString(), NOW.toISOString());
  assert.equal(window.days, 90);
});

test('expiry boundary is strict: the slot exactly 90 days old is retained, 1ms older expires', () => {
  assert.equal(isSessionExpired(SLOT, NOW), false);
  assert.equal(isSessionExpired(SLOT, new Date(NOW.getTime() + 1)), true);
  assert.equal(isSessionExpired('2026-12-12T07:59:59.999Z', NOW), true);
  assert.equal(isSessionExpired('2027-03-12T07:00:00.000Z', NOW), false);
  assert.throws(() => isSessionExpired('not-a-date', NOW), /valid hour slot/);
  assert.throws(() => sessionRetentionCutoff(new Date(Number.NaN)), /valid date/);
});

type FakeSession = { id: string; hour_slot: string; company_id?: string | null };

function fakeRestoreDb(options: {
  sessionsPresent?: boolean; tombstonePresent?: boolean; companyColumnPresent?: boolean;
  sessions?: FakeSession[]; tombstones?: string[];
} = {}) {
  const state = {
    sessionsPresent: options.sessionsPresent ?? true,
    tombstonePresent: options.tombstonePresent ?? false,
    companyColumnPresent: options.companyColumnPresent ?? false,
    sessions: [...(options.sessions ?? [])],
    tombstones: [...(options.tombstones ?? [])],
    queries: [] as Array<{ sql: string; values: unknown[] }>,
  };
  const database = {
    async query(sql: string, values: unknown[] = []) {
      state.queries.push({ sql, values });
      if (sql.includes('information_schema.tables')) {
        const present = values[0] === 'sessions' ? state.sessionsPresent : state.tombstonePresent;
        return { rows: present ? [{ '?column?': 1 }] : [], rowCount: present ? 1 : 0 };
      }
      if (sql.includes('information_schema.columns')) {
        const present = state.companyColumnPresent;
        return { rows: present ? [{ '?column?': 1 }] : [], rowCount: present ? 1 : 0 };
      }
      if (sql.includes('DELETE FROM sessions WHERE hour_slot <')) {
        const cutoff = Date.parse(String(values[0]));
        const before = state.sessions.length;
        state.sessions = state.sessions.filter(row => Date.parse(row.hour_slot) >= cutoff);
        return { rows: [], rowCount: before - state.sessions.length };
      }
      if (sql.includes('DELETE FROM sessions WHERE company_id IN')) {
        const before = state.sessions.length;
        state.sessions = state.sessions.filter(row => !row.company_id || !state.tombstones.includes(row.company_id));
        return { rows: [], rowCount: before - state.sessions.length };
      }
      if (sql.includes('COUNT(*)') && sql.includes('WHERE hour_slot <')) {
        const cutoff = Date.parse(String(values[0]));
        return { rows: [{ count: state.sessions.filter(row => Date.parse(row.hour_slot) < cutoff).length }], rowCount: 1 };
      }
      if (sql.includes('COUNT(*)') && sql.includes('WHERE company_id IN')) {
        return { rows: [{ count: state.sessions.filter(row => row.company_id && state.tombstones.includes(row.company_id)).length }], rowCount: 1 };
      }
      if (sql.includes('COUNT(*)') && sql.includes('FROM deleted_company_tombstones')) {
        return { rows: [{ count: state.tombstones.length }], rowCount: 1 };
      }
      throw new Error(`Unexpected test query: ${sql}`);
    },
  };
  return { state, database };
}

test('purgeExpiredSessions deletes by hour-slot cutoff parameter, never by uploaded_at', async () => {
  const { state, database } = fakeRestoreDb({
    sessions: [
      { id: 'expired', hour_slot: '2026-12-12T07:59:59.999Z' },
      { id: 'boundary', hour_slot: SLOT },
      { id: 'fresh', hour_slot: '2027-03-12T07:00:00.000Z' },
    ],
  });
  assert.equal(await purgeExpiredSessions(database, NOW), 1);
  assert.deepEqual(state.sessions.map(row => row.id), ['boundary', 'fresh']);
  const deleteQuery = state.queries.find(query => query.sql.startsWith('DELETE FROM sessions'));
  assert.ok(deleteQuery);
  assert.equal(deleteQuery.sql, 'DELETE FROM sessions WHERE hour_slot < $1');
  assert.equal(deleteQuery.sql.includes('uploaded_at'), false);
  assert.deepEqual(deleteQuery.values, [SLOT]);
});

test('restore purge with no sessions table is a reported no-op, not a failure', async () => {
  const { state, database } = fakeRestoreDb({ sessionsPresent: false });
  const result = await purgeForRestore(database, NOW);
  assert.equal(result.sessionsTablePresent, false);
  assert.equal(result.expiredSessionsDeleted, 0);
  assert.equal(result.expiredSessionsRemaining, 0);
  assert.equal(state.queries.some(query => query.sql.startsWith('DELETE FROM sessions')), false);
});

test('restore purge deletes expired and tombstoned-company sessions, verifies zero, and is idempotent', async () => {
  const { state, database } = fakeRestoreDb({
    tombstonePresent: true,
    companyColumnPresent: true,
    tombstones: ['company-gone'],
    sessions: [
      { id: 'expired', hour_slot: '2026-01-01T00:00:00.000Z', company_id: 'company-live' },
      { id: 'tombstoned', hour_slot: '2027-03-01T00:00:00.000Z', company_id: 'company-gone' },
      { id: 'kept', hour_slot: '2027-03-01T00:00:00.000Z', company_id: 'company-live' },
    ],
  });
  const result = await purgeForRestore(database, NOW);
  assert.equal(result.expiredSessionsDeleted, 1);
  assert.equal(result.tombstonedSessionsDeleted, 1);
  assert.equal(result.expiredSessionsRemaining, 0);
  assert.equal(result.tombstonedSessionsRemaining, 0);
  assert.equal(result.tombstoneCount, 1);
  assert.equal(result.cutoff, SLOT);
  assert.deepEqual(state.sessions.map(row => row.id), ['kept']);

  const again = await purgeForRestore(database, NOW);
  assert.equal(again.expiredSessionsDeleted, 0);
  assert.equal(again.tombstonedSessionsDeleted, 0);
  assert.deepEqual(state.sessions.map(row => row.id), ['kept']);
});

test('restore purge fails closed when tombstones exist but sessions have no company column', async () => {
  const { state, database } = fakeRestoreDb({
    tombstonePresent: true,
    companyColumnPresent: false,
    tombstones: ['company-gone'],
    sessions: [{ id: 'tombstoned', hour_slot: '2027-03-01T00:00:00.000Z' }],
  });
  await assert.rejects(purgeForRestore(database, NOW), /Restore purge blocked/);
  // Nothing tombstoned was silently reported as purged.
  assert.deepEqual(state.sessions.map(row => row.id), ['tombstoned']);
});

test('an empty tombstone table without a company column is still a clean restore', async () => {
  const { database } = fakeRestoreDb({
    tombstonePresent: true,
    companyColumnPresent: false,
    tombstones: [],
    sessions: [{ id: 'kept', hour_slot: '2027-03-01T00:00:00.000Z' }],
  });
  const result = await purgeForRestore(database, NOW);
  assert.equal(result.tombstoneTablePresent, true);
  assert.equal(result.tombstoneCount, 0);
  assert.equal(result.tombstonedSessionsDeleted, 0);
});
