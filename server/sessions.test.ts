import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { createApp } from './app.js';
import { createFakeAuthService } from './auth.js';

process.env.NODE_ENV = 'test';

type FakeRow = {
  id: string; account_uid: string; device_id: string; hour_slot: string;
  recording_status: string; sync_status: string; snapshot_version: number;
  finalized_at: Date | null; wrapped_key: string | null; iv: string | null; ciphertext: string | null;
  envelope_version: number; key_wraps: unknown;
  uploaded_at: Date; updated_at: Date;
};

const sessions = new Map<string, FakeRow>();
const roles = new Map<string, string>();
const database = {
  async query(sql: string, values: unknown[] = []) {
    if (sql.includes('CREATE TABLE') || sql.includes('ALTER TABLE') || sql.includes('DO $$') ||
      sql.includes('CREATE UNIQUE INDEX') || sql.includes('CREATE INDEX') || sql.includes('DELETE FROM sessions')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('INSERT INTO app_users')) {
      roles.set(String(values[0]), String(values[2]));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('SELECT role') && sql.includes('FROM app_users')) {
      const role = roles.get(String(values[0]));
      return { rows: role ? [{ role, is_owner: false }] : [], rowCount: role ? 1 : 0 };
    }
    if (sql.includes('INSERT INTO sessions')) {
      const [id, accountUid, deviceId, hourSlot] = values as [string, string, string, string];
      if ([...sessions.values()].some(row => row.account_uid === accountUid && row.hour_slot === hourSlot)) {
        return { rows: [], rowCount: 0 };
      }
      const row: FakeRow = {
        id, account_uid: accountUid, device_id: deviceId, hour_slot: hourSlot,
        recording_status: 'draft', sync_status: 'pending', snapshot_version: 0,
        finalized_at: null, wrapped_key: null, iv: null, ciphertext: null,
        envelope_version: 1, key_wraps: null,
        uploaded_at: new Date(), updated_at: new Date(),
      };
      sessions.set(id, row);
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
    if (sql.includes('UPDATE sessions')) {
      const [id, accountUid, wrappedKey, iv, ciphertext, version, deviceId, envelopeVersion, keyWraps] =
        values as [string, string, string | null, string, string, number, string, number, string | null];
      const row = sessions.get(id);
      if (!row || row.account_uid !== accountUid || row.device_id !== deviceId) return { rows: [], rowCount: 0 };
      row.wrapped_key = wrappedKey; row.iv = iv; row.ciphertext = ciphertext; row.snapshot_version = version;
      row.envelope_version = envelopeVersion ?? 1;
      row.key_wraps = keyWraps ? JSON.parse(keyWraps) as unknown : null;
      if (sql.includes("recording_status = 'finalized'")) {
        row.recording_status = 'finalized'; row.sync_status = 'complete'; row.finalized_at ??= new Date();
      } else {
        row.sync_status = 'pending';
      }
      row.updated_at = new Date();
      return { rows: [row], rowCount: 1 };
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
  { email: 'recorder@example.test', password: 'recorder-password', role: 'recorder' },
] });
const app = createApp(auth, database as unknown as Pool);
let server: Server;
let baseUrl: string;
before(async () => {
  server = app.listen(0);
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server did not bind to a TCP port');
  baseUrl = `http://127.0.0.1:${address.port}`;
  const clockResponse = await fetch(`${baseUrl}/api/test/clock`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ currentTime: '2026-12-07T12:34:56.000Z' }),
  });
  assert.equal(clockResponse.status, 200);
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
const deviceA = '123e4567-e89b-42d3-a456-426614174000';
const deviceB = '123e4567-e89b-42d3-a456-426614174999';
async function createSession(token: string, deviceId: string, previousHour = false) {
  return fetch(`${baseUrl}/api/sessions`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId, previousHour }),
  });
}

let currentSessionId = '';
let previousSessionId = '';

test('server creation assigns the UTC slot and deadline and resumes drafts', async () => {
  const token = await login('recorder@example.test', 'recorder-password');
  const created = await createSession(token, deviceA);
  assert.equal(created.status, 201);
  const createdBody = await created.json() as { resumed: boolean; session: Record<string, unknown> };
  assert.equal(createdBody.resumed, false);
  assert.equal(createdBody.session.hourSlot, '2026-12-07T12:00:00.000Z');
  assert.equal(createdBody.session.deadline, '2026-12-07T14:00:00.000Z');
  assert.equal(createdBody.session.recordingStatus, 'draft');
  assert.equal(createdBody.session.syncStatus, 'pending');
  assert.equal(createdBody.session.snapshotVersion, 0);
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

  const manager = await login('manager@example.test', 'manager-password');
  assert.equal((await createSession(manager, deviceA)).status, 403);
});

test('snapshot versions guard drafts and finalize completes both acknowledgements', async () => {
  const token = await login('recorder@example.test', 'recorder-password');
  const putDraft = (version: number, character: string) => fetch(`${baseUrl}/api/sessions/${currentSessionId}/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceA, snapshotVersion: version, envelope: envelope(character) }),
  });
  const first = await putDraft(1, 'A');
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), {
    snapshotVersion: 1, recordingStatus: 'draft', syncStatus: 'pending',
    draftAck: true, finalizationAck: false, syncCompleteAck: false,
  });
  assert.equal((await putDraft(1, 'A')).status, 200);
  const conflict = await putDraft(1, 'B');
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json() as { code: string }).code, 'snapshot-version-conflict');
  assert.equal((await putDraft(2, 'B')).status, 200);
  const stale = await putDraft(1, 'A');
  assert.equal(stale.status, 409);
  assert.equal((await stale.json() as { code: string; currentVersion: number }).currentVersion, 2);

  const finalize = () => fetch(`${baseUrl}/api/sessions/${currentSessionId}/finalize`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceA, snapshotVersion: 3, envelope: envelope('C') }),
  });
  const finalized = await finalize();
  assert.equal(finalized.status, 200);
  assert.deepEqual(await finalized.json(), {
    snapshotVersion: 3, recordingStatus: 'finalized', syncStatus: 'complete',
    draftAck: true, finalizationAck: true, syncCompleteAck: true,
  });
  assert.equal((await finalize()).status, 200);
  const immutable = await putDraft(4, 'D');
  assert.equal(immutable.status, 409);
  assert.equal((await immutable.json() as { code: string }).code, 'session-complete');

  const recreate = await createSession(token, deviceA);
  assert.equal(recreate.status, 409);
  assert.equal((await recreate.json() as { code: string }).code, 'slot-finalized');
});

test('finalized sessions with sync pending still accept delayed snapshots', async () => {
  const token = await login('recorder@example.test', 'recorder-password');
  const row = sessions.get(previousSessionId)!;
  row.recording_status = 'finalized';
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
  assert.deepEqual(await delayed.json(), {
    snapshotVersion: 1, recordingStatus: 'finalized', syncStatus: 'pending',
    draftAck: true, finalizationAck: true, syncCompleteAck: false,
  });

  const completed = await fetch(`${baseUrl}/api/sessions/${previousSessionId}/finalize`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceA, snapshotVersion: 1, envelope: envelope('E') }),
  });
  assert.equal(completed.status, 200);
  assert.equal((await completed.json() as { syncCompleteAck: boolean }).syncCompleteAck, true);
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
