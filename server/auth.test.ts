import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { createApp } from './app.js';
import { createFakeAuthService } from './auth.js';

const roles = new Map<string, { email: string; role: string; active: boolean; isOwner?: boolean }>();
const recorderStamps = new Map<string, number>();
let lastSnapshotVersion = 0;
const database = {
  async query(sql: string, values: unknown[] = []) {
    if (sql.includes('CREATE TABLE') || sql.includes('ALTER TABLE') || sql.includes('DROP TABLE') || sql.includes('CREATE INDEX') || sql.includes('CREATE UNIQUE INDEX') || sql.includes('DELETE FROM sessions') || sql.includes('UPDATE sessions SET sync_completed_at = finalized_at')) return { rows: [], rowCount: 0 };
    if (sql.includes('security_events') || sql.includes('device_registrations')) return { rows: [], rowCount: 1 };
    if (sql.includes('INSERT INTO app_users')) {
      roles.set(String(values[0]), { email: String(values[1]), role: String(values[2] ?? (sql.includes("'recorder'") ? 'recorder' : 'manager')), active: true, isOwner: roles.get(String(values[0]))?.isOwner ?? false });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('SELECT role') && sql.includes('FROM app_users')) {
      const user = roles.get(String(values[0]));
      return { rows: user?.active ? [{ role: user.role, is_owner: user.isOwner ?? false, active_recorder_auth_time: recorderStamps.get(String(values[0])) ?? null }] : [], rowCount: user?.active ? 1 : 0 };
    }
    // Issue #144 account endpoints.
    if (sql.includes('FROM app_users ORDER BY email')) {
      const rows = [...roles.entries()]
        .map(([firebase_uid, user]) => ({ firebase_uid, email: user.email, role: user.role, is_owner: user.isOwner ?? false, active: user.active, created_at: new Date() }))
        .sort((a, b) => a.email.localeCompare(b.email));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('SELECT firebase_uid, email, role, is_owner, active, created_at FROM app_users')) {
      const user = roles.get(String(values[0]));
      return user
        ? { rows: [{ firebase_uid: values[0], email: user.email, role: user.role, is_owner: user.isOwner ?? false, active: user.active, created_at: new Date() }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (sql.includes('/* account-disable */')) {
      const user = roles.get(String(values[0]));
      recorderStamps.delete(String(values[0]));
      if (user?.active) { user.active = false; return { rows: [{ firebase_uid: values[0] }], rowCount: 1 }; }
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('/* account-enable */')) {
      const user = roles.get(String(values[0]));
      if (user && !user.active) { user.active = true; return { rows: [{ firebase_uid: values[0] }], rowCount: 1 }; }
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('DELETE FROM app_users')) {
      const existed = roles.delete(String(values[0]));
      return { rows: existed ? [{ firebase_uid: values[0] }] : [], rowCount: existed ? 1 : 0 };
    }
    if (sql.includes('manager_identities') || sql.includes('manager_key_resets')) {
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('/* disable-recorder */')) {
      const user = roles.get(String(values[0]));
      recorderStamps.delete(String(values[0]));
      if (user?.active && user.role === 'recorder') { user.active = false; return { rows: [{ firebase_uid: values[0] }], rowCount: 1 }; }
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('active_recorder_auth_time') && sql.includes('UPDATE app_users')) {
      recorderStamps.set(String(values[0]), Number(values[1]));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('UPDATE app_users')) {
      const user = roles.get(String(values[0]));
      if (user?.active && user.role === 'recorder') { user.active = false; return { rows: [{ firebase_uid: values[0] }], rowCount: 1 }; }
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM sessions WHERE id')) return { rows: [{ id: values[0], account_uid: 'recorder@example.test', device_id: '123e4567-e89b-42d3-a456-426614174000', hour_slot: '2999-01-01T00:00:00.000Z', recording_status: 'draft', sync_status: 'pending', snapshot_version: lastSnapshotVersion, finalized_at: null, finalization_reason: null, sync_completed_at: null, wrapped_key: null, iv: null, ciphertext: null, uploaded_at: new Date(), updated_at: new Date() }], rowCount: 1 };
    if (sql.includes('SELECT id,account_uid')) return { rows: [], rowCount: 0 };
    if (sql.includes('INSERT INTO sessions')) return { rows: [{ id: values[0], account_uid: values[1], device_id: values[2], hour_slot: values[3], recording_status: 'draft', sync_status: 'pending', snapshot_version: 0, finalized_at: null, finalization_reason: null, sync_completed_at: null, wrapped_key: null, iv: null, ciphertext: null, uploaded_at: new Date(), updated_at: new Date() }], rowCount: 1 };
    if (sql.includes('/* draft */')) {
      lastSnapshotVersion = Number(values[5]);
      return { rows: [{ id: values[0], recording_status: 'draft', sync_status: 'pending', snapshot_version: lastSnapshotVersion, finalized_at: null, finalization_reason: null, sync_completed_at: null, hour_slot: '2999-01-01T00:00:00.000Z', device_id: values[6], uploaded_at: new Date(), updated_at: new Date() }], rowCount: 1 };
    }
    if (sql.includes('/* finalize-only */')) return { rows: [{ id: values[0], recording_status: 'finalized', sync_status: 'pending', snapshot_version: lastSnapshotVersion, finalized_at: new Date(), finalization_reason: 'finish', sync_completed_at: null, hour_slot: '2999-01-01T00:00:00.000Z', device_id: '123e4567-e89b-42d3-a456-426614174000', uploaded_at: new Date(), updated_at: new Date() }], rowCount: 1 };
    if (sql.includes('/* sync-complete */')) return { rows: [{ id: values[0], recording_status: 'finalized', sync_status: 'complete', snapshot_version: lastSnapshotVersion, finalized_at: new Date(), finalization_reason: 'finish', sync_completed_at: new Date(), hour_slot: '2999-01-01T00:00:00.000Z', device_id: '123e4567-e89b-42d3-a456-426614174000', uploaded_at: new Date(), updated_at: new Date() }], rowCount: 1 };
    if (sql.includes('/* manager-replacement */')) {
      lastSnapshotVersion = Number(values[4]);
      return { rows: [{ id: values[0], recording_status: 'finalized', sync_status: 'pending', snapshot_version: lastSnapshotVersion, finalized_at: new Date(), finalization_reason: 'finish', sync_completed_at: null, hour_slot: '2999-01-01T00:00:00.000Z', device_id: '123e4567-e89b-42d3-a456-426614174000', uploaded_at: new Date(), updated_at: new Date() }], rowCount: 1 };
    }
    if (sql.includes('UPDATE sessions')) return { rows: [], rowCount: 0 };
    throw new Error(`Unexpected test query: ${sql}`);
  },
};
const auth = createFakeAuthService({ accounts: [
  { email: 'manager@example.test', password: 'manager-password', role: 'manager' },
  { email: 'manager2@example.test', password: 'manager-password', role: 'manager' },
  { email: 'owner@example.test', password: 'owner-password', role: 'manager' },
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
});
after(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); });
async function login(email: string, password: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  assert.equal(response.status, 200);
  return (await response.json() as { token: string }).token;
}
const get = (path: string, token?: string) => fetch(`${baseUrl}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });

test('invalid fake-provider credentials are rejected', async () => {
  const response = await fetch(`${baseUrl}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'manager@example.test', password: 'wrong' }) });
  assert.equal(response.status, 401);
});
test('role returned by /me is resolved from PostgreSQL, not the browser', async () => {
  const token = await login('recorder@example.test', 'recorder-password');
  const response = await get('/api/auth/me', token);
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { user: { role: string } }).user.role, 'recorder');
});
test('anonymous and recorder requests cannot retrieve encrypted sessions', async () => {
  assert.equal((await get('/api/sessions')).status, 401);
  const token = await login('recorder@example.test', 'recorder-password');
  assert.equal((await get('/api/sessions', token)).status, 403);
});
test('multiple active managers have identical access to encrypted sessions', async () => {
  for (const email of ['manager@example.test', 'manager2@example.test']) {
    const token = await login(email, 'manager-password');
    const response = await get('/api/sessions', token);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { sessions: [] });
  }
});
test("active recorders can create encrypted drafts but managers cannot upload a recorder's draft (#184)", async () => {
  const envelope = { version: 1, wrappedKey: 'A'.repeat(342), iv: 'A'.repeat(16), ciphertext: 'A'.repeat(87_403) };
  const deviceId = '123e4567-e89b-42d3-a456-426614174000';
  const recorder = await login('recorder@example.test', 'recorder-password');
  const response = await fetch(`${baseUrl}/api/sessions/123e4567-e89b-42d3-a456-426614174001/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${recorder}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId, snapshotVersion: 1, envelope }),
  });
  assert.equal(response.status, 200);
  const draftBody = await response.json() as Record<string, unknown>;
  assert.equal(draftBody.ack, 'draft');
  assert.equal(draftBody.snapshotVersion, 1);
  assert.equal(draftBody.recordingStatus, 'draft');
  assert.equal(draftBody.syncStatus, 'pending');
  assert.equal(draftBody.draftAck, true);
  assert.equal(draftBody.finalizationAck, false);
  assert.equal(draftBody.syncCompleteAck, false);
  const finalized = await fetch(`${baseUrl}/api/sessions/123e4567-e89b-42d3-a456-426614174001/finalize`, {
    method: 'POST', headers: { Authorization: `Bearer ${recorder}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId, snapshotVersion: 2, envelope }),
  });
  assert.equal(finalized.status, 200);
  const finalizedBody = await finalized.json() as Record<string, unknown>;
  assert.equal(finalizedBody.ack, 'finalize');
  assert.equal(finalizedBody.snapshotVersion, 2);
  assert.equal(finalizedBody.recordingStatus, 'finalized');
  assert.equal(finalizedBody.syncStatus, 'pending');
  assert.equal(finalizedBody.finalizationReason, 'finish');
  assert.equal(finalizedBody.draftAck, true);
  assert.equal(finalizedBody.finalizationAck, true);
  assert.equal(finalizedBody.syncCompleteAck, false);
  const manager = await login('manager@example.test', 'manager-password');
  const forbidden = await fetch(`${baseUrl}/api/sessions/123e4567-e89b-42d3-a456-426614174001/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${manager}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceId, snapshotVersion: 1, envelope }),
  });
  // #184: managers may drive their own live sessions, but a recorder's
  // session is bound to the recorder account, so a manager upload to it is
  // refused as not found (ownership binding, not the role guard).
  assert.equal(forbidden.status, 404);
});
test('unknown and disabled accounts cannot upload encrypted sessions', async () => {
  const envelope = { version: 1, wrappedKey: 'A'.repeat(342), iv: 'A'.repeat(16), ciphertext: 'A'.repeat(87_403) };
  const body = { deviceId: '123e4567-e89b-42d3-a456-426614174000', snapshotVersion: 1, envelope };
  const token = await login('recorder@example.test', 'recorder-password');
  roles.delete('recorder@example.test');
  const path = '/api/sessions/123e4567-e89b-42d3-a456-426614174001/draft';
  const request = (bearer: string) => fetch(baseUrl + path, {
    method: 'PUT', headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await request(token)).status, 403);
  // A fresh sign-in revokes the prior recorder token (#76 single sign-in).
  const freshToken = await login('recorder@example.test', 'recorder-password');
  assert.equal((await request(token)).status, 401);
  roles.get('recorder@example.test')!.active = false;
  assert.equal((await request(freshToken)).status, 403);
  assert.equal((await get('/api/auth/me', freshToken)).status, 403);
});
test('a manager can create a recorder and cannot create or promote a manager', async () => {
  const manager = await login('manager@example.test', 'manager-password');
  const response = await fetch(`${baseUrl}/api/recorders`, { method: 'POST', headers: { Authorization: `Bearer ${manager}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'new-recorder@example.test', password: 'new-password', phoneNumber: '+14155550123' }) });
  assert.equal(response.status, 201);
  assert.equal(roles.get('new-recorder@example.test')?.role, 'recorder');
  // A plain manager cannot appoint managers — only the designated owner
  // can (#134 follow-up); the endpoint exists but rejects non-owners.
  assert.equal((await fetch(`${baseUrl}/api/managers`, { method: 'POST', headers: { Authorization: `Bearer ${manager}` } })).status, 403);
});
test('a manager can create a recorder without a phone number; a malformed phone is still rejected', async () => {
  // The recorder supplies and proves their own phone at SMS enrollment
  // on their own device; a manager-entered phone was never stored.
  const manager = await login('manager@example.test', 'manager-password');
  const noPhone = await fetch(`${baseUrl}/api/recorders`, { method: 'POST', headers: { Authorization: `Bearer ${manager}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'no-phone-recorder@example.test', password: 'new-password' }) });
  assert.equal(noPhone.status, 201);
  assert.equal(roles.get('no-phone-recorder@example.test')?.role, 'recorder');
  const badPhone = await fetch(`${baseUrl}/api/recorders`, { method: 'POST', headers: { Authorization: `Bearer ${manager}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'bad-phone-recorder@example.test', password: 'new-password', phoneNumber: '5550123' }) });
  assert.equal(badPhone.status, 400);
});
test('recorders cannot create or disable recorder accounts', async () => {
  const recorder = await login('recorder@example.test', 'recorder-password');
  const response = await fetch(`${baseUrl}/api/recorders`, { method: 'POST', headers: { Authorization: `Bearer ${recorder}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'other@example.test', password: 'password', phoneNumber: '+14155550124' }) });
  assert.equal(response.status, 403);
  assert.equal((await fetch(`${baseUrl}/api/recorders/other/disable`, { method: 'POST', headers: { Authorization: `Bearer ${recorder}` } })).status, 403);
});
test('manager can disable a recorder but cannot disable a manager; disable is reversible (#144)', async () => {
  const manager = await login('manager@example.test', 'manager-password');
  const recorder = await login('recorder@example.test', 'recorder-password');
  assert.equal((await get('/api/auth/me', recorder)).status, 200);
  assert.equal((await fetch(`${baseUrl}/api/accounts/recorder@example.test/disable`, { method: 'POST', headers: { Authorization: `Bearer ${manager}` } })).status, 204);
  // Disabling ends every session, including the active recorder device
  // session: the old token verifies as signed out (401), not just blocked.
  assert.equal((await get('/api/auth/me', recorder)).status, 401);
  // Pending uploads from the disabled account are rejected with that token.
  const envelope = { version: 1, wrappedKey: 'A'.repeat(342), iv: 'A'.repeat(16), ciphertext: 'A'.repeat(87_403) };
  const pendingUpload = await fetch(`${baseUrl}/api/sessions/123e4567-e89b-42d3-a456-426614174001/draft`, {
    method: 'PUT', headers: { Authorization: `Bearer ${recorder}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: '123e4567-e89b-42d3-a456-426614174000', snapshotVersion: 3, envelope }),
  });
  assert.equal(pendingUpload.status, 401);
  // While disabled the preserved password cannot sign in...
  const whileDisabled = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'recorder@example.test', password: 'recorder-password' }),
  });
  assert.equal(whileDisabled.status, 401);
  // ...and re-enabling fully restores it (credentials were preserved).
  assert.equal((await fetch(`${baseUrl}/api/accounts/recorder@example.test/enable`, { method: 'POST', headers: { Authorization: `Bearer ${manager}` } })).status, 204);
  const restored = await login('recorder@example.test', 'recorder-password');
  assert.equal((await get('/api/auth/me', restored)).status, 200);
  // Disabling again works; a second disable finds no active account.
  assert.equal((await fetch(`${baseUrl}/api/accounts/recorder@example.test/disable`, { method: 'POST', headers: { Authorization: `Bearer ${manager}` } })).status, 204);
  assert.equal((await fetch(`${baseUrl}/api/accounts/recorder@example.test/disable`, { method: 'POST', headers: { Authorization: `Bearer ${manager}` } })).status, 404);
  // The legacy recorder-disable path shares the matrix: managers are refused.
  assert.equal((await fetch(`${baseUrl}/api/recorders/manager@example.test/disable`, { method: 'POST', headers: { Authorization: `Bearer ${manager}` } })).status, 403);
  assert.equal((await get('/api/auth/me', manager)).status, 200);
  // Leave the fixture recorder enabled for later tests that sign in as it.
  assert.equal((await fetch(`${baseUrl}/api/accounts/recorder@example.test/enable`, { method: 'POST', headers: { Authorization: `Bearer ${manager}` } })).status, 204);
});
test('fake sign-in retains the 16-hour and UTC-day session limits', async () => {
  let now = 0;
  const local = createFakeAuthService({ accounts: [{ email: 'r@example.test', password: 'password', role: 'recorder' }], now: () => now });
  const { token } = await local.signIn!('r@example.test', 'password');
  assert.ok(await local.verify(token));
  now += 16 * 60 * 60 * 1000 + 1;
  assert.equal(await local.verify(token), null);
  now = Date.parse('2026-12-05T23:55:00Z');
  const daily = createFakeAuthService({ accounts: [{ email: 'r@example.test', password: 'password', role: 'recorder' }], now: () => now });
  const session = await daily.signIn!('r@example.test', 'password');
  assert.equal(session.user.sessionExpiresAt, Date.parse('2026-12-06T00:00:00Z'));
});

test('no enrollment-role endpoint: roles are never revealed pre-SMS (#134)', async () => {
  const managerToken = await login('manager@example.test', 'manager-password');
  assert.equal((await get('/api/auth/enrollment-role', managerToken)).status, 404);
  assert.equal((await get('/api/auth/enrollment-role')).status, 404);
});

test('fake provider can add a second manager account from env (#136 mock)', async () => {
  const { createAuthService } = await import('./auth.js');
  const service = createAuthService({
    NODE_ENV: 'development',
    FAKE_SECOND_MANAGER_EMAIL: 'manager2@example.test',
    FAKE_SECOND_MANAGER_PASSWORD: 'manager2-test-password',
  } as NodeJS.ProcessEnv);
  const signedIn = await service.signIn!('manager2@example.test', 'manager2-test-password');
  assert.equal(signedIn.user.role, 'manager');
  assert.equal((await service.verify(signedIn.token))?.role, 'manager');
});

test('only the designated owner can create managers from the UI (#134 follow-up)', async () => {
  const postManager = (token: string | undefined, body: Record<string, unknown>) => fetch(`${baseUrl}/api/managers`, {
    method: 'POST',
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const validBody = { email: 'new-manager@example.test', password: 'new-manager-password', phoneNumber: '+14155550177' };

  // Unauthenticated: rejected before the owner check.
  assert.equal((await postManager(undefined, validBody)).status, 401);

  // A non-owner manager cannot appoint managers — only the owner can.
  const managerToken = await login('manager@example.test', 'manager-password');
  // A recorder (freshly created, independent of the fixture recorder in
  // the disable tests above) is rejected by the manager gate too.
  const gateRecorder = await fetch(`${baseUrl}/api/recorders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${managerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'gate-recorder@example.test', password: 'gate-recorder-password', phoneNumber: '+14155550178' }),
  });
  assert.equal(gateRecorder.status, 201);
  const recorderToken = await login('gate-recorder@example.test', 'gate-recorder-password');
  assert.equal((await postManager(recorderToken, validBody)).status, 403);
  const denied = await postManager(managerToken, validBody);
  assert.equal(denied.status, 403);
  assert.match((await denied.json() as { error: string }).error, /owner/);

  // The designated owner creates the manager account.
  const ownerToken = await login('owner@example.test', 'owner-password');
  roles.get('owner@example.test')!.isOwner = true;
  assert.equal((await postManager(ownerToken, { ...validBody, phoneNumber: '4155550177' })).status, 400);
  const created = await postManager(ownerToken, validBody);
  assert.equal(created.status, 201);
  const createdBody = await created.json() as { user: { uid: string; email: string; role: string } };
  assert.equal(createdBody.user.uid, 'new-manager@example.test');
  assert.equal(createdBody.user.role, 'manager');

  // Duplicate email/phone conflicts; the new manager can sign in as a
  // plain (non-owner) manager.
  assert.equal((await postManager(ownerToken, validBody)).status, 409);

  // Phone is optional (#137): the manager supplies it at enrollment.
  const phoneless = await postManager(ownerToken, { email: 'phoneless-manager@example.test', password: 'phoneless-password' });
  assert.equal(phoneless.status, 201);
  const newManagerToken = await login('new-manager@example.test', 'new-manager-password');
  const me = await (await get('/api/auth/me', newManagerToken)).json() as { user: { role: string; isOwner: boolean } };
  assert.equal(me.user.role, 'manager');
  assert.equal(me.user.isOwner, false);
});
