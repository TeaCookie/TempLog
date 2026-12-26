import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { createApp } from './app.js';
import { createFakeAuthService, createFirebaseAuthService, type FirebaseAdminAuth } from './auth.js';
import { SESSION_RETENTION_MS } from './retention.js';

process.env.NODE_ENV = 'test';

type FakeRow = {
  id: string; account_uid: string; device_id: string | null; hour_slot: string;
  recording_status: string; sync_status: string; snapshot_version: number;
  finalized_at: Date | null; finalization_reason: string | null; sync_completed_at: Date | null;
  wrapped_key: string | null; iv: string | null; ciphertext: string | null;
  envelope_version: number; key_wraps: unknown;
  uploaded_at: Date; updated_at: Date;
};

type FakeRevertRow = {
  id: string; session_id: string; manager_uid: string; manager_email: string | null;
  scope: unknown; outcome: string;
  prior_ciphertext: string | null; prior_iv: string | null; prior_wrapped_key: string | null;
  prior_envelope_version: number | null; prior_key_wraps: unknown;
  prior_snapshot_version: number | null; new_snapshot_version: number | null;
  undone_revert_id: string | null; changed_at: Date; seq: number;
};

const sessions = new Map<string, FakeRow>();
const reverts: FakeRevertRow[] = [];
let revertSeq = 0;
let securityInsertCount = 0;
let fakeNowMs = Date.parse('2026-12-07T12:34:56.000Z');
const roles = new Map<string, string>();
const recorderStamps = new Map<string, number>();
const activeUsers = new Map<string, boolean>();
function deadlineMs(row: FakeRow): number {
  return new Date(row.hour_slot).getTime() + 2 * 60 * 60 * 1000;
}
const database = {
  async query(sql: string, values: unknown[] = []) {
    if (sql.trim() === 'BEGIN' || sql.trim() === 'COMMIT' || sql.trim() === 'ROLLBACK') {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('DELETE FROM sessions WHERE hour_slot <')) {
      const cutoff = values[0] !== undefined ? Date.parse(String(values[0])) : fakeNowMs - SESSION_RETENTION_MS;
      let removed = 0;
      for (const [id, row] of [...sessions.entries()]) {
        if (Date.parse(row.hour_slot) < cutoff) { sessions.delete(id); removed++; }
      }
      // Prior ciphertexts/audit cascade-delete with the expired session.
      for (let index = reverts.length - 1; index >= 0; index--) {
        if (!sessions.has(reverts[index].session_id)) reverts.splice(index, 1);
      }
      return { rows: [], rowCount: removed };
    }
    if (sql.includes('/* revert-lock-session */')) {
      const row = sessions.get(String(values[0]));
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('/* revert-audit-insert */')) {
      const [id, sessionId, managerUid, managerEmail, scopeJson, outcome, priorCiphertext, priorIv, priorWrappedKey, priorEnvelopeVersion, priorKeyWraps, priorSnapshotVersion, newSnapshotVersion, undoneRevertId, changedAt] =
        values as [string, string, string, string | null, string, string, string | null, string | null, string | null, number | null, string | null, number | null, number | null, string | null, string];
      reverts.push({
        id, session_id: sessionId, manager_uid: managerUid, manager_email: managerEmail,
        scope: JSON.parse(scopeJson) as unknown, outcome,
        prior_ciphertext: priorCiphertext, prior_iv: priorIv, prior_wrapped_key: priorWrappedKey,
        prior_envelope_version: priorEnvelopeVersion,
        prior_key_wraps: priorKeyWraps ? JSON.parse(priorKeyWraps) as unknown : null,
        prior_snapshot_version: priorSnapshotVersion, new_snapshot_version: newSnapshotVersion,
        undone_revert_id: undoneRevertId, changed_at: new Date(changedAt), seq: revertSeq++,
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('/* revert-undo-candidate */')) {
      const undone = new Set(reverts.filter(row => row.outcome === 'undone' && row.undone_revert_id).map(row => row.undone_revert_id));
      const candidates = reverts
        .filter(row => row.session_id === values[0] && row.outcome === 'reverted' && row.prior_ciphertext !== null && !undone.has(row.id))
        .sort((a, b) => b.seq - a.seq);
      return { rows: candidates.slice(0, 1), rowCount: Math.min(1, candidates.length) };
    }
    if (sql.includes('/* revert-undo */')) {
      const [id, wrappedKey, envelopeVersion, keyWraps, iv, ciphertext, version, nowIso] =
        values as [string, string | null, number | null, string | null, string, string, number, string];
      const row = sessions.get(id);
      if (!row || version <= row.snapshot_version) return { rows: [], rowCount: 0 };
      row.wrapped_key = envelopeVersion === 2 ? null : wrappedKey;
      row.envelope_version = envelopeVersion ?? row.envelope_version;
      row.key_wraps = envelopeVersion === 2 ? (keyWraps ? JSON.parse(keyWraps) as unknown : null) : null;
      row.iv = iv; row.ciphertext = ciphertext; row.snapshot_version = version;
      row.sync_status = 'pending'; row.sync_completed_at = null; row.updated_at = new Date(nowIso);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('/* revert-list */')) {
      const rows = reverts.filter(row => row.session_id === values[0])
        .sort((a, b) => a.seq - b.seq)
        .map(({ seq: _seq, ...row }) => row);
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('CREATE TABLE') || sql.includes('ALTER TABLE') || sql.includes('DO $$') ||
      sql.includes('CREATE UNIQUE INDEX') || sql.includes('CREATE INDEX') || sql.includes('DELETE FROM sessions') ||
      sql.includes('UPDATE sessions SET sync_completed_at = finalized_at')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('security_events') || sql.includes('device_registrations')) {
      if (sql.includes('INSERT INTO security_events')) securityInsertCount++;
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('/* bulk-revert-candidates */')) {
      const sinceMs = Date.parse(String(values[1]));
      const rows = [...sessions.values()]
        .filter(row => row.account_uid === values[0] && row.recording_status === 'finalized' && row.ciphertext !== null && new Date(row.uploaded_at).getTime() >= sinceMs)
        .sort((a, b) => new Date(a.uploaded_at).getTime() - new Date(b.uploaded_at).getTime() || a.id.localeCompare(b.id));
      return { rows, rowCount: rows.length };
    }
    // Issue #144 account endpoints (legacy recorder disable routes here too).
    if (sql.includes('SELECT firebase_uid, email, role, is_owner, active, created_at FROM app_users')) {
      const uid = String(values[0]);
      const role = roles.get(uid);
      return role
        ? { rows: [{ firebase_uid: uid, email: uid, role, is_owner: false, active: activeUsers.get(uid) !== false, created_at: new Date() }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM app_users ORDER BY email')) {
      const rows = [...roles.entries()]
        .map(([firebase_uid, role]) => ({ firebase_uid, email: firebase_uid, role, is_owner: false, active: activeUsers.get(firebase_uid) !== false, created_at: new Date() }))
        .sort((a, b) => a.email.localeCompare(b.email));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('/* account-disable */')) {
      const uid = String(values[0]);
      recorderStamps.delete(uid);
      const wasActive = roles.has(uid) && activeUsers.get(uid) !== false;
      if (wasActive) activeUsers.set(uid, false);
      return { rows: wasActive ? [{ firebase_uid: uid }] : [], rowCount: wasActive ? 1 : 0 };
    }
    if (sql.includes('/* account-enable */')) {
      const uid = String(values[0]);
      const wasDisabled = roles.has(uid) && activeUsers.get(uid) === false;
      if (wasDisabled) activeUsers.set(uid, true);
      return { rows: wasDisabled ? [{ firebase_uid: uid }] : [], rowCount: wasDisabled ? 1 : 0 };
    }
    if (sql.includes('DELETE FROM app_users')) {
      const uid = String(values[0]);
      const existed = roles.delete(uid);
      activeUsers.delete(uid);
      return { rows: existed ? [{ firebase_uid: uid }] : [], rowCount: existed ? 1 : 0 };
    }
    if (sql.includes('/* disable-recorder */')) {
      const uid = String(values[0]);
      recorderStamps.delete(uid);
      if (roles.get(uid) === 'recorder') {
        roles.delete(uid);
        return { rows: [{ firebase_uid: uid }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('active_recorder_auth_time') && sql.includes('UPDATE app_users')) {
      recorderStamps.set(String(values[0]), Number(values[1]));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('UPDATE app_users') && sql.includes('SET active=FALSE')) {
      const uid = String(values[0]);
      const wasActive = activeUsers.get(uid) !== false && roles.has(uid);
      activeUsers.set(uid, false);
      return { rows: wasActive ? [{ firebase_uid: uid }] : [], rowCount: wasActive ? 1 : 0 };
    }
    if (sql.includes('INSERT INTO app_users')) {
      roles.set(String(values[0]), String(values[2]));
      activeUsers.set(String(values[0]), true);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('SELECT role') && sql.includes('FROM app_users')) {
      const role = roles.get(String(values[0]));
      const active = activeUsers.get(String(values[0])) !== false;
      return { rows: role && active ? [{ role, is_owner: false, active_recorder_auth_time: recorderStamps.get(String(values[0])) ?? null }] : [], rowCount: role && active ? 1 : 0 };
    }
    if (sql.includes('/* backfill-lock */')) {
      return { rows: [{ pg_advisory_xact_lock: null }], rowCount: 1 };
    }
    if (sql.includes('/* backfill-existing */')) {
      const row = [...sessions.values()].find(item => item.hour_slot === values[0]);
      return { rows: row ? [{ id: row.id, account_uid: row.account_uid }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('/* backfill-insert */')) {
      const [id, accountUid, hourSlot, nowIso, wrappedKey, iv, ciphertext, envelopeVersion, keyWraps] =
        values as [string, string, string, string, string | null, string, string, number | null, string | null];
      // Atomic any-account guard mirrors the real advisory-lock race rule:
      // exactly one backfill per hour slot wins, whoever submits first.
      if ([...sessions.values()].some(row => row.hour_slot === hourSlot)) {
        return { rows: [], rowCount: 0 };
      }
      const row: FakeRow = {
        id, account_uid: accountUid, device_id: null, hour_slot: hourSlot,
        recording_status: 'finalized', sync_status: 'complete', snapshot_version: 1,
        finalized_at: new Date(nowIso), finalization_reason: 'finish', sync_completed_at: new Date(nowIso),
        wrapped_key: envelopeVersion === 2 ? null : wrappedKey, iv, ciphertext,
        envelope_version: envelopeVersion ?? 1, key_wraps: keyWraps ? JSON.parse(keyWraps) as unknown : null,
        uploaded_at: new Date(nowIso), updated_at: new Date(nowIso),
      };
      sessions.set(id, row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO sessions')) {
      const [id, accountUid, deviceId, hourSlot] = values as [string, string, string | null, string];
      if ([...sessions.values()].some(row => row.account_uid === accountUid && row.hour_slot === hourSlot)) {
        return { rows: [], rowCount: 0 };
      }
      const row: FakeRow = {
        id, account_uid: accountUid, device_id: deviceId, hour_slot: hourSlot,
        recording_status: 'draft', sync_status: 'pending', snapshot_version: 0,
        finalized_at: null, finalization_reason: null, sync_completed_at: null,
        wrapped_key: null, iv: null, ciphertext: null,
        envelope_version: 1, key_wraps: null,
        uploaded_at: new Date(), updated_at: new Date(),
      };
      sessions.set(id, row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('/* sweep */')) {
      const nowIso = String(values[0]);
      const swept: FakeRow[] = [];
      for (const row of sessions.values()) {
        if (row.recording_status === 'draft' && deadlineMs(row) <= Date.parse(nowIso)) {
          row.recording_status = 'finalized'; row.finalization_reason = 'deadline';
          row.finalized_at = new Date(nowIso); row.updated_at = new Date(nowIso);
          swept.push(row);
        }
      }
      return { rows: swept, rowCount: swept.length };
    }
    if (sql.includes('/* lazy-finalize */')) {
      const row = sessions.get(String(values[0]));
      if (!row || row.recording_status !== 'draft' || deadlineMs(row) > Date.parse(String(values[1]))) {
        return { rows: [], rowCount: 0 };
      }
      row.recording_status = 'finalized'; row.finalization_reason = 'deadline';
      row.finalized_at = new Date(String(values[1])); row.updated_at = new Date(String(values[1]));
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('/* manager-replacement */')) {
      const [id, wrappedKey, iv, ciphertext, version, nowIso, envelopeVersion, keyWraps] =
        values as [string, string | null, string, string, number, string, number | null, string | null];
      const row = sessions.get(id);
      if (!row || version <= row.snapshot_version) return { rows: [], rowCount: 0 };
      if (envelopeVersion === 2) {
        row.wrapped_key = null; row.envelope_version = 2;
        row.key_wraps = keyWraps ? JSON.parse(keyWraps) as unknown : null;
      } else if (wrappedKey !== null) {
        row.wrapped_key = wrappedKey;
        if (envelopeVersion === 1) { row.envelope_version = 1; row.key_wraps = null; }
      }
      row.iv = iv; row.ciphertext = ciphertext; row.snapshot_version = version;
      row.sync_status = 'pending'; row.sync_completed_at = null; row.updated_at = new Date(nowIso);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('/* finalize-only */')) {
      const [id, accountUid, nowIso] = values as [string, string, string];
      const row = sessions.get(id);
      if (!row || row.account_uid !== accountUid || row.recording_status !== 'draft') return { rows: [], rowCount: 0 };
      row.recording_status = 'finalized';
      row.finalization_reason ??= 'finish';
      row.finalized_at ??= new Date(nowIso);
      row.updated_at = new Date(nowIso);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('/* sync-complete */')) {
      const [id, accountUid, nowIso] = values as [string, string, string];
      const row = sessions.get(id);
      if (!row || row.account_uid !== accountUid || row.sync_status === 'complete') return { rows: [], rowCount: 0 };
      row.sync_status = 'complete'; row.sync_completed_at = new Date(nowIso); row.updated_at = new Date(nowIso);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('UPDATE sessions')) {
      const [id, accountUid, wrappedKey, iv, ciphertext, version, nowIso, envelopeVersion, keyWraps] =
        values as [string, string, string | null, string, string, number, string, number | null, string | null];
      const row = sessions.get(id);
      if (!row || row.account_uid !== accountUid || row.sync_status === 'complete' || version <= row.snapshot_version) {
        return { rows: [], rowCount: 0 };
      }
      if (envelopeVersion === 2) {
        row.wrapped_key = null; row.envelope_version = 2;
        row.key_wraps = keyWraps ? JSON.parse(keyWraps) as unknown : null;
      } else if (wrappedKey !== null) {
        row.wrapped_key = wrappedKey;
        if (envelopeVersion === 1) { row.envelope_version = 1; row.key_wraps = null; }
      }
      row.iv = iv; row.ciphertext = ciphertext; row.snapshot_version = version;
      row.sync_status = 'pending'; row.sync_completed_at = null;
      row.updated_at = new Date(nowIso);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('hour_slot = $2')) {
      const row = [...sessions.values()].find(item => item.account_uid === values[0] && item.hour_slot === values[1]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('FROM sessions WHERE id = $1')) {
      const row = sessions.get(String(values[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }

    if (sql.includes('hour_slot >= $1')) {
      const [fromIso, toIso] = values as [string, string];
      const rows = [...sessions.values()]
        .filter(row => row.ciphertext !== null
          && Date.parse(row.hour_slot) >= Date.parse(fromIso)
          && Date.parse(row.hour_slot) < Date.parse(toIso))
        .sort((a, b) => Date.parse(b.hour_slot) - Date.parse(a.hour_slot));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('SELECT id,account_uid')) {
      const rows = [...sessions.values()].filter(row => row.ciphertext !== null);
      return { rows, rowCount: rows.length };
    }
    throw new Error(`Unexpected test query: ${sql}`);
  },
};

const auth = createFakeAuthService({ accounts: [
  { email: 'manager@example.test', password: 'manager-password', role: 'manager' },
  { email: 'manager2@example.test', password: 'manager2-password', role: 'manager' },
  { email: 'recorder@example.test', password: 'recorder-password', role: 'recorder' },
  { email: 'recorder2@example.test', password: 'recorder2-password', role: 'recorder' },
  { email: 'recorder3@example.test', password: 'recorder3-password', role: 'recorder' },
] });
const app = createApp(auth, database as unknown as Pool);
let server: Server;
let baseUrl: string;
async function setClock(currentTime: string) {
  fakeNowMs = Date.parse(currentTime);
  const response = await fetch(`${baseUrl}/api/test/clock`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ currentTime }),
  });
  assert.equal(response.status, 200);
}
before(async () => {
  server = app.listen(0);
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server did not bind to a TCP port');
  baseUrl = `http://127.0.0.1:${address.port}`;
  await setClock('2026-12-07T12:34:56.000Z');
});
after(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); });

async function login(email: string, password: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
  });
  assert.equal(response.status, 200);
  return (await response.json() as { token: string }).token;
}
const envelope = (character: string) => ({
  version: 1, wrappedKey: 'W'.repeat(342), iv: 'I'.repeat(16), ciphertext: character.repeat(87_403),
});
const envelopeV2 = (character: string) => ({
  version: 2,
  iv: 'I'.repeat(16),
  ciphertext: character.repeat(87_403),
  wraps: [
    { managerIdentityId: 'manager-a', keyId: 'A'.repeat(64), wrappedKey: 'W'.repeat(342) },
    { managerIdentityId: 'manager-b', keyId: 'B'.repeat(64), wrappedKey: 'W'.repeat(342) },
  ],
});
const frozenSnapshot = (character: string) => ({
  ciphertext: character.repeat(87_403), iv: 'I'.repeat(16),
});
const deviceA = '123e4567-e89b-42d3-a456-426614174000';
const deviceB = '123e4567-e89b-42d3-a456-426614174999';
async function createSession(token: string, deviceId: string, previousHour = false) {
  return fetch(`${baseUrl}/api/sessions`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId, previousHour }),
  });
}
function frozenCreate(token: string, body: Record<string, unknown>) {
  return fetch(`${baseUrl}/api/readings/sessions/create`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

let currentSessionId = '';
let previousSessionId = '';

test('server creation assigns the UTC slot and deadline and resumes drafts', async () => {
  await setClock('2026-12-07T12:34:56.000Z');
  const token = await login('recorder@example.test', 'recorder-password');
  const created = await createSession(token, deviceA);
  assert.equal(created.status, 201);
  const createdBody = await created.json() as { resumed: boolean; session: Record<string, unknown> };
  assert.equal(createdBody.resumed, false);
  assert.equal(createdBody.session.hourSlot, '2026-12-07T12:00:00.000Z');
  assert.equal(createdBody.session.hourSlotUtc, '2026-12-07T12:00:00.000Z');
  assert.equal(createdBody.session.deadline, '2026-12-07T14:00:00.000Z');
  assert.equal(createdBody.session.recordingStatus, 'draft');
  assert.equal(createdBody.session.syncStatus, 'pending');
  assert.equal(createdBody.session.snapshotVersion, 0);
  assert.equal(createdBody.session.finalizationReason, null);
  currentSessionId = String(createdBody.session.id);

  const resumed = await createSession(token, deviceA);
  assert.equal(resumed.status, 200);
  const resumedBody = await resumed.json() as { resumed: boolean; session: { id: string } };
  assert.equal(resumedBody.resumed, true);
  assert.equal(resumedBody.session.id, currentSessionId);

  const previous = await createSession(token, deviceA, true);
  assert.equal(previous.status, 201);
  const previousBody = await previous.json() as { session: { id: string; hourSlot: string } };
  assert.equal(previousBody.session.hourSlot, '2026-12-07T11:00:00.000Z');
  assert.notEqual(previousBody.session.id, currentSessionId);
  previousSessionId = previousBody.session.id;

  const otherDevice = await createSession(token, deviceB, true);
  assert.equal(otherDevice.status, 409);
  assert.equal((await otherDevice.json() as { code: string }).code, 'slot-in-progress');

  const invalid = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceA, previousHour: 'yes' }),
  });
  assert.equal(invalid.status, 400);

  // #184: a manager (the owner carries this role too) can start their own
  // live session for the same slot — per-(account, hour slot) uniqueness
  // keeps it a separate session from the recorder's.
  const manager = await login('manager@example.test', 'manager-password');
  const managerCreated = await createSession(manager, deviceA);
  assert.equal(managerCreated.status, 201);
  const managerBody = await managerCreated.json() as { resumed: boolean; session: { id: string; hourSlot: string } };
  assert.equal(managerBody.resumed, false);
  assert.equal(managerBody.session.hourSlot, '2026-12-07T12:00:00.000Z');
  assert.notEqual(managerBody.session.id, currentSessionId);
});

test('manager drives their own live session end to end; cross-account writes stay refused (#184)', async () => {
  await setClock('2026-12-07T12:34:56.000Z');
  const managerToken = await login('manager2@example.test', 'manager2-password');
  const recorderToken = await login('recorder@example.test', 'recorder-password');

  // Frozen-contract mount: manager create succeeds for the current slot.
  const created = await frozenCreate(managerToken, { hourSlotUtc: '2026-12-07T12:00:00.000Z' });
  assert.equal(created.status, 201);
  const createdBody = await created.json() as { resumed: boolean; id: string; hourSlotUtc: string; deadline: string };
  assert.equal(createdBody.resumed, false);
  assert.equal(createdBody.hourSlotUtc, '2026-12-07T12:00:00.000Z');
  assert.equal(createdBody.deadline, '2026-12-07T14:00:00.000Z');
  const managerSessionId = createdBody.id;

  // Legacy mount resumes the same manager session for the slot.
  const resumed = await createSession(managerToken, deviceA);
  assert.equal(resumed.status, 200);
  const resumedBody = await resumed.json() as { resumed: boolean; session: { id: string } };
  assert.equal(resumedBody.resumed, true);
  assert.equal(resumedBody.session.id, managerSessionId);

  // Previous-hour live start works for a manager too.
  const previous = await createSession(managerToken, deviceA, true);
  assert.equal(previous.status, 201);
  const previousBody = await previous.json() as { session: { id: string; hourSlot: string } };
  assert.equal(previousBody.session.hourSlot, '2026-12-07T11:00:00.000Z');
  assert.notEqual(previousBody.session.id, managerSessionId);

  const draft = (token: string, sessionId: string, version: number, character: string) => fetch(`${baseUrl}/api/sessions/${sessionId}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceA, snapshotVersion: version, envelope: envelope(character) }),
  });
  // Cross-account writes are refused: handlers bind sessions to the caller.
  assert.equal((await draft(recorderToken, managerSessionId, 1, 'A')).status, 404);
  assert.equal((await draft(managerToken, currentSessionId, 1, 'A')).status, 404);

  const putDraft = await draft(managerToken, managerSessionId, 1, 'A');
  assert.equal(putDraft.status, 200);
  assert.equal((await putDraft.json() as Record<string, unknown>).ack, 'draft');

  const state = await fetch(`${baseUrl}/api/sessions/${managerSessionId}/state?deviceId=${deviceA}`, {
    headers: { Authorization: `Bearer ${managerToken}` },
  });
  assert.equal(state.status, 200);
  assert.equal((await state.json() as { snapshotVersion: number }).snapshotVersion, 1);

  const finalize = await fetch(`${baseUrl}/api/sessions/${managerSessionId}/finalize`, {
    method: 'POST', headers: { Authorization: `Bearer ${managerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceA, snapshotVersion: 2, envelope: envelope('B') }),
  });
  assert.equal(finalize.status, 200);
  const finalizeBody = await finalize.json() as Record<string, unknown>;
  assert.equal(finalizeBody.recordingStatus, 'finalized');
  assert.equal(finalizeBody.finalizationReason, 'finish');

  const syncComplete = await fetch(`${baseUrl}/api/sessions/${managerSessionId}/sync-complete`, {
    method: 'POST', headers: { Authorization: `Bearer ${managerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceA }),
  });
  assert.equal(syncComplete.status, 200);
  assert.equal((await syncComplete.json() as Record<string, unknown>).syncCompleteAck, true);

  // Recorder create is unchanged: the recorder resumes their own draft.
  const recorderResumed = await createSession(recorderToken, deviceA);
  assert.equal(recorderResumed.status, 200);
  assert.equal((await recorderResumed.json() as { session: { id: string } }).session.id, currentSessionId);
});

test('snapshot versions guard drafts; finalize and sync-complete are independent', async () => {
  const token = await login('recorder@example.test', 'recorder-password');
  const putDraft = (version: number, character: string) => fetch(`${baseUrl}/api/sessions/${currentSessionId}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceA, snapshotVersion: version, envelope: envelope(character) }),
  });
  const first = await putDraft(1, 'A');
  assert.equal(first.status, 200);
  const firstBody = await first.json() as Record<string, unknown>;
  assert.equal(firstBody.ack, 'draft');
  assert.equal(firstBody.snapshotVersion, 1);
  assert.equal(firstBody.recordingStatus, 'draft');
  assert.equal(firstBody.syncStatus, 'pending');
  assert.equal(firstBody.draftAck, true);
  assert.equal(firstBody.finalizationAck, false);
  assert.equal(firstBody.syncCompleteAck, false);
  assert.equal((await putDraft(1, 'A')).status, 200);
  const conflict = await putDraft(1, 'B');
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json() as { code: string }).code, 'snapshot-version-conflict');
  assert.equal((await putDraft(2, 'B')).status, 200);
  const stale = await putDraft(1, 'A');
  assert.equal(stale.status, 409);
  assert.equal((await stale.json() as { code: string; currentVersion: number }).currentVersion, 2);

  // Sync-complete requires finalization first.
  const premature = await fetch(`${baseUrl}/api/sessions/${currentSessionId}/sync-complete`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceA }),
  });
  assert.equal(premature.status, 409);
  assert.equal((await premature.json() as { code: string }).code, 'not-finalized');

  const finalize = () => fetch(`${baseUrl}/api/sessions/${currentSessionId}/finalize`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceA, snapshotVersion: 3, envelope: envelope('C') }),
  });
  const finalized = await finalize();
  assert.equal(finalized.status, 200);
  const finalizedBody = await finalized.json() as Record<string, unknown>;
  assert.equal(finalizedBody.ack, 'finalize');
  assert.equal(finalizedBody.snapshotVersion, 3);
  assert.equal(finalizedBody.recordingStatus, 'finalized');
  assert.equal(finalizedBody.syncStatus, 'pending');
  assert.equal(finalizedBody.finalizationReason, 'finish');
  assert.equal(typeof finalizedBody.finalizedAt, 'string');
  assert.equal(finalizedBody.finalizationAck, true);
  assert.equal(finalizedBody.syncCompleteAck, false);
  const repeatFinalize = await finalize();
  assert.equal(repeatFinalize.status, 200);
  assert.equal((await repeatFinalize.json() as Record<string, unknown>).finalizedAt, finalizedBody.finalizedAt);

  // Post-final delayed sync still lands via the draft endpoint (#23 path).
  const delayed = await putDraft(4, 'D');
  assert.equal(delayed.status, 200);
  const delayedBody = await delayed.json() as Record<string, unknown>;
  assert.equal(delayedBody.ack, 'draft');
  assert.equal(delayedBody.recordingStatus, 'finalized');
  assert.equal(delayedBody.syncStatus, 'pending');

  const syncComplete = () => fetch(`${baseUrl}/api/sessions/${currentSessionId}/sync-complete`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceA }),
  });
  const completed = await syncComplete();
  assert.equal(completed.status, 200);
  const completedBody = await completed.json() as Record<string, unknown>;
  assert.equal(completedBody.ack, 'sync-complete');
  assert.equal(completedBody.syncStatus, 'complete');
  assert.equal(completedBody.syncCompleteAck, true);
  assert.equal((await syncComplete()).status, 200);

  const immutable = await putDraft(5, 'E');
  assert.equal(immutable.status, 409);
  assert.equal((await immutable.json() as { code: string }).code, 'session-complete');
  // Identical replay of the confirmed snapshot remains idempotent.
  assert.equal((await putDraft(4, 'D')).status, 200);

  const recreate = await createSession(token, deviceA);
  assert.equal(recreate.status, 409);
  assert.equal((await recreate.json() as { code: string }).code, 'slot-finalized');

  const state = await fetch(`${baseUrl}/api/sessions/${currentSessionId}/state?deviceId=${deviceA}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(state.status, 200);
  const stateBody = await state.json() as { session: Record<string, unknown> };
  assert.equal(stateBody.session.recordingStatus, 'finalized');
  assert.equal(stateBody.session.syncStatus, 'complete');
  assert.equal(stateBody.session.snapshotVersion, 4);
  assert.equal(stateBody.session.finalizationReason, 'finish');
});

test('finalized sessions with sync pending still accept delayed snapshots', async () => {
  const token = await login('recorder@example.test', 'recorder-password');
  const row = sessions.get(previousSessionId)!;
  row.recording_status = 'finalized';
  row.finalization_reason = 'deadline';
  row.finalized_at = new Date();

  const otherDeviceState = await fetch(`${baseUrl}/api/sessions/${previousSessionId}/state?deviceId=${deviceB}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(otherDeviceState.status, 403);

  const delayed = await fetch(`${baseUrl}/api/sessions/${previousSessionId}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceA, snapshotVersion: 1, envelope: envelope('E') }),
  });
  assert.equal(delayed.status, 200);
  const delayedBody = await delayed.json() as Record<string, unknown>;
  assert.equal(delayedBody.ack, 'draft');
  assert.equal(delayedBody.recordingStatus, 'finalized');
  assert.equal(delayedBody.syncStatus, 'pending');
  assert.equal(delayedBody.finalizationAck, true);
  assert.equal(delayedBody.syncCompleteAck, false);

  const completed = await fetch(`${baseUrl}/api/sessions/${previousSessionId}/sync-complete`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceA }),
  });
  assert.equal(completed.status, 200);
  assert.equal((await completed.json() as { ack: string }).ack, 'sync-complete');
});

test('frozen creation accepts only the current or previous UTC hour slot', async () => {
  await setClock('2026-12-07T15:10:00.000Z');
  const token = await login('recorder@example.test', 'recorder-password');
  const previous = await frozenCreate(token, { hourSlotUtc: '2026-12-07T14:00:00.000Z' });
  assert.equal(previous.status, 201);
  const previousBody = await previous.json() as { session: Record<string, unknown>; hourSlotUtc: string; deadline: string };
  assert.equal(previousBody.hourSlotUtc, '2026-12-07T14:00:00.000Z');
  assert.equal(previousBody.deadline, '2026-12-07T16:00:00.000Z');
  assert.equal(previousBody.session.hourSlotUtc, '2026-12-07T14:00:00.000Z');

  for (const hourSlotUtc of ['2026-12-07T13:00:00.000Z', '2026-12-07T16:00:00.000Z', '2026-12-07T14:30:00.000Z', 'not-a-date']) {
    const invalid = await frozenCreate(token, { hourSlotUtc });
    assert.equal(invalid.status, 400, hourSlotUtc);
    assert.equal((await invalid.json() as { code: string }).code, 'invalid-hour-slot');
  }
});

test('concurrent creation races produce one session; other recorders are independent', async () => {
  await setClock('2026-12-07T18:05:00.000Z');
  const token = await login('recorder@example.test', 'recorder-password');
  const [a, b] = await Promise.all([frozenCreate(token, {}), frozenCreate(token, {})]);
  assert.deepEqual([a.status, b.status].sort(), [200, 201]);
  const aBody = await a.json() as { id: string; resumed: boolean };
  const bBody = await b.json() as { id: string; resumed: boolean };
  assert.equal(aBody.id, bBody.id);
  assert.deepEqual([aBody.resumed, bBody.resumed].sort(), [false, true]);

  const token2 = await login('recorder2@example.test', 'recorder2-password');
  const independent = await frozenCreate(token2, {});
  assert.equal(independent.status, 201);
  const independentBody = await independent.json() as { id: string };
  assert.notEqual(independentBody.id, aBody.id);
});

test('sweep finalizes past-deadline drafts idempotently; access lazy-finalizes too', async () => {
  await setClock('2026-12-07T20:15:00.000Z');
  const token = await login('recorder@example.test', 'recorder-password');
  const created = await frozenCreate(token, {});
  assert.equal(created.status, 201);
  const sweepSessionId = (await created.json() as { id: string }).id;
  const sweepUrl = `${baseUrl}/api/readings/sessions/sweep`;

  delete process.env.CRON_SECRET;
  const unconfigured = await fetch(sweepUrl, { headers: { Authorization: 'Bearer anything' } });
  assert.equal(unconfigured.status, 503);

  process.env.CRON_SECRET = 'test-cron-secret';
  try {
    assert.equal((await fetch(sweepUrl)).status, 401);
    assert.equal((await fetch(sweepUrl, { headers: { Authorization: 'Bearer wrong-secret' } })).status, 401);

    await setClock('2026-12-07T22:00:01.000Z');
    const swept = await fetch(sweepUrl, { headers: { Authorization: 'Bearer test-cron-secret' } });
    assert.equal(swept.status, 200);
    const sweptBody = await swept.json() as { ack: string; finalizedCount: number };
    assert.equal(sweptBody.ack, 'sweep');
    assert.ok(sweptBody.finalizedCount >= 1);
    const row = sessions.get(sweepSessionId)!;
    assert.equal(row.recording_status, 'finalized');
    assert.equal(row.finalization_reason, 'deadline');
    assert.equal(row.sync_status, 'pending');

    const again = await fetch(sweepUrl, { method: 'POST', headers: { Authorization: 'Bearer test-cron-secret' } });
    assert.equal(again.status, 200);
    assert.equal((await again.json() as { finalizedCount: number }).finalizedCount, 0);

    // Recorder finalize after a deadline sweep keeps the deadline reason.
    const finalize = await fetch(`${baseUrl}/api/readings/sessions/${sweepSessionId}/finalize`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(finalize.status, 200);
    const finalizeBody = await finalize.json() as Record<string, unknown>;
    assert.equal(finalizeBody.ack, 'finalize');
    assert.equal(finalizeBody.finalizationReason, 'deadline');
  } finally {
    delete process.env.CRON_SECRET;
  }

  // Lazy finalization: no sweep call after the deadline passes.
  await setClock('2026-12-08T09:05:00.000Z');
  const lazyCreated = await frozenCreate(token, {});
  assert.equal(lazyCreated.status, 201);
  const lazyId = (await lazyCreated.json() as { id: string }).id;
  await setClock('2026-12-08T11:00:00.000Z');
  const state = await fetch(`${baseUrl}/api/readings/sessions/${lazyId}/state`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(state.status, 200);
  const stateBody = await state.json() as Record<string, unknown>;
  assert.equal(stateBody.recordingStatus, 'finalized');
  assert.equal(stateBody.finalizationReason, 'deadline');
  assert.equal(stateBody.syncStatus, 'pending');

  // A post-deadline upload without any sweep is accepted as delayed sync.
  const delayedPut = await fetch(`${baseUrl}/api/readings/sessions/${lazyId}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshotVersion: 1, ...frozenSnapshot('L') }),
  });
  assert.equal(delayedPut.status, 200);
  const delayedBody = await delayedPut.json() as Record<string, unknown>;
  assert.equal(delayedBody.ack, 'draft');
  assert.equal(delayedBody.recordingStatus, 'finalized');
  assert.equal(delayedBody.finalizationReason, 'deadline');
});

test('a second recorder sign-in revokes the first; managers stay exempt', async () => {
  const first = await login('recorder2@example.test', 'recorder2-password');
  const second = await login('recorder2@example.test', 'recorder2-password');
  const revoked = await fetch(`${baseUrl}/api/readings/sessions/create`, {
    method: 'POST', headers: { Authorization: `Bearer ${first}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(revoked.status, 401);
  const active = await fetch(`${baseUrl}/api/readings/sessions/create`, {
    method: 'POST', headers: { Authorization: `Bearer ${second}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(active.status, 201);

  const managerA = await login('manager@example.test', 'manager-password');
  const managerB = await login('manager@example.test', 'manager-password');
  assert.equal((await fetch(`${baseUrl}/api/sessions`, { headers: { Authorization: `Bearer ${managerA}` } })).status, 200);
  assert.equal((await fetch(`${baseUrl}/api/sessions`, { headers: { Authorization: `Bearer ${managerB}` } })).status, 200);
});

test('a Firebase recorder take-over sign-in revokes the prior device session; managers stay exempt (#67)', async () => {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const stamps: Record<string, number> = {
    'fb-recorder-old': nowSeconds - 30,
    'fb-recorder-new': nowSeconds,
    'fb-manager-a': nowSeconds - 30,
    'fb-manager-b': nowSeconds,
  };
  const uids: Record<string, string> = {
    'fb-recorder-old': 'fb-recorder', 'fb-recorder-new': 'fb-recorder',
    'fb-manager-a': 'fb-manager', 'fb-manager-b': 'fb-manager',
  };
  const adminAuth = {
    async createUser() { throw new Error('Not used'); },
    async deleteUser() { throw new Error('Not used'); },
    async updateUser() {},
    async verifyIdToken(token: string) {
      const uid = uids[token];
      if (!uid || stamps[token] === undefined) throw new Error('Unknown token');
      return { uid, email: `${uid}@example.test`, auth_time: stamps[token], firebase: { sign_in_second_factor: 'phone' } };
    },
  } as unknown as FirebaseAdminAuth;
  roles.set('fb-recorder', 'recorder');
  roles.set('fb-manager', 'manager');
  recorderStamps.delete('fb-recorder');
  recorderStamps.delete('fb-manager');
  const fbApp = createApp(createFirebaseAuthService({ adminAuth }), database as unknown as Pool);
  const fbServer = fbApp.listen(0);
  await new Promise<void>(resolve => fbServer.once('listening', resolve));
  const fbAddress = fbServer.address();
  assert.ok(fbAddress && typeof fbAddress === 'object');
  const fbBase = `http://127.0.0.1:${fbAddress.port}`;
  const fbFetch = (path: string, token: string, init: RequestInit = {}) => fetch(`${fbBase}${path}`, {
    ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
  try {
    // First device signs in (records its stamp) and creates a session.
    assert.equal((await fbFetch('/api/auth/login-event', 'fb-recorder-old', { method: 'POST', body: '{}' })).status, 204);
    const created = await fbFetch('/api/readings/sessions/create', 'fb-recorder-old', { method: 'POST', body: '{}' });
    assert.ok([200, 201].includes(created.status), `create status ${created.status}`);
    const sessionId = (await created.json() as { id: string }).id;
    assert.equal((await fbFetch(`/api/readings/sessions/${sessionId}/state`, 'fb-recorder-old')).status, 200);
    // Second device signs in: /api/auth/me alone still rejects the fresh
    // sign-in while the stored stamp belongs to the old device, which is
    // why the client must report login-event BEFORE checking me (the
    // stamp registration opts out of the stamp check, me enforces it).
    assert.equal((await fbFetch('/api/auth/me', 'fb-recorder-new')).status, 401);
    assert.equal((await fbFetch('/api/auth/login-event', 'fb-recorder-new', { method: 'POST', body: '{}' })).status, 204);
    assert.equal((await fbFetch('/api/auth/me', 'fb-recorder-new')).status, 200);
    // The prior device session is now revoked everywhere.
    assert.equal((await fbFetch('/api/auth/me', 'fb-recorder-old')).status, 401);
    assert.equal((await fbFetch(`/api/readings/sessions/${sessionId}/state`, 'fb-recorder-old')).status, 401);
    assert.equal((await fbFetch(`/api/readings/sessions/${sessionId}/state`, 'fb-recorder-new')).status, 200);
    // Managers are exempt: a second manager sign-in revokes nothing.
    assert.equal((await fbFetch('/api/auth/login-event', 'fb-manager-a', { method: 'POST', body: '{}' })).status, 204);
    assert.equal((await fbFetch('/api/sessions', 'fb-manager-a')).status, 200);
    assert.equal((await fbFetch('/api/auth/login-event', 'fb-manager-b', { method: 'POST', body: '{}' })).status, 204);
    assert.equal((await fbFetch('/api/sessions', 'fb-manager-a')).status, 200);
    assert.equal((await fbFetch('/api/sessions', 'fb-manager-b')).status, 200);
  } finally {
    await new Promise<void>((resolve, reject) => fbServer.close(error => error ? reject(error) : resolve()));
  }
});

test('manager replacement bumps the version after sync-complete; recorder uploads stay rejected', async () => {
  await setClock('2026-12-08T13:20:00.000Z');
  const token = await login('recorder@example.test', 'recorder-password');
  const created = await frozenCreate(token, {});
  assert.equal(created.status, 201);
  const sessionId = (await created.json() as { id: string }).id;
  const base = `${baseUrl}/api/readings/sessions/${sessionId}`;
  const putFrozen = (version: number, character: string, bearer: string) => fetch(`${base}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshotVersion: version, ...frozenSnapshot(character) }),
  });
  const first = await putFrozen(1, 'F', token);
  assert.equal(first.status, 200);
  assert.equal((await first.json() as { ack: string }).ack, 'draft');
  // Frozen snapshots preserve the stored wrapped key (owned by #69).
  assert.equal(sessions.get(sessionId)!.wrapped_key, null);

  const finalize = await fetch(`${base}/finalize`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(finalize.status, 200);
  assert.equal((await finalize.json() as { ack: string }).ack, 'finalize');
  const complete = await fetch(`${base}/sync-complete`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(complete.status, 200);
  assert.equal((await complete.json() as { ack: string }).ack, 'sync-complete');
  assert.equal((await putFrozen(2, 'G', token)).status, 409);

  const manager = await login('manager@example.test', 'manager-password');
  const recorderReplacement = await fetch(`${base}/manager-replacement`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshotVersion: 2, ...frozenSnapshot('H') }),
  });
  assert.equal(recorderReplacement.status, 403);

  const replacement = await fetch(`${base}/manager-replacement`, {
    method: 'PUT', headers: { Authorization: `Bearer ${manager}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshotVersion: 2, ...frozenSnapshot('H') }),
  });
  assert.equal(replacement.status, 200);
  const replacementBody = await replacement.json() as Record<string, unknown>;
  assert.equal(replacementBody.ack, 'manager-replacement');
  assert.equal(replacementBody.snapshotVersion, 2);
  assert.equal(replacementBody.syncStatus, 'pending');

  const staleRecorder = await putFrozen(2, 'G', token);
  assert.equal(staleRecorder.status, 409);
  assert.equal((await staleRecorder.json() as { code: string }).code, 'snapshot-version-conflict');
  const equalReplacement = await fetch(`${base}/manager-replacement`, {
    method: 'PUT', headers: { Authorization: `Bearer ${manager}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshotVersion: 2, ...frozenSnapshot('H') }),
  });
  assert.equal(equalReplacement.status, 409);

  const resumedSync = await putFrozen(3, 'I', token);
  assert.equal(resumedSync.status, 200);
  const recomplete = await fetch(`${base}/sync-complete`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(recomplete.status, 200);
});

test('frozen draft uploads: idempotent retries accepted, stale and conflicting versions rejected (#21)', async () => {
  await setClock('2026-12-09T08:10:00.000Z');
  const token = await login('recorder@example.test', 'recorder-password');
  const created = await frozenCreate(token, { deviceId: deviceA });
  assert.equal(created.status, 201);
  const sessionId = (await created.json() as { id: string }).id;
  const putFrozen = (version: number, character: string) => fetch(`${baseUrl}/api/readings/sessions/${sessionId}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceA, snapshotVersion: version, ...frozenSnapshot(character) }),
  });
  const first = await putFrozen(1, 'X');
  assert.equal(first.status, 200);
  const firstBody = await first.json() as Record<string, unknown>;
  assert.equal(firstBody.ack, 'draft');
  assert.equal(firstBody.snapshotVersion, 1);
  assert.equal(firstBody.syncCompleteAck, false);
  // Retry of the same version with identical ciphertext is idempotent.
  assert.equal((await putFrozen(1, 'X')).status, 200);
  // Same version with different ciphertext conflicts; higher replaces.
  const conflict = await putFrozen(1, 'Y');
  assert.equal(conflict.status, 409);
  const conflictBody = await conflict.json() as { code: string; currentVersion: number };
  assert.equal(conflictBody.code, 'snapshot-version-conflict');
  assert.equal(conflictBody.currentVersion, 1);
  assert.equal((await putFrozen(2, 'Y')).status, 200);
  // A delayed older snapshot cannot overwrite the newer accepted state.
  const stale = await putFrozen(1, 'X');
  assert.equal(stale.status, 409);
  const staleBody = await stale.json() as { code: string; currentVersion: number };
  assert.equal(staleBody.code, 'stale-snapshot');
  assert.equal(staleBody.currentVersion, 2);
});

test('v2 envelopes upload with one wrap per manager and manager fetch can filter to the unlocking wrap', async () => {
  const clockResponse = await fetch(`${baseUrl}/api/test/clock`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ currentTime: '2026-12-07T13:34:56.000Z' }),
  });
  assert.equal(clockResponse.status, 200);
  const token = await login('recorder@example.test', 'recorder-password');
  const created = await createSession(token, deviceA);
  assert.equal(created.status, 201);
  const v2SessionId = String(((await created.json()) as { session: { id: string } }).session.id);

  const invalid = await fetch(`${baseUrl}/api/sessions/${v2SessionId}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceId: deviceA, snapshotVersion: 1,
      envelope: { version: 2, iv: 'I'.repeat(16), ciphertext: 'D'.repeat(87_403), wraps: [] },
    }),
  });
  assert.equal(invalid.status, 400);

  const draft = await fetch(`${baseUrl}/api/sessions/${v2SessionId}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceA, snapshotVersion: 1, envelope: envelopeV2('D') }),
  });
  assert.equal(draft.status, 200);

  const manager = await login('manager@example.test', 'manager-password');
  type ListedSession = {
    id: string;
    envelope: {
      version: number; wrappedKey?: string;
      wraps?: Array<{ managerIdentityId: string; keyId: string; wrappedKey: string }>;
    };
  };
  const listed = await (await fetch(`${baseUrl}/api/sessions`, {
    headers: { Authorization: `Bearer ${manager}` },
  })).json() as { sessions: ListedSession[] };
  const v2Listed = listed.sessions.find(session => session.id === v2SessionId)!;
  assert.equal(v2Listed.envelope.version, 2);
  assert.equal(v2Listed.envelope.wraps?.length, 2);
  const v1Listed = listed.sessions.find(session => session.id === currentSessionId)!;
  assert.equal(v1Listed.envelope.version, 1);
  assert.equal(v1Listed.envelope.wrappedKey, 'W'.repeat(342));

  const filtered = await (await fetch(`${baseUrl}/api/sessions?managerIdentityId=manager-b`, {
    headers: { Authorization: `Bearer ${manager}` },
  })).json() as { sessions: ListedSession[] };
  const filteredV2 = filtered.sessions.find(session => session.id === v2SessionId)!;
  assert.deepEqual(filteredV2.envelope.wraps?.map(wrap => wrap.managerIdentityId), ['manager-b']);
});

test('only the admin can fetch sessions; sessions from two recorders both appear to the manager (#25)', async () => {
  await setClock('2026-12-11T09:15:00.000Z');
  const recorderA = await login('recorder@example.test', 'recorder-password');
  const recorderB = await login('recorder2@example.test', 'recorder2-password');

  async function uploadForRecorder(token: string, deviceId: string, character: string): Promise<string> {
    const created = await createSession(token, deviceId);
    assert.ok(created.status === 200 || created.status === 201, `create failed with ${created.status}`);
    const sessionId = String(((await created.json()) as { session: { id: string } }).session.id);
    const draft = await fetch(`${baseUrl}/api/sessions/${sessionId}/draft`, {
      method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId, snapshotVersion: 1, envelope: envelope(character) }),
    });
    assert.equal(draft.status, 200);
    return sessionId;
  }

  const sessionA = await uploadForRecorder(recorderA, deviceA, 'P');
  const sessionB = await uploadForRecorder(recorderB, deviceB, 'Q');
  assert.notEqual(sessionA, sessionB);

  const recorderList = await fetch(`${baseUrl}/api/sessions`, { headers: { Authorization: `Bearer ${recorderA}` } });
  assert.equal(recorderList.status, 403);
  assert.equal((await recorderList.json() as { error: string }).error, 'Manager access is required');
  assert.equal((await fetch(`${baseUrl}/api/sessions`, { headers: { Authorization: `Bearer ${recorderB}` } })).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/sessions`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/readings/sessions`, { headers: { Authorization: `Bearer ${recorderA}` } })).status, 403);

  const manager = await login('manager@example.test', 'manager-password');
  const listed = await fetch(`${baseUrl}/api/sessions`, { headers: { Authorization: `Bearer ${manager}` } });
  assert.equal(listed.status, 200);
  const listedBody = await listed.json() as { sessions: Array<{ id: string; accountId: string }> };
  const byId = new Map(listedBody.sessions.map(session => [session.id, session.accountId]));
  assert.equal(byId.get(sessionA), 'recorder@example.test');
  assert.equal(byId.get(sessionB), 'recorder2@example.test');
});

test('manager session list filters by hour-slot range and clamps to the retention window (#27)', async () => {
  await setClock('2026-12-10T12:34:56.000Z');
  const manager = await login('manager@example.test', 'manager-password');
  const recorder = await login('recorder@example.test', 'recorder-password');
  const seed = (id: string, hourSlot: string) => {
    sessions.set(id, {
      id, account_uid: 'recorder-seed', device_id: deviceA, hour_slot: hourSlot,
      recording_status: 'finalized', sync_status: 'complete', snapshot_version: 1,
      finalized_at: new Date(hourSlot), finalization_reason: 'finish', sync_completed_at: new Date(hourSlot),
      wrapped_key: 'W'.repeat(342), iv: 'I'.repeat(16), ciphertext: 'S'.repeat(87_403),
      envelope_version: 1, key_wraps: null,
      uploaded_at: new Date(), updated_at: new Date(),
    });
  };
  const olderId = '11111111-1111-4111-8111-111111111111';
  const middleId = '22222222-2222-4222-8222-222222222222';
  const newerId = '33333333-3333-4333-8333-333333333333';
  const expiredId = '44444444-4444-4444-8444-444444444444';
  seed(olderId, '2026-12-08T10:00:00.000Z');
  seed(middleId, '2026-12-09T10:00:00.000Z');
  seed(newerId, '2026-12-10T11:00:00.000Z');
  seed(expiredId, '2026-06-01T10:00:00.000Z');

  type ListedRange = { from: string; to: string; retentionDays: number; clamped: boolean };
  type Listed = { id: string; hourSlot: string };
  const list = async (query: string, token = manager) => {
    const response = await fetch(`${baseUrl}/api/sessions?${query}`, { headers: { Authorization: `Bearer ${token}` } });
    return { response, body: await response.json() as { sessions?: Listed[]; range?: ListedRange; error?: string; code?: string } };
  };

  // [from, to) on the plaintext hour slot: only the middle slot qualifies.
  const inRange = await list('from=2026-12-09T10%3A00%3A00.000Z&to=2026-12-09T11%3A00%3A00.000Z');
  assert.equal(inRange.response.status, 200);
  assert.deepEqual(inRange.body.sessions?.map(session => session.id), [middleId]);
  assert.equal(inRange.body.range?.clamped, false);
  assert.equal(inRange.body.range?.retentionDays, 90);

  // A range wider than retention clamps to the retained window and never
  // returns the expired session (retention runs before the list).
  const wide = await list('from=2026-06-01T00%3A00%3A00.000Z&to=2027-01-01T00%3A00%3A00.000Z');
  assert.equal(wide.response.status, 200);
  assert.equal(wide.body.range?.clamped, true);
  assert.equal(wide.body.range?.from, '2026-09-11T12:34:56.000Z');
  const wideIds = wide.body.sessions?.map(session => session.id) ?? [];
  assert.ok(wideIds.includes(olderId) && wideIds.includes(middleId) && wideIds.includes(newerId), wideIds.join(','));
  assert.equal(wideIds.includes(expiredId), false);
  assert.ok((wide.body.sessions ?? []).every(session => session.hourSlot >= '2026-09-11T12:34:56.000Z'));

  // Invalid, reversed, and half-open ranges are rejected; recorders cannot list.
  for (const query of [
    'from=not-a-date&to=2026-12-10T00%3A00%3A00.000Z',
    'from=2026-12-10T00%3A00%3A00.000Z&to=2026-12-09T00%3A00%3A00.000Z',
    'from=2026-12-09T00%3A00%3A00.000Z',
  ]) {
    const rejected = await list(query);
    assert.equal(rejected.response.status, 400, query);
    assert.equal(rejected.body.code, 'invalid-range', query);
  }
  assert.equal((await list('from=2026-12-09T00%3A00%3A00.000Z&to=2026-12-10T00%3A00%3A00.000Z', recorder)).response.status, 403);
});

test('deadline is slot start plus two hours regardless of creation minute or client-supplied values (#22)', async () => {
  await setClock('2026-12-09T15:45:00.000Z');
  const token = await login('recorder@example.test', 'recorder-password');
  // A client-supplied deadline must be ignored: the server derives the
  // deadline only from the authoritative UTC hour slot it assigns.
  const created = await frozenCreate(token, { deadline: '2026-12-09T23:00:00.000Z' });
  assert.equal(created.status, 201);
  const createdBody = await created.json() as { id: string; hourSlotUtc: string; deadline: string; session: Record<string, unknown> };
  assert.equal(createdBody.hourSlotUtc, '2026-12-09T15:00:00.000Z');
  assert.equal(createdBody.deadline, '2026-12-09T17:00:00.000Z');
  assert.equal(createdBody.session.deadline, '2026-12-09T17:00:00.000Z');
  const sessionId = createdBody.id;

  // A device-chosen future slot cannot move the deadline: only the
  // server's current or previous hour is accepted at creation.
  const future = await frozenCreate(token, { hourSlotUtc: '2026-12-09T18:00:00.000Z' });
  assert.equal(future.status, 400);
  assert.equal((await future.json() as { code: string }).code, 'invalid-hour-slot');

  // The sweep finalizes exactly at the deadline, not a millisecond before,
  // with no recorder action and no intervening session request.
  process.env.CRON_SECRET = 'test-cron-secret';
  try {
    const sweep = (method: string) => fetch(`${baseUrl}/api/readings/sessions/sweep`, {
      method, headers: { Authorization: 'Bearer test-cron-secret' },
    });
    await setClock('2026-12-09T16:59:59.999Z');
    assert.equal((await sweep('GET')).status, 200);
    assert.equal(sessions.get(sessionId)!.recording_status, 'draft');

    await setClock('2026-12-09T17:00:00.000Z');
    const swept = await sweep('GET');
    assert.equal(swept.status, 200);
    assert.equal((await swept.json() as { ack: string }).ack, 'sweep');
    const row = sessions.get(sessionId)!;
    assert.equal(row.recording_status, 'finalized');
    assert.equal(row.finalization_reason, 'deadline');
    assert.equal(row.sync_status, 'pending');
    assert.equal(row.finalized_at?.toISOString(), '2026-12-09T17:00:00.000Z');

    // Re-running the sweep is harmless and finalizes nothing new.
    const again = await sweep('POST');
    assert.equal(again.status, 200);
    assert.equal((await again.json() as { finalizedCount: number }).finalizedCount, 0);
  } finally {
    delete process.env.CRON_SECRET;
  }

  // Finalized is not sync-complete: delayed in-window sync still lands,
  // and only the sync-complete confirmation completes the lifecycle.
  const delayed = await fetch(`${baseUrl}/api/readings/sessions/${sessionId}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshotVersion: 1, ...frozenSnapshot('Z') }),
  });
  assert.equal(delayed.status, 200);
  const delayedBody = await delayed.json() as Record<string, unknown>;
  assert.equal(delayedBody.ack, 'draft');
  assert.equal(delayedBody.recordingStatus, 'finalized');
  assert.equal(delayedBody.finalizationReason, 'deadline');
  assert.equal(delayedBody.syncStatus, 'pending');
  assert.equal(delayedBody.finalizationAck, true);
  assert.equal(delayedBody.syncCompleteAck, false);

  const stateResponse = await fetch(`${baseUrl}/api/readings/sessions/${sessionId}/state`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(stateResponse.status, 200);
  const stateBody = await stateResponse.json() as Record<string, unknown>;
  assert.equal(stateBody.recordingStatus, 'finalized');
  assert.equal(stateBody.syncStatus, 'pending');
  assert.equal(stateBody.deadline, '2026-12-09T17:00:00.000Z');
});

type RevertListEntry = {
  id: string; managerUid: string; managerEmail: string | null; scope: unknown;
  outcome: string; priorSnapshotVersion: number | null; newSnapshotVersion: number | null;
  undoneRevertId: string | null; changedAt: string | null;
};

async function finalizedSessionAt(clockIso: string, character: string) {
  await setClock(clockIso);
  const token = await login('recorder@example.test', 'recorder-password');
  const created = await frozenCreate(token, {});
  assert.equal(created.status, 201);
  const sessionId = (await created.json() as { id: string }).id;
  const base = `${baseUrl}/api/readings/sessions/${sessionId}`;
  const put = await fetch(`${base}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshotVersion: 1, ...frozenSnapshot(character) }),
  });
  assert.equal(put.status, 200);
  assert.equal((await fetch(`${base}/finalize`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}',
  })).status, 200);
  assert.equal((await fetch(`${base}/sync-complete`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}',
  })).status, 200);
  return { token, sessionId, base };
}

function managerReplacement(base: string, manager: string, body: Record<string, unknown>) {
  return fetch(`${base}/manager-replacement`, {
    method: 'PUT', headers: { Authorization: `Bearer ${manager}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function listReverts(base: string, manager: string) {
  const response = await fetch(`${base}/reverts`, { headers: { Authorization: `Bearer ${manager}` } });
  assert.equal(response.status, 200);
  return await response.json() as { sessionId: string; snapshotVersion: number; reverts: RevertListEntry[] };
}

test('drafts cannot be reverted; the rejected attempt is audited without undo material (#30)', async () => {
  await setClock('2026-12-10T09:05:00.000Z');
  const token = await login('recorder@example.test', 'recorder-password');
  const created = await frozenCreate(token, {});
  assert.equal(created.status, 201);
  const sessionId = (await created.json() as { id: string }).id;
  const base = `${baseUrl}/api/readings/sessions/${sessionId}`;
  const put = await fetch(`${base}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshotVersion: 1, ...frozenSnapshot('Q') }),
  });
  assert.equal(put.status, 200);

  const manager = await login('manager@example.test', 'manager-password');
  const rejected = await managerReplacement(base, manager, {
    snapshotVersion: 2, envelope: envelopeV2('R'), scope: { kind: 'cell', row: 3, field: 'temp' },
  });
  assert.equal(rejected.status, 409);
  const rejectedBody = await rejected.json() as { code: string; currentVersion: number };
  assert.equal(rejectedBody.code, 'session-not-finalized');
  assert.equal(rejectedBody.currentVersion, 1);
  assert.equal(sessions.get(sessionId)!.ciphertext, 'Q'.repeat(87_403));

  const audit = await listReverts(base, manager);
  assert.equal(audit.reverts.length, 1);
  assert.equal(audit.reverts[0].outcome, 'rejected');
  assert.deepEqual(audit.reverts[0].scope, { kind: 'cell', row: 3, field: 'temp' });
  assert.equal(audit.reverts[0].managerEmail, 'manager@example.test');
  assert.equal(typeof audit.reverts[0].managerUid, 'string');
  assert.ok(audit.reverts[0].managerUid.length > 0);
  assert.equal(typeof audit.reverts[0].changedAt, 'string');

  const undo = await fetch(`${base}/revert-undo`, {
    method: 'POST', headers: { Authorization: `Bearer ${manager}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(undo.status, 409);
  assert.equal((await undo.json() as { code: string }).code, 'session-not-finalized');
});

test('revert swaps ciphertext and wraps atomically, audits, rejects stale recorder uploads, and undo restores as a new version (#30)', async () => {
  const { token, sessionId, base } = await finalizedSessionAt('2026-12-10T11:20:00.000Z', 'K');
  const manager = await login('manager@example.test', 'manager-password');
  const securityBefore = securityInsertCount;

  const recorderUndo = await fetch(`${base}/revert-undo`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(recorderUndo.status, 403);

  const reverted = await managerReplacement(base, manager, {
    snapshotVersion: 2, envelope: envelopeV2('M'), scope: { kind: 'cell', row: 3, field: 'temp' },
  });
  assert.equal(reverted.status, 200);
  const revertedBody = await reverted.json() as Record<string, unknown>;
  assert.equal(revertedBody.ack, 'manager-replacement');
  assert.equal(revertedBody.snapshotVersion, 2);
  assert.equal(revertedBody.syncStatus, 'pending');
  assert.equal(revertedBody.outcome, 'reverted');
  assert.deepEqual(revertedBody.scope, { kind: 'cell', row: 3, field: 'temp' });
  assert.equal(typeof revertedBody.revertId, 'string');
  // Ciphertext and v2 wraps swapped together under the bumped version.
  const live = sessions.get(sessionId)!;
  assert.equal(live.ciphertext, 'M'.repeat(87_403));
  assert.equal(live.snapshot_version, 2);
  assert.equal(live.envelope_version, 2);
  assert.equal((live.key_wraps as Array<{ managerIdentityId: string }>).length, 2);
  assert.equal(live.wrapped_key, null);
  // Prior ciphertext is kept server-side only for undo.
  const storedPrior = reverts.find(row => row.session_id === sessionId)!;
  assert.equal(storedPrior.prior_ciphertext, 'K'.repeat(87_403));
  assert.equal(storedPrior.prior_snapshot_version, 1);

  // Delayed recorder snapshots at or below the pre-revert version are stale.
  for (const [version, character] of [[1, 'K'], [2, 'K']] as const) {
    const stale = await fetch(`${base}/draft`, {
      method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotVersion: version, ...frozenSnapshot(character) }),
    });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json() as { currentVersion: number }).currentVersion, 2);
  }

  // Undo writes the prior payload back as a new snapshot version.
  const undone = await fetch(`${base}/revert-undo`, {
    method: 'POST', headers: { Authorization: `Bearer ${manager}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(undone.status, 200);
  const undoneBody = await undone.json() as Record<string, unknown>;
  assert.equal(undoneBody.ack, 'revert-undo');
  assert.equal(undoneBody.snapshotVersion, 3);
  assert.equal(undoneBody.outcome, 'undone');
  assert.equal(undoneBody.undoneRevertId, revertedBody.revertId);
  assert.equal(sessions.get(sessionId)!.ciphertext, 'K'.repeat(87_403));
  assert.equal(sessions.get(sessionId)!.envelope_version, 1);

  const secondUndo = await fetch(`${base}/revert-undo`, {
    method: 'POST', headers: { Authorization: `Bearer ${manager}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(secondUndo.status, 409);
  assert.equal((await secondUndo.json() as { code: string }).code, 'no-revert-to-undo');

  const audit = await listReverts(base, manager);
  assert.deepEqual(audit.reverts.map(entry => entry.outcome), ['reverted', 'undone']);
  assert.equal(audit.reverts[0].managerEmail, 'manager@example.test');
  assert.equal(audit.reverts[0].priorSnapshotVersion, 1);
  assert.equal(audit.reverts[0].newSnapshotVersion, 2);
  assert.equal(audit.reverts[1].newSnapshotVersion, 3);
  assert.equal(audit.reverts[1].undoneRevertId, audit.reverts[0].id);
  for (const entry of audit.reverts) {
    assert.equal('priorCiphertext' in entry, false);
    assert.equal('ciphertext' in entry, false);
    assert.equal('priorKeyWraps' in entry, false);
  }
  // Revert audit is not a security event.
  assert.equal(securityInsertCount, securityBefore);
});

test('invalid revert scopes are rejected and undo without a revert conflicts (#30)', async () => {
  const { sessionId, base } = await finalizedSessionAt('2026-12-10T14:05:00.000Z', 'S');
  const manager = await login('manager@example.test', 'manager-password');
  for (const scope of [
    { kind: 'bogus' },
    { kind: 'row', row: 51 },
    { kind: 'row' },
    { kind: 'cell', row: 3 },
    { kind: 'cell', row: 0, field: 'temp' },
    { kind: 'cell', row: 3, field: 'middle' },
    'session',
  ]) {
    const invalid = await managerReplacement(base, manager, {
      snapshotVersion: 2, envelope: envelopeV2('T'), scope,
    });
    assert.equal(invalid.status, 400, JSON.stringify(scope));
    assert.equal((await invalid.json() as { code: string }).code, 'invalid-revert-scope');
  }
  assert.equal(sessions.get(sessionId)!.ciphertext, 'S'.repeat(87_403));
  assert.equal(reverts.some(row => row.session_id === sessionId), false);

  const undo = await fetch(`${base}/revert-undo`, {
    method: 'POST', headers: { Authorization: `Bearer ${manager}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(undo.status, 409);
  assert.equal((await undo.json() as { code: string }).code, 'no-revert-to-undo');

  const missing = await fetch(`${baseUrl}/api/readings/sessions/123e4567-e89b-42d3-a456-426614174777/reverts`, {
    headers: { Authorization: `Bearer ${manager}` },
  });
  assert.equal(missing.status, 404);
});

test('repeated reverts undo in LIFO order as new snapshot versions (#30)', async () => {
  const { sessionId, base } = await finalizedSessionAt('2026-12-10T16:40:00.000Z', 'U');
  const manager = await login('manager@example.test', 'manager-password');
  const first = await managerReplacement(base, manager, {
    snapshotVersion: 2, envelope: envelopeV2('V'), scope: { kind: 'row', row: 2 },
  });
  assert.equal(first.status, 200);
  const second = await managerReplacement(base, manager, {
    snapshotVersion: 3, envelope: envelopeV2('W'), scope: { kind: 'session' },
  });
  assert.equal(second.status, 200);
  assert.equal(sessions.get(sessionId)!.ciphertext, 'W'.repeat(87_403));

  const undoSecond = await fetch(`${base}/revert-undo`, {
    method: 'POST', headers: { Authorization: `Bearer ${manager}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(undoSecond.status, 200);
  assert.equal((await undoSecond.json() as { snapshotVersion: number }).snapshotVersion, 4);
  assert.equal(sessions.get(sessionId)!.ciphertext, 'V'.repeat(87_403));

  const undoFirst = await fetch(`${base}/revert-undo`, {
    method: 'POST', headers: { Authorization: `Bearer ${manager}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(undoFirst.status, 200);
  assert.equal((await undoFirst.json() as { snapshotVersion: number }).snapshotVersion, 5);
  assert.equal(sessions.get(sessionId)!.ciphertext, 'U'.repeat(87_403));

  const audit = await listReverts(base, manager);
  assert.deepEqual(audit.reverts.map(entry => entry.outcome), ['reverted', 'reverted', 'undone', 'undone']);
  assert.deepEqual(audit.reverts.map(entry => entry.scope), [
    { kind: 'row', row: 2 }, { kind: 'session' }, { kind: 'session' }, { kind: 'row', row: 2 },
  ]);
});

test('prior ciphertext and revert audit are deleted with the expired session (#30)', async () => {
  const { sessionId, base } = await finalizedSessionAt('2026-12-11T08:15:00.000Z', 'X');
  const manager = await login('manager@example.test', 'manager-password');
  const reverted = await managerReplacement(base, manager, {
    snapshotVersion: 2, envelope: envelopeV2('Y'), scope: { kind: 'session' },
  });
  assert.equal(reverted.status, 200);
  assert.ok(reverts.some(row => row.session_id === sessionId && row.prior_ciphertext === 'X'.repeat(87_403)));

  await setClock('2027-03-15T08:15:00.000Z');
  const listed = await fetch(`${baseUrl}/api/sessions`, { headers: { Authorization: `Bearer ${manager}` } });
  assert.equal(listed.status, 200);
  assert.equal(sessions.has(sessionId), false);
  assert.equal(reverts.some(row => row.session_id === sessionId), false);

  const gone = await fetch(`${base}/reverts`, { headers: { Authorization: `Bearer ${manager}` } });
  assert.equal(gone.status, 404);
});

test('retention is measured from the hour slot, not upload time, and deletes ciphertext and wraps (#35)', async () => {
  // Hour slot 2026-12-12T08:00:00Z. Its uploaded_at is then moved to the
  // boundary instant to look brand new; expiry must still follow the slot,
  // never uploaded_at (#65).
  const { token, sessionId, base } = await finalizedSessionAt('2026-12-12T08:20:00.000Z', 'Z');
  const row = sessions.get(sessionId)!;
  assert.equal(row.hour_slot, '2026-12-12T08:00:00.000Z');
  assert.equal(row.ciphertext, 'Z'.repeat(87_403));
  const manager = await login('manager@example.test', 'manager-password');
  const replaced = await managerReplacement(base, manager, {
    snapshotVersion: 2, envelope: envelopeV2('Y'), scope: { kind: 'session' },
  });
  assert.equal(replaced.status, 200);
  assert.ok(sessions.get(sessionId)!.key_wraps);
  sessions.get(sessionId)!.uploaded_at = new Date('2027-03-12T08:00:00.000Z');

  // Exactly 90 days after the slot start: still retained (strict < cutoff).
  await setClock('2027-03-12T08:00:00.000Z');
  const atBoundary = await fetch(`${baseUrl}/api/sessions`, { headers: { Authorization: `Bearer ${manager}` } });
  assert.equal(atBoundary.status, 200);
  assert.equal(sessions.has(sessionId), true);

  // One millisecond past the boundary: the next authorized request purges
  // the row with its ciphertext, wraps and prior-ciphertext revert undo
  // material, even though uploaded_at claims the session is new. After
  // that no path (state, late upload, manager recovery) can reach it.
  await setClock('2027-03-12T08:00:00.001Z');
  const purged = await fetch(`${baseUrl}/api/sessions/${sessionId}/state?deviceId=${deviceA}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(purged.status, 404);
  assert.equal(sessions.has(sessionId), false);
  assert.equal(reverts.some(entry => entry.session_id === sessionId), false);

  const lateUpload = await fetch(`${base}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshotVersion: 3, ...frozenSnapshot('L') }),
  });
  assert.equal(lateUpload.status, 404);
  const recovery = await fetch(`${base}/reverts`, { headers: { Authorization: `Bearer ${manager}` } });
  assert.equal(recovery.status, 404);
});

async function finalizedSessionFor(email: string, password: string, clockIso: string, character: string, uploadedIso: string): Promise<{ sessionId: string; base: string; token?: string }> {
  if (email === 'recorder@example.test') {
    const { sessionId } = await finalizedSessionAt(clockIso, character);
    sessions.get(sessionId)!.uploaded_at = new Date(uploadedIso);
    return { sessionId, base: `${baseUrl}/api/readings/sessions/${sessionId}` };
  }
  await setClock(clockIso);
  const token = await login(email, password);
  const created = await frozenCreate(token, {});
  assert.equal(created.status, 201);
  const id = (await created.json() as { id: string }).id;
  const base = `${baseUrl}/api/readings/sessions/${id}`;
  assert.equal((await fetch(`${base}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshotVersion: 1, ...frozenSnapshot(character) }),
  })).status, 200);
  assert.equal((await fetch(`${base}/finalize`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' })).status, 200);
  assert.equal((await fetch(`${base}/sync-complete`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' })).status, 200);
  sessions.get(id)!.uploaded_at = new Date(uploadedIso);
  return { sessionId: id, base, token };
}

test('bulk revert applies the #30 replacement per finalized upload since the chosen time and undoes per session (#31)', async () => {
  const before = await finalizedSessionFor('recorder@example.test', 'recorder-password', '2026-12-10T09:05:00.000Z', 'A', '2026-12-10T10:00:00.000Z');
  const afterOne = await finalizedSessionFor('recorder@example.test', 'recorder-password', '2026-12-11T09:05:00.000Z', 'B', '2026-12-11T10:00:00.000Z');
  const afterTwo = await finalizedSessionFor('recorder@example.test', 'recorder-password', '2026-12-11T11:05:00.000Z', 'C', '2026-12-11T12:00:00.000Z');
  const otherAccount = await finalizedSessionFor('recorder2@example.test', 'recorder2-password', '2026-12-11T10:05:00.000Z', 'Z', '2026-12-11T11:00:00.000Z');

  // A draft of the same account, uploaded after `since`, is never a candidate.
  await setClock('2026-12-12T09:05:00.000Z');
  const recorderToken = await login('recorder@example.test', 'recorder-password');
  const draftCreated = await frozenCreate(recorderToken, {});
  assert.equal(draftCreated.status, 201);
  const draftId = (await draftCreated.json() as { id: string }).id;
  const draftBase = `${baseUrl}/api/readings/sessions/${draftId}`;
  assert.equal((await fetch(`${draftBase}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${recorderToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshotVersion: 1, ...frozenSnapshot('G') }),
  })).status, 200);
  sessions.get(draftId)!.uploaded_at = new Date('2026-12-12T10:00:00.000Z');

  const manager = await login('manager@example.test', 'manager-password');
  const since = '2026-12-11T00:00:00.000Z';
  const candidatesUrl = `${baseUrl}/api/readings/sessions/bulk-revert?accountUid=${encodeURIComponent('recorder@example.test')}&since=${encodeURIComponent(since)}`;
  assert.equal((await fetch(candidatesUrl, { headers: { Authorization: `Bearer ${recorderToken}` } })).status, 403);
  const invalidCandidates = await fetch(`${baseUrl}/api/readings/sessions/bulk-revert?accountUid=recorder@example.test`, { headers: { Authorization: `Bearer ${manager}` } });
  assert.equal(invalidCandidates.status, 400);
  assert.equal((await invalidCandidates.json() as { code: string }).code, 'invalid-bulk-revert');
  const candidates = await fetch(candidatesUrl, { headers: { Authorization: `Bearer ${manager}` } });
  assert.equal(candidates.status, 200);
  const candidatesBody = await candidates.json() as { sessions: Array<{ sessionId: string; snapshotVersion: number }> };
  assert.deepEqual(candidatesBody.sessions.map(entry => entry.sessionId), [afterOne.sessionId, afterTwo.sessionId]);
  assert.deepEqual(candidatesBody.sessions.map(entry => entry.snapshotVersion), [1, 1]);

  const replacement = (sessionId: string, character: string) => ({
    sessionId, snapshotVersion: 2, envelope: envelopeV2(character), scope: { kind: 'session' },
  });
  const bulkUrl = `${baseUrl}/api/readings/sessions/bulk-revert`;
  const postBulk = (body: Record<string, unknown>, token: string) => fetch(bulkUrl, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await postBulk({ accountUid: 'recorder@example.test', since, replacements: [replacement(afterOne.sessionId, 'D')] }, recorderToken)).status, 403);
  const invalidBulk = await postBulk({ accountUid: 'recorder@example.test', since: 'not-a-date', replacements: [replacement(afterOne.sessionId, 'D')] }, manager);
  assert.equal(invalidBulk.status, 400);
  assert.equal((await invalidBulk.json() as { code: string }).code, 'invalid-bulk-revert');
  const duplicateBulk = await postBulk({
    accountUid: 'recorder@example.test', since,
    replacements: [replacement(afterOne.sessionId, 'D'), replacement(afterOne.sessionId, 'D')],
  }, manager);
  assert.equal(duplicateBulk.status, 400);
  const oversizedBulk = await postBulk({
    accountUid: 'recorder@example.test', since,
    replacements: Array.from({ length: 101 }, () => ({})),
  }, manager);
  assert.equal(oversizedBulk.status, 400);
  assert.equal((await oversizedBulk.json() as { code: string }).code, 'invalid-bulk-revert');

  const securityBefore = securityInsertCount;
  const bulk = await postBulk({
    accountUid: 'recorder@example.test',
    since,
    replacements: [
      replacement(afterOne.sessionId, 'D'),
      replacement(before.sessionId, 'F'),
      replacement(afterTwo.sessionId, 'E'),
      replacement(draftId, 'H'),
      replacement(otherAccount.sessionId, 'I'),
      replacement('123e4567-e89b-42d3-a456-426614174777', 'J'),
    ],
  }, manager);
  assert.equal(bulk.status, 200);
  const bulkBody = await bulk.json() as {
    ack: string; revertedCount: number; rejectedCount: number;
    results: Array<{ sessionId: string; outcome: string; code?: string; snapshotVersion?: number; revertId?: string }>;
  };
  assert.equal(bulkBody.ack, 'bulk-revert');
  assert.equal(bulkBody.revertedCount, 2);
  assert.equal(bulkBody.rejectedCount, 4);
  const byId = new Map(bulkBody.results.map(result => [result.sessionId, result]));
  assert.equal(byId.get(afterOne.sessionId)!.outcome, 'reverted');
  assert.equal(byId.get(afterOne.sessionId)!.snapshotVersion, 2);
  assert.equal(byId.get(afterTwo.sessionId)!.outcome, 'reverted');
  assert.equal(byId.get(before.sessionId)!.code, 'session-before-since');
  assert.equal(byId.get(draftId)!.code, 'session-not-finalized');
  assert.equal(byId.get(otherAccount.sessionId)!.code, 'account-mismatch');
  assert.equal(byId.get('123e4567-e89b-42d3-a456-426614174777')!.code, 'not-found');
  assert.equal(securityInsertCount, securityBefore);

  // Live blobs swapped per session under bumped versions; others untouched.
  assert.equal(sessions.get(afterOne.sessionId)!.ciphertext, 'D'.repeat(87_403));
  assert.equal(sessions.get(afterOne.sessionId)!.snapshot_version, 2);
  assert.equal(sessions.get(afterOne.sessionId)!.envelope_version, 2);
  assert.equal(sessions.get(afterTwo.sessionId)!.ciphertext, 'E'.repeat(87_403));
  assert.equal(sessions.get(before.sessionId)!.ciphertext, 'A'.repeat(87_403));
  assert.equal(sessions.get(draftId)!.ciphertext, 'G'.repeat(87_403));
  assert.equal(sessions.get(otherAccount.sessionId)!.ciphertext, 'Z'.repeat(87_403));
  // Prior ciphertexts kept only for undo, audited as reverted/rejected session scope.
  assert.equal(reverts.find(row => row.session_id === afterOne.sessionId && row.outcome === 'reverted')!.prior_ciphertext, 'B'.repeat(87_403));
  assert.equal(reverts.find(row => row.session_id === afterTwo.sessionId && row.outcome === 'reverted')!.prior_ciphertext, 'C'.repeat(87_403));
  const auditOne = await listReverts(afterOne.base, manager);
  assert.deepEqual(auditOne.reverts.map(entry => [entry.outcome, entry.scope]), [['reverted', { kind: 'session' }]]);
  const auditBefore = await listReverts(before.base, manager);
  assert.deepEqual(auditBefore.reverts.map(entry => entry.outcome), ['rejected']);

  // Stale recorder uploads cannot resurrect a bulk-reverted session.
  const freshRecorder = await login('recorder@example.test', 'recorder-password');
  const stale = await fetch(`${afterOne.base}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${freshRecorder}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshotVersion: 1, ...frozenSnapshot('B') }),
  });
  assert.equal(stale.status, 409);

  // Undo is per session: undoing one leaves the other bulk revert live.
  const undone = await fetch(`${afterOne.base}/revert-undo`, {
    method: 'POST', headers: { Authorization: `Bearer ${manager}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(undone.status, 200);
  assert.equal((await undone.json() as { snapshotVersion: number }).snapshotVersion, 3);
  assert.equal(sessions.get(afterOne.sessionId)!.ciphertext, 'B'.repeat(87_403));
  assert.equal(sessions.get(afterTwo.sessionId)!.ciphertext, 'E'.repeat(87_403));
  assert.equal(sessions.get(afterTwo.sessionId)!.snapshot_version, 2);
  const secondUndo = await fetch(`${afterOne.base}/revert-undo`, {
    method: 'POST', headers: { Authorization: `Bearer ${manager}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(secondUndo.status, 409);
});

test('disabling an account ends its sessions and rejects pending uploads, but its stored uploads remain manager-revertable (#31)', async () => {
  const otherAccount = await finalizedSessionFor('recorder2@example.test', 'recorder2-password', '2026-12-12T11:05:00.000Z', 'K', '2026-12-12T12:00:00.000Z');
  const manager = await login('manager@example.test', 'manager-password');
  const recorderToken = otherAccount.token;
  assert.ok(recorderToken);
  const me = await fetch(`${baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${recorderToken}` } });
  assert.equal(me.status, 200);

  const disabled = await fetch(`${baseUrl}/api/recorders/recorder2@example.test/disable`, {
    method: 'POST', headers: { Authorization: `Bearer ${manager}` },
  });
  assert.equal(disabled.status, 204);

  // The active recorder device session ended with the account.
  assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${recorderToken}` } })).status, 401);
  const pending = await fetch(`${otherAccount.base}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${recorderToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshotVersion: 2, ...frozenSnapshot('L') }),
  });
  assert.equal(pending.status, 401);
  assert.equal(sessions.get(otherAccount.sessionId)!.ciphertext, 'K'.repeat(87_403));
  const oldPassword = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'recorder2@example.test', password: 'recorder2-password' }),
  });
  assert.equal(oldPassword.status, 401);

  // The manager can still bulk-revert the disabled account's stored uploads.
  const candidates = await fetch(`${baseUrl}/api/readings/sessions/bulk-revert?accountUid=recorder2%40example.test&since=2026-12-12T00%3A00%3A00.000Z`, {
    headers: { Authorization: `Bearer ${manager}` },
  });
  assert.equal(candidates.status, 200);
  const candidateIds = (await candidates.json() as { sessions: Array<{ sessionId: string }> }).sessions.map(entry => entry.sessionId);
  assert.ok(candidateIds.includes(otherAccount.sessionId));
});

test('delayed sync weeks after the deadline lands until the 90-day purge from the hour slot (#23)', async () => {
  await setClock('2026-12-12T08:20:00.000Z');
  const token = await login('recorder@example.test', 'recorder-password');
  const created = await frozenCreate(token, {});
  assert.equal(created.status, 201);
  const sessionId = (await created.json() as { id: string }).id;
  const base = `${baseUrl}/api/readings/sessions/${sessionId}`;
  // Hour slot 2026-12-12T08:00:00Z, recording deadline 10:00:00Z.
  const put = (version: number, character: string) => fetch(`${base}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshotVersion: version, ...frozenSnapshot(character) }),
  });
  assert.equal((await put(1, 'a')).status, 200);

  // Exactly at the deadline the window has closed (lazy-finalized on
  // access), but the in-window snapshot still syncs as delayed sync.
  await setClock('2026-12-12T10:00:00.000Z');
  const atDeadline = await put(2, 'b');
  assert.equal(atDeadline.status, 200);
  const atDeadlineBody = await atDeadline.json() as Record<string, unknown>;
  assert.equal(atDeadlineBody.recordingStatus, 'finalized');
  assert.equal(atDeadlineBody.finalizationReason, 'deadline');
  assert.equal(atDeadlineBody.syncStatus, 'pending');

  // Weeks later, still inside retention: accepted. There is no fixed
  // 48-hour upload limit (#23, spec Section 5.4).
  await setClock('2027-01-09T08:20:00.000Z');
  const weeksLater = await put(3, 'c');
  assert.equal(weeksLater.status, 200);
  assert.equal((await weeksLater.json() as Record<string, unknown>).syncStatus, 'pending');

  // Exactly 90 days after the hour-slot start: still retained (strict <).
  await setClock('2027-03-12T08:00:00.000Z');
  assert.equal((await put(4, 'd')).status, 200);

  // One millisecond past the boundary the next request purges the row and
  // every recorder write is refused; the session is gone, not just locked.
  await setClock('2027-03-12T08:00:00.001Z');
  assert.equal((await put(5, 'e')).status, 404);
  assert.equal(sessions.has(sessionId), false);
  assert.equal((await fetch(`${base}/finalize`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}',
  })).status, 404);
  assert.equal((await fetch(`${base}/sync-complete`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}',
  })).status, 404);
});

test('recorder permission cannot read session data; state exposes metadata only (#23)', async () => {
  await setClock('2026-12-13T09:10:00.000Z');
  const token = await login('recorder@example.test', 'recorder-password');
  const created = await frozenCreate(token, {});
  assert.equal(created.status, 201);
  const sessionId = (await created.json() as { id: string }).id;
  const put = await fetch(`${baseUrl}/api/readings/sessions/${sessionId}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshotVersion: 1, ...frozenSnapshot('V') }),
  });
  assert.equal(put.status, 200);

  // The manager list and void surfaces stay manager-only for recorders.
  assert.equal((await fetch(`${baseUrl}/api/sessions`, {
    headers: { Authorization: `Bearer ${token}` },
  })).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/readings/sessions/${sessionId}/cells/voids`, {
    headers: { Authorization: `Bearer ${token}` },
  })).status, 403);

  // State is a sync-status probe only: no ciphertext, iv or key material.
  const stateResponse = await fetch(`${baseUrl}/api/readings/sessions/${sessionId}/state`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(stateResponse.status, 200);
  const state = await stateResponse.json() as Record<string, unknown>;
  assert.equal(state.recordingStatus, 'draft');
  assert.equal(state.syncStatus, 'pending');
  for (const field of ['ciphertext', 'iv', 'wrappedKey', 'envelope', 'wraps', 'keyWraps']) {
    assert.equal(field in state, false, field);
    assert.equal(field in (state.session as Record<string, unknown>), false, `session.${field}`);
  }
});

test('accounts disabled during the retention window are rejected on every recorder endpoint (#23)', async () => {
  await setClock('2026-12-14T09:10:00.000Z');
  const token = await login('recorder3@example.test', 'recorder3-password');
  const created = await frozenCreate(token, {});
  assert.equal(created.status, 201);
  const sessionId = (await created.json() as { id: string }).id;
  const base = `${baseUrl}/api/readings/sessions/${sessionId}`;
  const put = (version: number, character: string) => fetch(`${base}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshotVersion: version, ...frozenSnapshot(character) }),
  });
  assert.equal((await put(1, 'a')).status, 200);
  assert.equal((await fetch(`${base}/finalize`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}',
  })).status, 200);

  const manager = await login('manager@example.test', 'manager-password');
  const disabled = await fetch(`${baseUrl}/api/recorders/${encodeURIComponent('recorder3@example.test')}/disable`, {
    method: 'POST', headers: { Authorization: `Bearer ${manager}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(disabled.status, 204);

  // Disabling ends the account's sessions (#31), so the old token no longer
  // authorizes anything, including the delayed sync the retention window
  // would otherwise allow.
  assert.equal((await put(2, 'b')).status, 401);
  assert.equal((await fetch(`${base}/finalize`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}',
  })).status, 401);
  assert.equal((await fetch(`${base}/sync-complete`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}',
  })).status, 401);
  assert.equal((await fetch(`${base}/state`, {
    headers: { Authorization: `Bearer ${token}` },
  })).status, 401);
  assert.equal((await frozenCreate(token, {})).status, 401);
  // The stored snapshot itself is retained for managers; the account is barred.
  assert.equal(sessions.get(sessionId)!.ciphertext, 'a'.repeat(87_403));
});

test('confirmed snapshot is immutable after sync-complete except manager revert (#23)', async () => {
  const { token, sessionId, base } = await finalizedSessionAt('2026-12-15T10:20:00.000Z', 'K');
  const put = (version: number, character: string) => fetch(`${base}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshotVersion: version, ...frozenSnapshot(character) }),
  });

  const late = await put(2, 'L');
  assert.equal(late.status, 409);
  assert.equal((await late.json() as { code: string }).code, 'session-complete');
  // Identical replay of the confirmed snapshot stays idempotent.
  assert.equal((await put(1, 'K')).status, 200);

  const manager = await login('manager@example.test', 'manager-password');
  const reverted = await managerReplacement(base, manager, {
    snapshotVersion: 2, envelope: envelopeV2('M'), scope: { kind: 'session' },
  });
  assert.equal(reverted.status, 200);
  // Recorder snapshots at the reverted version stay stale; a higher
  // version resumes sync on the reopened (pending) session.
  assert.equal((await put(2, 'L')).status, 409);
  assert.equal((await put(3, 'N')).status, 200);
  assert.equal(sessions.get(sessionId)!.ciphertext, 'N'.repeat(87_403));
});

test('delayed sync requires a fresh daily SMS sign-in; expired or non-phone sign-ins are rejected (#23)', async () => {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const stamps: Record<string, number> = {
    'fb23-fresh': nowSeconds,
    'fb23-expired': nowSeconds - 24 * 60 * 60,
    'fb23-nophone': nowSeconds,
  };
  const factors: Record<string, string> = {
    'fb23-fresh': 'phone', 'fb23-expired': 'phone', 'fb23-nophone': 'password',
  };
  const adminAuth = {
    async createUser() { throw new Error('Not used'); },
    async deleteUser() { throw new Error('Not used'); },
    async updateUser() {},
    async verifyIdToken(token: string) {
      if (stamps[token] === undefined) throw new Error('Unknown token');
      return { uid: 'fb23-recorder', email: 'fb23-recorder@example.test', auth_time: stamps[token], firebase: { sign_in_second_factor: factors[token] } };
    },
  } as unknown as FirebaseAdminAuth;
  roles.set('fb23-recorder', 'recorder');
  recorderStamps.delete('fb23-recorder');
  activeUsers.delete('fb23-recorder');
  const fbApp = createApp(createFirebaseAuthService({ adminAuth }), database as unknown as Pool);
  const fbServer = fbApp.listen(0);
  await new Promise<void>(resolve => fbServer.once('listening', resolve));
  const fbAddress = fbServer.address();
  assert.ok(fbAddress && typeof fbAddress === 'object');
  const fbBase = `http://127.0.0.1:${fbAddress.port}`;
  const fbFetch = (path: string, token: string, init: RequestInit = {}) => fetch(`${fbBase}${path}`, {
    ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
  const sessionId = '123e4567-e89b-42d3-a456-426614174023';
  try {
    // Align the shared app clock to real time so retention sees today's
    // slot as retained; daily-SMS validity itself uses real auth times.
    await setClock(new Date().toISOString());
    const slot = new Date();
    slot.setUTCMinutes(0, 0, 0);
    sessions.set(sessionId, {
      id: sessionId, account_uid: 'fb23-recorder', device_id: null,
      hour_slot: slot.toISOString(), recording_status: 'finalized', sync_status: 'pending',
      snapshot_version: 1, finalized_at: new Date(), finalization_reason: 'deadline',
      sync_completed_at: null, wrapped_key: null, iv: 'I'.repeat(16),
      ciphertext: 'A'.repeat(87_403), envelope_version: 1, key_wraps: null,
      uploaded_at: new Date(), updated_at: new Date(),
    });
    const base = `/api/readings/sessions/${sessionId}`;
    const putDraft = (token: string, version: number, character: string) => fbFetch(`${base}/draft`, token, {
      method: 'PUT', body: JSON.stringify({ snapshotVersion: version, ...frozenSnapshot(character) }),
    });

    // Yesterday's SMS sign-in (also beyond 16 hours): rejected everywhere.
    // There is no upload-only permission to fall back on (#23).
    assert.equal((await putDraft('fb23-expired', 2, 'B')).status, 401);
    assert.equal((await fbFetch(`${base}/finalize`, 'fb23-expired', { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await fbFetch(`${base}/sync-complete`, 'fb23-expired', { method: 'POST', body: '{}' })).status, 401);
    // Today's sign-in without the phone factor is not a daily SMS session.
    assert.equal((await putDraft('fb23-nophone', 2, 'B')).status, 401);
    assert.equal(sessions.get(sessionId)!.snapshot_version, 1);

    // Fresh daily SMS sign-in: delayed sync, finalize ack and
    // sync-complete all land, completing the lifecycle.
    const delayed = await putDraft('fb23-fresh', 2, 'B');
    assert.equal(delayed.status, 200);
    const delayedBody = await delayed.json() as Record<string, unknown>;
    assert.equal(delayedBody.recordingStatus, 'finalized');
    assert.equal(delayedBody.syncStatus, 'pending');
    assert.equal((await fbFetch(`${base}/finalize`, 'fb23-fresh', { method: 'POST', body: '{}' })).status, 200);
    assert.equal((await fbFetch(`${base}/sync-complete`, 'fb23-fresh', { method: 'POST', body: '{}' })).status, 200);
  } finally {
    sessions.delete(sessionId);
    await new Promise<void>((resolve, reject) => fbServer.close(error => error ? reject(error) : resolve()));
  }
});

// Manager backfill of wholly missed hours (#145). The fake clock is set
// per test; envelope() supplies a structurally valid encrypted snapshot.
function backfill(token: string, hourSlot: string, character = 'Z') {
  return fetch(`${baseUrl}/api/sessions/backfill`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hourSlot, snapshotVersion: 1, envelope: envelope(character) }),
  });
}

test('manager backfill stores a finalized session under the manager account and audits it', async () => {
  await setClock('2026-12-07T15:00:00.000Z');
  const token = await login('manager@example.test', 'manager-password');
  const auditBefore = securityInsertCount;
  const created = await backfill(token, '2026-12-07T09:00:00.000Z');
  assert.equal(created.status, 201);
  const body = await created.json() as {
    ack: string; backfilled: boolean; sessionId: string; hourSlot: string;
    recordingStatus: string; syncStatus: string; snapshotVersion: number;
    session: { accountId?: string };
  };
  assert.equal(body.ack, 'backfill');
  assert.equal(body.backfilled, true);
  assert.equal(body.hourSlot, '2026-12-07T09:00:00.000Z');
  assert.equal(body.recordingStatus, 'finalized');
  assert.equal(body.syncStatus, 'complete');
  assert.equal(body.snapshotVersion, 1);
  const row = sessions.get(body.sessionId)!;
  assert.equal(row.account_uid, 'manager@example.test');
  assert.equal(row.hour_slot, '2026-12-07T09:00:00.000Z');
  assert.equal(row.ciphertext, 'Z'.repeat(87_403));
  assert.ok(securityInsertCount > auditBefore);
  // Stored as a normal session: it lists with the manager sessions.
  const list = await fetch(`${baseUrl}/api/sessions`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(list.status, 200);
  const listed = (await list.json() as { sessions: Array<{ id: string; hourSlot: string }> }).sessions;
  assert.ok(listed.some(session => session.id === body.sessionId && session.hourSlot === '2026-12-07T09:00:00.000Z'));
});

test('backfill refuses recorders, occupied hours, duplicates, and bad slots', async () => {
  await setClock('2026-12-07T15:00:00.000Z');
  const manager = await login('manager@example.test', 'manager-password');
  const recorder = await login('recorder@example.test', 'recorder-password');

  // Recorders cannot backfill.
  assert.equal((await backfill(recorder, '2026-12-07T08:00:00.000Z')).status, 403);

  // An hour with an existing session (here one created at 09:00 above is a
  // separate test; use a fresh recorder session for 08:00) is not eligible.
  await setClock('2026-12-07T08:30:00.000Z');
  const created = await createSession(recorder, deviceA);
  assert.equal(created.status, 201);
  await setClock('2026-12-07T15:00:00.000Z');
  const occupied = await backfill(manager, '2026-12-07T08:00:00.000Z');
  assert.equal(occupied.status, 409);
  assert.equal((await occupied.json() as { code: string }).code, 'hour-slot-occupied');

  // Duplicate backfill of the same hour by the same manager is refused.
  assert.equal((await backfill(manager, '2026-12-07T07:00:00.000Z')).status, 201);
  const duplicate = await backfill(manager, '2026-12-07T07:00:00.000Z', 'Y');
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json() as { code: string }).code, 'hour-slot-occupied');

  // Non-whole, current, future, and out-of-retention slots are refused.
  const partial = await backfill(manager, '2026-12-07T06:30:00.000Z');
  assert.equal(partial.status, 400);
  assert.equal((await partial.json() as { code: string }).code, 'invalid-hour-slot');
  const current = await backfill(manager, '2026-12-07T15:00:00.000Z');
  assert.equal(current.status, 400);
  assert.equal((await current.json() as { code: string }).code, 'hour-slot-in-future');
  const future = await backfill(manager, '2026-12-07T16:00:00.000Z');
  assert.equal(future.status, 400);
  assert.equal((await future.json() as { code: string }).code, 'hour-slot-in-future');
  const old = await backfill(manager, '2026-09-07T06:00:00.000Z');
  assert.equal(old.status, 400);
  assert.equal((await old.json() as { code: string }).code, 'hour-slot-out-of-retention');

  // A malformed snapshot is refused without touching the hour.
  const malformed = await fetch(`${baseUrl}/api/sessions/backfill`, {
    method: 'POST', headers: { Authorization: `Bearer ${manager}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hourSlot: '2026-12-07T05:00:00.000Z', snapshotVersion: 1, envelope: { version: 2 } }),
  });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json() as { code: string }).code, 'invalid-backfill-snapshot');
  assert.equal([...sessions.values()].some(row => row.hour_slot === '2026-12-07T05:00:00.000Z'), false);
  assert.equal((await backfill(manager, '2026-12-07T05:00:00.000Z')).status, 201);
});

test('concurrent backfills of one hour by two managers produce exactly one session', async () => {
  await setClock('2026-12-07T15:00:00.000Z');
  const first = await login('manager@example.test', 'manager-password');
  const second = await login('manager2@example.test', 'manager2-password');
  const [a, b] = await Promise.all([
    backfill(first, '2026-12-07T04:00:00.000Z', 'A'),
    backfill(second, '2026-12-07T04:00:00.000Z', 'B'),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [201, 409]);
  const loser = a.status === 409 ? a : b;
  assert.equal((await loser.json() as { code: string }).code, 'hour-slot-occupied');
  assert.equal([...sessions.values()].filter(row => row.hour_slot === '2026-12-07T04:00:00.000Z').length, 1);
});
