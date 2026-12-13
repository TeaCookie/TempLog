import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { createApp } from './app.js';
import { createFakeAuthService } from './auth.js';

process.env.NODE_ENV = 'test';

type FakeRow = {
  id: string; account_uid: string; device_id: string | null; hour_slot: string;
  recording_status: string; sync_status: string; snapshot_version: number;
  finalized_at: Date | null; finalization_reason: string | null; sync_completed_at: Date | null;
  wrapped_key: string | null; iv: string | null; ciphertext: string | null;
  envelope_version: number; key_wraps: unknown;
  uploaded_at: Date; updated_at: Date;
};
type FakeVoidRow = {
  session_id: string; row_number: number; field: string; voided: boolean;
  updated_by: string | null; updated_by_email: string | null; updated_at: Date;
};
type FakeAuditRow = {
  id: string; session_id: string; row_number: number; field: string;
  manager_uid: string; manager_email: string | null;
  previous_voided: boolean; new_voided: boolean; changed_at: Date;
  seq: number;
};

const sessions = new Map<string, FakeRow>();
const voids = new Map<string, FakeVoidRow>();
const audit: FakeAuditRow[] = [];
let auditSeq = 0;
const roles = new Map<string, string>();
const recorderStamps = new Map<string, number>();
function deadlineMs(row: FakeRow): number {
  return new Date(row.hour_slot).getTime() + 2 * 60 * 60 * 1000;
}
function voidKey(sessionId: string, row: number, field: string): string {
  return `${sessionId}:${row}:${field}`;
}

async function fakeQuery(sql: string, values: unknown[] = []) {
  const trimmed = sql.trim();
  if (trimmed === 'BEGIN' || trimmed === 'COMMIT' || trimmed === 'ROLLBACK') {
    return { rows: [], rowCount: 0 };
  }
  if (sql.includes('/* void-lock-session */')) {
    const row = sessions.get(String(values[0]));
    return { rows: row ? [{ recording_status: row.recording_status }] : [], rowCount: row ? 1 : 0 };
  }
  if (sql.includes('/* void-current-full */')) {
    const row = voids.get(voidKey(String(values[0]), Number(values[1]), String(values[2])));
    return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
  }
  if (sql.includes('/* void-list-all */')) {
    const rows = [...voids.values()].filter(row => row.voided);
    return { rows, rowCount: rows.length };
  }
  if (sql.includes('/* void-list */')) {
    const rows = [...voids.values()]
      .filter(row => row.session_id === values[0] && row.voided)
      .sort((a, b) => a.row_number - b.row_number || a.field.localeCompare(b.field));
    return { rows, rowCount: rows.length };
  }
  if (sql.includes('/* void-history */')) {
    const rows = audit
      .filter(row => row.session_id === values[0] && row.row_number === Number(values[1]) && row.field === values[2])
      .sort((a, b) => a.changed_at.getTime() - b.changed_at.getTime() || a.seq - b.seq)
      .map(({ seq: _seq, ...row }) => row);
    return { rows, rowCount: rows.length };
  }
  if (sql.includes('/* void-audit-insert */')) {
    const [id, sessionId, rowNumber, field, managerUid, managerEmail, previousVoided, newVoided, changedAt] =
      values as [string, string, number, string, string, string | null, boolean, boolean, string];
    audit.push({
      id, session_id: sessionId, row_number: rowNumber, field,
      manager_uid: managerUid, manager_email: managerEmail,
      previous_voided: previousVoided, new_voided: newVoided,
      changed_at: new Date(changedAt), seq: auditSeq++,
    });
    return { rows: [], rowCount: 1 };
  }
  if (sql.includes('/* void-current */')) {
    const row = voids.get(voidKey(String(values[0]), Number(values[1]), String(values[2])));
    return { rows: row ? [{ voided: row.voided }] : [], rowCount: row ? 1 : 0 };
  }
  if (sql.includes('/* void-upsert */')) {
    const [sessionId, rowNumber, field, voided, updatedBy, updatedByEmail, updatedAt] =
      values as [string, number, string, boolean, string, string | null, string];
    const row: FakeVoidRow = {
      session_id: sessionId, row_number: rowNumber, field, voided,
      updated_by: updatedBy, updated_by_email: updatedByEmail, updated_at: new Date(updatedAt),
    };
    voids.set(voidKey(sessionId, rowNumber, field), row);
    return { rows: [row], rowCount: 1 };
  }
  if (sql.includes('CREATE TABLE') || sql.includes('ALTER TABLE') || sql.includes('DO $$') ||
    sql.includes('CREATE UNIQUE INDEX') || sql.includes('CREATE INDEX') ||
    sql.includes('DELETE FROM sessions') || sql.includes('UPDATE sessions SET sync_completed_at = finalized_at')) {
    return { rows: [], rowCount: 0 };
  }
  if (sql.includes('INSERT INTO app_users')) {
    roles.set(String(values[0]), String(values[2]));
    return { rows: [], rowCount: 1 };
  }
  if (sql.includes('active_recorder_auth_time') && sql.includes('UPDATE app_users')) {
    recorderStamps.set(String(values[0]), Number(values[1]));
    return { rows: [], rowCount: 1 };
  }
  if (sql.includes('SELECT role') && sql.includes('FROM app_users')) {
    const role = roles.get(String(values[0]));
    return { rows: role ? [{ role, is_owner: false, active_recorder_auth_time: recorderStamps.get(String(values[0])) ?? null }] : [], rowCount: role ? 1 : 0 };
  }
  if (sql.includes('SELECT is_owner FROM app_users')) {
    return { rows: [{ is_owner: false }], rowCount: 1 };
  }
  if (sql.includes('FROM manager_identities')) {
    return { rows: [], rowCount: 0 };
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
  if (sql.includes('/* lazy-finalize */')) {
    const row = sessions.get(String(values[0]));
    if (!row || row.recording_status !== 'draft' || deadlineMs(row) > Date.parse(String(values[1]))) {
      return { rows: [], rowCount: 0 };
    }
    row.recording_status = 'finalized'; row.finalization_reason = 'deadline';
    row.finalized_at = new Date(String(values[1])); row.updated_at = new Date(String(values[1]));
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
  if (sql.includes('SELECT id,account_uid')) {
    const rows = [...sessions.values()].filter(row => row.ciphertext !== null);
    return { rows, rowCount: rows.length };
  }
  throw new Error(`Unexpected test query: ${sql}`);
}

const database = {
  query: fakeQuery,
  async connect() {
    return { query: fakeQuery, release() { /* no-op */ } };
  },
};

const auth = createFakeAuthService({ accounts: [
  { email: 'manager@example.test', password: 'manager-password', role: 'manager' },
  { email: 'manager2@example.test', password: 'manager2-password', role: 'manager' },
  { email: 'recorder@example.test', password: 'recorder-password', role: 'recorder' },
  { email: 'recorder2@example.test', password: 'recorder2-password', role: 'recorder' },
] });
const app = createApp(auth, database as unknown as Pool);
let server: Server;
let baseUrl: string;
async function setClock(currentTime: string) {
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
const deviceA = '123e4567-e89b-42d3-a456-426614174000';

function setVoid(token: string, sessionId: string, row: number, field: string, voided: unknown) {
  return fetch(`${baseUrl}/api/sessions/${sessionId}/cells/${row}/${field}/void`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ voided }),
  });
}
async function getJson(path: string, token: string) {
  const response = await fetch(`${baseUrl}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

let sessionId = '';
let draftSessionId = '';

test('draft cells cannot be voided; finalized cells can be voided and restored by any manager', async () => {
  const recorder = await login('recorder@example.test', 'recorder-password');
  const manager = await login('manager@example.test', 'manager-password');
  const manager2 = await login('manager2@example.test', 'manager2-password');

  const created = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST', headers: { Authorization: `Bearer ${recorder}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceA }),
  });
  assert.equal(created.status, 201);
  sessionId = String((await created.json() as { session: { id: string } }).session.id);

  const draft = await fetch(`${baseUrl}/api/sessions/${sessionId}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${recorder}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceA, snapshotVersion: 1, envelope: envelope('A') }),
  });
  assert.equal(draft.status, 200);

  const draftVoid = await setVoid(manager, sessionId, 3, 'temp', true);
  assert.equal(draftVoid.status, 409);
  assert.equal((await draftVoid.json() as { code: string }).code, 'session-not-finalized');

  // Reads stay available while draft; only writes are forbidden.
  const draftList = await getJson(`/api/sessions/${sessionId}/cells/voids`, manager);
  assert.equal(draftList.status, 200);
  assert.deepEqual(draftList.body.voids, []);
  assert.equal(draftList.body.recordingStatus, 'draft');

  const finalized = await fetch(`${baseUrl}/api/sessions/${sessionId}/finalize`, {
    method: 'POST', headers: { Authorization: `Bearer ${recorder}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceA }),
  });
  assert.equal(finalized.status, 200);

  const voided = await setVoid(manager, sessionId, 3, 'temp', true);
  assert.equal(voided.status, 200);
  const voidedBody = await voided.json() as Record<string, unknown>;
  assert.equal(voidedBody.voided, true);
  assert.equal(voidedBody.previousVoided, false);
  assert.equal(voidedBody.changed, true);
  assert.equal(voidedBody.changedByEmail, 'manager@example.test');

  const current = await getJson(`/api/sessions/${sessionId}/cells/3/temp/void`, manager2);
  assert.equal(current.status, 200);
  assert.equal(current.body.voided, true);

  const list = await getJson(`/api/sessions/${sessionId}/cells/voids`, manager);
  assert.equal(list.status, 200);
  const listVoids = list.body.voids as Array<Record<string, unknown>>;
  assert.deepEqual(listVoids.map(item => [item.row, item.field, item.voided]), [[3, 'temp', true]]);

  // Any authorized manager (here the second one) may restore.
  const restored = await setVoid(manager2, sessionId, 3, 'temp', false);
  assert.equal(restored.status, 200);
  const restoredBody = await restored.json() as Record<string, unknown>;
  assert.equal(restoredBody.voided, false);
  assert.equal(restoredBody.previousVoided, true);
  assert.equal(restoredBody.changed, true);

  const afterRestore = await getJson(`/api/sessions/${sessionId}/cells/voids`, manager);
  assert.deepEqual(afterRestore.body.voids, []);

  // Repeating the current state is accepted but is not a change.
  const noop = await setVoid(manager, sessionId, 3, 'temp', false);
  assert.equal(noop.status, 200);
  assert.equal((await noop.json() as { changed: boolean }).changed, false);

  // The no-op writes nothing: attribution stays with the last manager who
  // actually changed the cell (manager2 restored it above).
  const afterNoop = await getJson(`/api/sessions/${sessionId}/cells/3/temp/void`, manager);
  assert.equal(afterNoop.status, 200);
  assert.equal(afterNoop.body.voided, false);
  assert.equal(afterNoop.body.updatedByEmail, 'manager2@example.test');
});

test('non-managers and unauthenticated callers are rejected server-side', async () => {
  const recorder = await login('recorder@example.test', 'recorder-password');
  const manager = await login('manager@example.test', 'manager-password');

  assert.equal((await setVoid(recorder, sessionId, 3, 'temp', true)).status, 403);

  const unauthenticated = await fetch(`${baseUrl}/api/sessions/${sessionId}/cells/3/temp/void`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ voided: true }),
  });
  assert.equal(unauthenticated.status, 401);

  assert.equal((await getJson(`/api/sessions/${sessionId}/cells/voids`, recorder)).status, 403);
  assert.equal((await getJson(`/api/sessions/${sessionId}/cells/3/temp/void`, recorder)).status, 403);
  assert.equal((await getJson(`/api/sessions/${sessionId}/cells/3/temp/void/history`, recorder)).status, 403);
  assert.equal((await getJson(`/api/sessions/${sessionId}/cells/voids`, manager)).status, 200);
});

test('invalid cells and unknown sessions are rejected without writes', async () => {
  const manager = await login('manager@example.test', 'manager-password');
  assert.equal((await setVoid(manager, sessionId, 51, 'temp', true)).status, 400);
  assert.equal((await setVoid(manager, sessionId, 0, 'temp', true)).status, 400);
  assert.equal((await setVoid(manager, sessionId, 3, 'cooler', true)).status, 400);
  assert.equal((await setVoid(manager, sessionId, 3, 'temp', 'yes')).status, 400);
  const unknown = '123e4567-e89b-42d3-a456-426614174777';
  assert.equal((await setVoid(manager, unknown, 3, 'temp', true)).status, 404);
  assert.equal((await getJson(`/api/sessions/${unknown}/cells/voids`, manager)).status, 404);
  assert.equal((await getJson(`/api/sessions/${unknown}/cells/3/temp/void`, manager)).status, 404);
  assert.equal((await getJson(`/api/sessions/${unknown}/cells/3/temp/void/history`, manager)).status, 404);
  assert.equal((await getJson(`/api/sessions/${sessionId}/cells/51/temp/void`, manager)).status, 400);
  assert.equal((await getJson(`/api/sessions/${sessionId}/cells/3/cooler/void/history`, manager)).status, 400);
});

test('a delayed reading after voiding inherits the annotation in list and manager payload', async () => {
  const recorder = await login('recorder@example.test', 'recorder-password');
  const manager2 = await login('manager2@example.test', 'manager2-password');
  await setClock('2026-12-07T12:40:00.000Z');

  assert.equal((await setVoid(manager2, sessionId, 4, 'product', true)).status, 200);

  // Delayed post-final sync (sync still pending) lands a newer snapshot.
  const delayed = await fetch(`${baseUrl}/api/sessions/${sessionId}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${recorder}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceA, snapshotVersion: 2, envelope: envelope('Z') }),
  });
  assert.equal(delayed.status, 200);

  const list = await getJson(`/api/sessions/${sessionId}/cells/voids`, manager2);
  const listVoids = list.body.voids as Array<Record<string, unknown>>;
  assert.deepEqual(listVoids.map(item => [item.row, item.field]), [[4, 'product']]);

  const current = await getJson(`/api/sessions/${sessionId}/cells/4/product/void`, manager2);
  assert.equal(current.body.voided, true);
  assert.equal(current.body.updatedByEmail, 'manager2@example.test');

  const managerList = await getJson('/api/sessions', manager2);
  const listed = (managerList.body.sessions as Array<Record<string, unknown>>)
    .find(item => item.id === sessionId);
  assert.ok(listed);
  const listedVoids = listed.voids as Array<Record<string, unknown>>;
  assert.deepEqual(listedVoids.map(item => [item.row, item.field, item.voided]), [[4, 'product', true]]);
});

test('every accepted change is audited per cell and concurrent edits are last-write-wins', async () => {
  const manager = await login('manager@example.test', 'manager-password');
  const manager2 = await login('manager2@example.test', 'manager2-password');

  await setClock('2026-12-07T12:41:00.000Z');
  assert.equal((await setVoid(manager, sessionId, 5, 'temp', true)).status, 200);
  await setClock('2026-12-07T12:42:00.000Z');
  assert.equal((await setVoid(manager2, sessionId, 5, 'temp', false)).status, 200);
  await setClock('2026-12-07T12:43:00.000Z');
  assert.equal((await setVoid(manager, sessionId, 5, 'temp', true)).status, 200);

  const history = await getJson(`/api/sessions/${sessionId}/cells/5/temp/void/history`, manager2);
  assert.equal(history.status, 200);
  const entries = history.body.history as Array<Record<string, unknown>>;
  assert.deepEqual(entries.map(entry => [entry.managerEmail, entry.previousVoided, entry.newVoided, entry.changedAt]), [
    ['manager@example.test', false, true, '2026-12-07T12:41:00.000Z'],
    ['manager2@example.test', true, false, '2026-12-07T12:42:00.000Z'],
    ['manager@example.test', false, true, '2026-12-07T12:43:00.000Z'],
  ]);
  for (const entry of entries) assert.equal(typeof entry.managerUid, 'string');

  // The earlier no-op restore must not appear in row 3 history: only the
  // void and the restore are state changes.
  const row3 = await getJson(`/api/sessions/${sessionId}/cells/3/temp/void/history`, manager);
  assert.equal((row3.body.history as unknown[]).length, 2);

  // Concurrent opposing writes: the final state equals the last accepted
  // audit entry and the previous/new chain stays consistent.
  await setClock('2026-12-07T12:44:00.000Z');
  const [first, second] = await Promise.all([
    setVoid(manager, sessionId, 6, 'temp', true),
    setVoid(manager2, sessionId, 6, 'temp', false),
  ]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const concurrent = await getJson(`/api/sessions/${sessionId}/cells/6/temp/void/history`, manager);
  const concurrentEntries = concurrent.body.history as Array<{ previousVoided: boolean; newVoided: boolean }>;
  assert.ok(concurrentEntries.length >= 1 && concurrentEntries.length <= 2);
  let expectedPrevious = false;
  for (const entry of concurrentEntries) {
    assert.equal(entry.previousVoided, expectedPrevious);
    expectedPrevious = entry.newVoided;
  }
  const final = await getJson(`/api/sessions/${sessionId}/cells/6/temp/void`, manager);
  assert.equal(final.body.voided, expectedPrevious);
});

test('a draft past its deadline lazy-finalizes and then accepts voids', async () => {
  const recorder2 = await login('recorder2@example.test', 'recorder2-password');
  const manager = await login('manager@example.test', 'manager-password');
  const created = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST', headers: { Authorization: `Bearer ${recorder2}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceA, previousHour: true }),
  });
  assert.equal(created.status, 201);
  draftSessionId = String((await created.json() as { session: { id: string } }).session.id);

  await setClock('2026-12-07T12:45:00.000Z');
  assert.equal((await setVoid(manager, draftSessionId, 1, 'temp', true)).status, 409);

  // Previous-hour slot 11:00 has deadline 13:00; move past it. The void
  // request itself lazy-finalizes, so no sweep or recorder call intervenes.
  await setClock('2026-12-07T13:00:01.000Z');
  const afterDeadline = await setVoid(manager, draftSessionId, 1, 'temp', true);
  assert.equal(afterDeadline.status, 200);
  assert.equal((await afterDeadline.json() as { voided: boolean }).voided, true);
});
