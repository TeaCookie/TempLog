import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { createApp } from './app.js';
import { createFakeAuthService } from './auth.js';
import { buildNewUploadPayload, buildReminderPayload, isSignedOut, reminderKindDue } from './push/router.js';

process.env.NODE_ENV = 'test';
process.env.CRON_SECRET = 'test-cron-secret';

type FakeUser = { role: string; email: string; active: boolean; stamp: number | null };
type FakeSubscription = {
  endpoint: string; subscription: unknown; proof_public_key: string;
  owner_uid: string | null; background_opt_in: boolean;
};
type FakeSession = {
  id: string; account_uid: string; device_id: string | null; hour_slot: string;
  recording_status: string; sync_status: string; snapshot_version: number;
  finalized_at: Date | null; finalization_reason: string | null; sync_completed_at: Date | null;
  wrapped_key: string | null; iv: string | null; ciphertext: string | null;
  envelope_version: number; key_wraps: unknown; uploaded_at: Date; updated_at: Date;
};

const users = new Map<string, FakeUser>();
const subscriptions = new Map<string, FakeSubscription>();
const sessions = new Map<string, FakeSession>();
const assignments = new Map<string, string>();
const reminderSends = new Set<string>();
const reminderInsertSql: string[] = [];
const reminderSchemaSql: string[] = [];
let fakeNowMs = Date.parse('2026-12-07T12:34:56.000Z');

const database = {
  async query(sql: string, values: unknown[] = []) {
    if (sql.trim() === 'BEGIN' || sql.trim() === 'COMMIT' || sql.trim() === 'ROLLBACK') {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('CREATE TABLE IF NOT EXISTS reminder_sends') || sql.includes('reminder_sends_pkey')) {
      reminderSchemaSql.push(sql);
    }
    if (sql.includes('INSERT INTO reminder_sends')) reminderInsertSql.push(sql);
    if (sql.includes("DELETE FROM sessions WHERE hour_slot < NOW()")) {
      const cutoff = fakeNowMs - 90 * 24 * 60 * 60 * 1000;
      let removed = 0;
      for (const [id, row] of [...sessions.entries()]) {
        if (Date.parse(row.hour_slot) < cutoff) { sessions.delete(id); removed++; }
      }
      return { rows: [], rowCount: removed };
    }
    // --- push subscriptions ---
    if (sql.includes('INSERT INTO push_subscriptions')) {
      const [endpoint, subscriptionJson, proofPublicKey, ownerUid] = values as [string, string, string, string | null];
      const existing = subscriptions.get(endpoint);
      subscriptions.set(endpoint, {
        endpoint,
        subscription: JSON.parse(subscriptionJson) as unknown,
        proof_public_key: proofPublicKey,
        owner_uid: ownerUid,
        background_opt_in: existing?.background_opt_in ?? false,
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('UPDATE push_subscriptions SET background_opt_in')) {
      const [endpoint, ownerUid, optIn] = values as [string, string, boolean];
      const row = subscriptions.get(endpoint);
      if (!row || row.owner_uid !== ownerUid) return { rows: [], rowCount: 0 };
      row.background_opt_in = optIn;
      return { rows: [{ endpoint }], rowCount: 1 };
    }
    if (sql.includes('DELETE FROM push_subscriptions WHERE endpoint = $1')) {
      const removed = subscriptions.delete(String(values[0]));
      return { rows: [], rowCount: removed ? 1 : 0 };
    }
    if (sql.includes('FROM push_subscriptions ps') && sql.includes("u.role = 'manager'")) {
      const rows = [...subscriptions.values()]
        .filter(row => {
          const owner = row.owner_uid ? users.get(row.owner_uid) : undefined;
          return owner?.role === 'manager' && owner.active;
        })
        .map(row => ({ endpoint: row.endpoint, subscription: row.subscription }));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('FROM push_subscriptions ps') && sql.includes("u.role = 'recorder'")) {
      const rows = [...subscriptions.values()]
        .filter(row => {
          if (row.owner_uid !== values[0] || row.owner_uid === null) return false;
          const owner = users.get(row.owner_uid);
          return owner?.role === 'recorder' && owner.active;
        })
        .map(row => ({ endpoint: row.endpoint, subscription: row.subscription }));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('SELECT endpoint, background_opt_in FROM push_subscriptions WHERE owner_uid')) {
      const rows = [...subscriptions.values()]
        .filter(row => row.owner_uid === values[0])
        .map(row => ({ endpoint: row.endpoint, background_opt_in: row.background_opt_in }));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('SELECT owner_uid, background_opt_in FROM push_subscriptions WHERE endpoint')) {
      const row = subscriptions.get(String(values[0]));
      return { rows: row ? [{ owner_uid: row.owner_uid, background_opt_in: row.background_opt_in }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('SELECT proof_public_key FROM push_subscriptions')) {
      const row = subscriptions.get(String(values[0]));
      return { rows: row ? [{ proof_public_key: row.proof_public_key }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('SELECT endpoint, subscription FROM push_subscriptions')) {
      const rows = [...subscriptions.values()].map(row => ({ endpoint: row.endpoint, subscription: row.subscription }));
      return { rows, rowCount: rows.length };
    }
    // --- assignments and reminder sends ---
    if (sql.includes('INSERT INTO daily_assignments')) {
      assignments.set(String(values[0]), String(values[1]));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('DELETE FROM daily_assignments WHERE date_utc')) {
      const removed = assignments.delete(String(values[0]));
      return { rows: [], rowCount: removed ? 1 : 0 };
    }
    if (sql.includes('SELECT recorder_uid FROM daily_assignments')) {
      const recorderUid = assignments.get(String(values[0]));
      return { rows: recorderUid ? [{ recorder_uid: recorderUid }] : [], rowCount: recorderUid ? 1 : 0 };
    }
    if (sql.includes('SELECT kind FROM reminder_sends')) {
      const rows = [...reminderSends]
        .map(key => key.split('|'))
        .filter(([date, slot, recorder]) => date === values[0] && slot === values[1] && recorder === values[2])
        .map(([, , , kind]) => ({ kind }));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('INSERT INTO reminder_sends')) {
      const [date, recorderUid, slot, kind] = values as [string, string, string, string];
      const key = `${date}|${slot}|${recorderUid}|${kind}`;
      if (reminderSends.has(key)) return { rows: [], rowCount: 0 };
      reminderSends.add(key);
      return { rows: [{ kind }], rowCount: 1 };
    }
    // --- app users ---
    if (sql.includes('active_recorder_auth_time') && sql.includes('UPDATE app_users')) {
      const user = users.get(String(values[0]));
      if (user) user.stamp = Number(values[1]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO app_users')) {
      const [uid, email, role] = values as [string, string, string];
      const existing = users.get(uid);
      users.set(uid, { role, email, active: true, stamp: existing?.stamp ?? null });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('SELECT role, active FROM app_users')) {
      const user = users.get(String(values[0]));
      return { rows: user ? [{ role: user.role, active: user.active }] : [], rowCount: user ? 1 : 0 };
    }
    if (sql.includes('SELECT active_recorder_auth_time FROM app_users')) {
      const user = users.get(String(values[0]));
      return { rows: user ? [{ active_recorder_auth_time: user.stamp }] : [], rowCount: user ? 1 : 0 };
    }
    if (sql.includes('SELECT firebase_uid, email FROM app_users')) {
      const rows = [...users.entries()]
        .filter(([, user]) => user.role === 'recorder' && user.active)
        .map(([uid, user]) => ({ firebase_uid: uid, email: user.email }));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('SELECT firebase_uid FROM app_users')) {
      const user = users.get(String(values[0]));
      const ok = user?.role === 'recorder' && user.active;
      return { rows: ok ? [{ firebase_uid: String(values[0]) }] : [], rowCount: ok ? 1 : 0 };
    }
    if (sql.includes('SELECT role') && sql.includes('FROM app_users')) {
      const user = users.get(String(values[0]));
      return {
        rows: user?.active ? [{ role: user.role, is_owner: false, active_recorder_auth_time: user.stamp }] : [],
        rowCount: user?.active ? 1 : 0,
      };
    }
    // --- sessions ---
    if (sql.includes('/* lazy-finalize */')) return { rows: [], rowCount: 0 };
    if (sql.includes('/* sweep */')) return { rows: [], rowCount: 0 };
    if (sql.includes('INSERT INTO sessions')) {
      const [id, accountUid, deviceId, hourSlot] = values as [string, string, string | null, string];
      if ([...sessions.values()].some(row => row.account_uid === accountUid && row.hour_slot === hourSlot)) {
        return { rows: [], rowCount: 0 };
      }
      const row: FakeSession = {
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
    if (sql.includes('/* draft */')) {
      const [id, , wrappedKey, iv, ciphertext, version] = values as [string, string, string | null, string, string, number];
      const row = sessions.get(id);
      if (!row || version <= row.snapshot_version) return { rows: [], rowCount: 0 };
      row.wrapped_key = wrappedKey; row.iv = iv; row.ciphertext = ciphertext; row.snapshot_version = version;
      row.updated_at = new Date();
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('FROM sessions WHERE hour_slot = $1 AND ciphertext IS NOT NULL')) {
      const row = [...sessions.values()].find(item => item.hour_slot === values[0] && item.ciphertext !== null);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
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
    if (sql.includes('CREATE TABLE') || sql.includes('CREATE UNIQUE INDEX') || sql.includes('CREATE INDEX') ||
      sql.includes('ALTER TABLE') || sql.includes('DO $$') || sql.includes('security_events') ||
      sql.includes('UPDATE sessions SET sync_completed_at = finalized_at') ||
      sql.includes('DELETE FROM sessions s') || sql.includes('WITH') ||
      sql.includes('SELECT pg_') || sql.includes('information_schema')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('UPDATE sessions')) return { rows: [], rowCount: 0 };
    if (sql.includes('FROM sessions')) return { rows: [], rowCount: 0 };
    throw new Error(`Unexpected test query: ${sql}`);
  },
};

const sentPushes: Array<{ endpoint: string; payload: Record<string, unknown> }> = [];
const auth = createFakeAuthService({ accounts: [
  { email: 'manager@example.test', password: 'manager-password', role: 'manager' },
  { email: 'recorder@example.test', password: 'recorder-password', role: 'recorder' },
  { email: 'recorder2@example.test', password: 'recorder2-password', role: 'recorder' },
] });
const app = createApp(auth, database as unknown as Pool, {
  pushSend: async (subscription, payload) => {
    sentPushes.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload) as Record<string, unknown> });
  },
});
let server: Server;
let baseUrl: string;

async function setClock(iso: string) {
  fakeNowMs = Date.parse(iso);
  const response = await fetch(`${baseUrl}/api/test/clock`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ currentTime: iso }),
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

const deviceId = '123e4567-e89b-42d3-a456-426614174000';
const envelope = (character: string) => ({
  version: 1, wrappedKey: 'W'.repeat(342), iv: 'I'.repeat(16), ciphertext: character.repeat(87_403),
});
const managerEndpoint = 'https://push.example/manager-1';
const recorderEndpoint = 'https://push.example/recorder-1';
const subscriptionBody = (endpoint: string) => ({
  endpoint, expirationTime: null, keys: { p256dh: 'p256dh-key', auth: 'auth-key' }, proofPublicKey: 'proof-key',
});

let managerToken = '';
let recorderToken = '';
let recorder2Token = '';
let session12Id = '';

test('pure reminder decisions follow the hour plus 15-minute follow-up', () => {
  assert.equal(reminderKindDue({ minute: 0, hourlySent: false, followUpSent: false }), 'hourly');
  assert.equal(reminderKindDue({ minute: 14, hourlySent: false, followUpSent: false }), 'hourly');
  assert.equal(reminderKindDue({ minute: 5, hourlySent: true, followUpSent: false }), null);
  assert.equal(reminderKindDue({ minute: 15, hourlySent: true, followUpSent: false }), 'follow-up');
  assert.equal(reminderKindDue({ minute: 15, hourlySent: false, followUpSent: false }), 'hourly');
  assert.equal(reminderKindDue({ minute: 45, hourlySent: true, followUpSent: true }), null);

  const signIn = Date.parse('2026-12-07T08:00:00.000Z') / 1000;
  assert.equal(isSignedOut(signIn, new Date('2026-12-07T23:59:00.000Z')), false);
  assert.equal(isSignedOut(signIn, new Date('2026-12-08T00:00:00.000Z')), true);
  assert.equal(isSignedOut(null, new Date('2026-12-07T12:00:00.000Z')), true);
  assert.equal(isSignedOut(undefined, new Date('2026-12-07T12:00:00.000Z')), true);

  // The two events stay distinct and neither payload carries reading values.
  assert.equal(buildNewUploadPayload('s1').event, 'new-upload');
  assert.equal(buildReminderPayload('hourly').event, 'recording-reminder');
  assert.equal(buildReminderPayload('follow-up').kind, 'follow-up');
  assert.equal(JSON.stringify(buildNewUploadPayload('s1')).includes('value'), false);
});
test('subscriptions bind to the signed-in account; unauthenticated saves fail', async () => {
  managerToken = await login('manager@example.test', 'manager-password');
  recorderToken = await login('recorder@example.test', 'recorder-password');
  recorder2Token = await login('recorder2@example.test', 'recorder2-password');

  const unauthenticated = await fetch(`${baseUrl}/api/push/subscriptions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(subscriptionBody(managerEndpoint)),
  });
  assert.equal(unauthenticated.status, 401);

  for (const [token, endpoint] of [[managerToken, managerEndpoint], [recorderToken, recorderEndpoint]] as const) {
    const response = await fetch(`${baseUrl}/api/push/subscriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(subscriptionBody(endpoint)),
    });
    assert.equal(response.status, 201);
  }
  assert.equal(subscriptions.get(managerEndpoint)?.owner_uid, 'manager@example.test');
  assert.equal(subscriptions.get(managerEndpoint)?.background_opt_in, false);
  assert.equal(subscriptions.get(recorderEndpoint)?.owner_uid, 'recorder@example.test');
});

test('first snapshot sends one generic new-upload push to managers only', async () => {
  await setClock('2026-12-07T12:34:56.000Z');
  const created = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${recorderToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId }),
  });
  assert.equal(created.status, 201);
  session12Id = String((await created.json() as { session: { id: string } }).session.id);
  assert.equal(sentPushes.length, 0);

  const draft = (version: number, character: string) => fetch(`${baseUrl}/api/sessions/${session12Id}/draft`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${recorderToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId, snapshotVersion: version, envelope: envelope(character) }),
  });
  assert.equal((await draft(1, 'A')).status, 200);
  assert.equal(sentPushes.length, 1);
  assert.equal(sentPushes[0].endpoint, managerEndpoint);
  assert.equal(sentPushes[0].payload.event, 'new-upload');
  assert.equal(sentPushes[0].payload.sessionId, session12Id);
  assert.equal(sentPushes[0].payload.body, 'A new session arrived.');

  // Later snapshots of the same session do not re-alert.
  assert.equal((await draft(2, 'B')).status, 200);
  assert.equal(sentPushes.length, 1);
});

test('background bundle serves the opaque envelope only to the opted-in manager device', async () => {
  const bundle = (endpoint: string) => fetch(`${baseUrl}/api/push/background-bundle`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint, sessionId: session12Id }),
  });
  assert.equal((await bundle(managerEndpoint)).status, 403);

  const optIn = await fetch(`${baseUrl}/api/push/subscriptions/background-opt-in`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${managerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: managerEndpoint, optIn: true }),
  });
  assert.equal(optIn.status, 200);

  // Another account cannot flip this device's flag.
  const foreignFlip = await fetch(`${baseUrl}/api/push/subscriptions/background-opt-in`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${recorderToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: managerEndpoint, optIn: false }),
  });
  assert.equal(foreignFlip.status, 404);
  assert.equal(subscriptions.get(managerEndpoint)?.background_opt_in, true);

  const served = await bundle(managerEndpoint);
  assert.equal(served.status, 200);
  const servedBody = await served.json() as { envelope: { ciphertext: string; wrappedKey: string }; snapshotVersion: number };
  assert.equal(servedBody.snapshotVersion, 2);
  assert.equal(servedBody.envelope.ciphertext, 'B'.repeat(87_403));
  assert.equal(servedBody.envelope.wrappedKey, 'W'.repeat(342));

  assert.equal((await bundle(recorderEndpoint)).status, 403);
  assert.equal((await bundle('https://push.example/unknown')).status, 403);

  const mine = await fetch(`${baseUrl}/api/push/subscriptions`, {
    headers: { Authorization: `Bearer ${managerToken}` },
  });
  assert.equal(mine.status, 200);
  const mineBody = await mine.json() as { subscriptions: Array<{ endpoint: string; backgroundOptIn: boolean }> };
  assert.deepEqual(mineBody.subscriptions, [{ endpoint: managerEndpoint, backgroundOptIn: true }]);
});

test('daily assignment is manager-only, validated, and visible per account', async () => {
  const recorderUid = 'recorder@example.test';
  const put = (token: string) => (body: unknown) => fetch(`${baseUrl}/api/push/assignments`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  assert.equal((await put(recorderToken)({ date: '2026-12-07', recorderUid })).status, 403);
  assert.equal((await put(managerToken)({ date: '07/12/2026', recorderUid })).status, 400);
  assert.equal((await put(managerToken)({ date: '2026-02-30', recorderUid })).status, 400);
  assert.equal((await put(managerToken)({ date: '2026-12-07', recorderUid: 'nobody@example.test' })).status, 400);
  assert.equal((await put(managerToken)({ date: '2026-12-07', recorderUid: 'manager@example.test' })).status, 400);

  const saved = await put(managerToken)({ date: '2026-12-07', recorderUid });
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json() as { assignment: unknown }).assignment, { date: '2026-12-07', recorderUid });

  const asManager = await fetch(`${baseUrl}/api/push/assignments?date=2026-12-07`, { headers: { Authorization: `Bearer ${managerToken}` } });
  assert.deepEqual((await asManager.json() as { assignment: unknown }).assignment, { date: '2026-12-07', recorderUid });
  const asRecorder2 = await fetch(`${baseUrl}/api/push/assignments?date=2026-12-07`, { headers: { Authorization: `Bearer ${recorder2Token}` } });
  assert.deepEqual((await asRecorder2.json() as { assignment: unknown }).assignment, null);
  const badDate = await fetch(`${baseUrl}/api/push/assignments?date=nope`, { headers: { Authorization: `Bearer ${managerToken}` } });
  assert.equal(badDate.status, 400);
});

async function sweep(token = 'test-cron-secret') {
  return fetch(`${baseUrl}/api/push/reminders/sweep`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

test('reminder sweep sends hourly plus one follow-up, suppressing uploaded and signed-out hours', async () => {
  // 12:00 slot already uploaded (draft above): suppressed.
  await setClock('2026-12-07T12:34:56.000Z');
  const beforeSends = sentPushes.length;
  const suppressed = await sweep();
  assert.equal(suppressed.status, 200);
  const suppressedBody = await suppressed.json() as { sent: number; suppressed: number; assignments: number };
  assert.equal(suppressedBody.assignments, 1);
  assert.equal(suppressedBody.suppressed, 1);
  assert.equal(suppressedBody.sent, 0);
  assert.equal(sentPushes.length, beforeSends);

  // Next hour: hourly reminder to the recorder only.
  await setClock('2026-12-07T13:00:10.000Z');
  const hourly = await sweep();
  const hourlyBody = await hourly.json() as { sent: number; hourly: number; followUp: number };
  assert.equal(hourlyBody.hourly, 1);
  assert.equal(hourlyBody.sent, 1);
  const hourlyPush = sentPushes.at(-1)!;
  assert.equal(hourlyPush.endpoint, recorderEndpoint);
  assert.equal(hourlyPush.payload.event, 'recording-reminder');
  assert.equal(hourlyPush.payload.kind, 'hourly');

  // Same tick again: deduped.
  assert.equal(((await (await sweep()).json()) as { sent: number }).sent, 0);

  // 15 minutes later: exactly one follow-up.
  await setClock('2026-12-07T13:15:05.000Z');
  const followUpBody = await (await sweep()).json() as { sent: number; followUp: number };
  assert.equal(followUpBody.followUp, 1);
  assert.equal(sentPushes.at(-1)!.payload.kind, 'follow-up');
  await setClock('2026-12-07T13:20:00.000Z');
  assert.equal(((await (await sweep()).json()) as { sent: number }).sent, 0);

  // Uploading the 14:00 hour before its follow-up suppresses the follow-up.
  await setClock('2026-12-07T14:00:05.000Z');
  const created14 = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${recorderToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId }),
  });
  assert.equal(created14.status, 201);
  const session14Id = String((await created14.json() as { session: { id: string } }).session.id);
  assert.equal(((await (await sweep()).json()) as { hourly: number }).hourly, 1);
  const draft14 = await fetch(`${baseUrl}/api/sessions/${session14Id}/draft`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${recorderToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId, snapshotVersion: 1, envelope: envelope('C') }),
  });
  assert.equal(draft14.status, 200);
  await setClock('2026-12-07T14:16:00.000Z');
  const lateBody = await (await sweep()).json() as { sent: number; suppressed: number };
  assert.equal(lateBody.sent, 0);
  assert.equal(lateBody.suppressed, 1);

  // Signed out (16-hour expiry): suppressed even with an assignment.
  const user = users.get('recorder@example.test')!;
  user.stamp = Math.floor(Date.parse('2026-12-06T20:00:00.000Z') / 1000);
  await setClock('2026-12-07T15:00:05.000Z');
  const signedOutBody = await (await sweep()).json() as { sent: number; suppressed: number };
  assert.equal(signedOutBody.sent, 0);
  assert.equal(signedOutBody.suppressed, 1);
  user.stamp = Math.floor(Date.parse('2026-12-07T12:00:00.000Z') / 1000);

  // No assignment: nothing is checked or sent.
  const cleared = await fetch(`${baseUrl}/api/push/assignments`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${managerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ date: '2026-12-07', recorderUid: null }),
  });
  assert.equal(cleared.status, 200);
  const unassignedBody = await (await sweep()).json() as { sent: number; assignments: number };
  assert.equal(unassignedBody.assignments, 0);
  assert.equal(unassignedBody.sent, 0);

  // Cron gate: wrong token is refused.
  assert.equal((await sweep('wrong-token')).status, 401);
});

const recorder2Endpoint = 'https://push.example/recorder-2';
const putAssignment = (date: string, recorderUid: string | null) => fetch(`${baseUrl}/api/push/assignments`, {
  method: 'PUT', headers: { Authorization: `Bearer ${managerToken}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ date, recorderUid }),
});

test('reminder sweep suppresses an hour uploaded by another recorder', async () => {
  assert.equal((await putAssignment('2026-12-08', 'recorder@example.test')).status, 200);
  users.get('recorder@example.test')!.stamp = Math.floor(Date.parse('2026-12-08T08:00:00.000Z') / 1000);
  // Another recorder already uploaded the 09:00 hour.
  sessions.set('22222222-2222-4222-8222-222222222222', {
    id: '22222222-2222-4222-8222-222222222222', account_uid: 'recorder2@example.test', device_id: deviceId,
    hour_slot: '2026-12-08T09:00:00.000Z', recording_status: 'finalized', sync_status: 'pending',
    snapshot_version: 1, finalized_at: new Date(), finalization_reason: 'finish', sync_completed_at: null,
    wrapped_key: 'W'.repeat(342), iv: 'I'.repeat(16), ciphertext: 'C'.repeat(87_403),
    envelope_version: 1, key_wraps: null, uploaded_at: new Date(), updated_at: new Date(),
  });

  await setClock('2026-12-08T09:00:05.000Z');
  const beforeSends = sentPushes.length;
  const suppressedBody = await (await sweep()).json() as { sent: number; suppressed: number; assignments: number };
  assert.equal(suppressedBody.assignments, 1);
  assert.equal(suppressedBody.suppressed, 1);
  assert.equal(suppressedBody.sent, 0);
  assert.equal(sentPushes.length, beforeSends);

  // Control: the next hour has no upload, so the assigned recorder is reminded.
  await setClock('2026-12-08T10:00:05.000Z');
  const hourlyBody = await (await sweep()).json() as { sent: number; hourly: number };
  assert.equal(hourlyBody.hourly, 1);
  assert.equal(hourlyBody.sent, 1);
  assert.equal(sentPushes.at(-1)!.endpoint, recorderEndpoint);
});

test('reminder sweep still reminds a recorder assigned mid-hour', async () => {
  const subscribed = await fetch(`${baseUrl}/api/push/subscriptions`, {
    method: 'POST', headers: { Authorization: `Bearer ${recorder2Token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(subscriptionBody(recorder2Endpoint)),
  });
  assert.equal(subscribed.status, 201);
  users.get('recorder2@example.test')!.stamp = Math.floor(Date.parse('2026-12-08T08:00:00.000Z') / 1000);

  await setClock('2026-12-08T11:00:05.000Z');
  const firstBody = await (await sweep()).json() as { hourly: number };
  assert.equal(firstBody.hourly, 1);
  assert.equal(sentPushes.at(-1)!.endpoint, recorderEndpoint);

  // Reassigning within the same hour sends this hour's reminder to the new
  // recorder too: dedup is per recorder, not per hour slot alone.
  assert.equal((await putAssignment('2026-12-08', 'recorder2@example.test')).status, 200);
  const secondBody = await (await sweep()).json() as { sent: number; hourly: number };
  assert.equal(secondBody.hourly, 1);
  assert.equal(secondBody.sent, 1);
  assert.equal(sentPushes.at(-1)!.endpoint, recorder2Endpoint);
  assert.match(reminderInsertSql.at(-1)!, /ON CONFLICT \(date_utc, recorder_uid, hour_slot, kind\)/);
  assert.equal(
    reminderSchemaSql.some(sql => sql.includes('PRIMARY KEY (date_utc, recorder_uid, hour_slot, kind)')),
    true,
  );
});

test('manual sign-out ends the recorder session so reminders stop until re-sign-in', async () => {
  assert.equal((await putAssignment('2026-12-08', 'recorder@example.test')).status, 200);
  await setClock('2026-12-08T12:00:05.000Z');
  const controlBody = await (await sweep()).json() as { hourly: number };
  assert.equal(controlBody.hourly, 1);
  assert.equal(sentPushes.at(-1)!.endpoint, recorderEndpoint);

  const signedOut = await fetch(`${baseUrl}/api/auth/logout-event`, {
    method: 'POST', headers: { Authorization: `Bearer ${recorderToken}` },
  });
  assert.equal(signedOut.status, 204);
  assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${recorderToken}` } })).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/auth/logout-event`, { method: 'POST' })).status, 401);

  await setClock('2026-12-08T13:00:05.000Z');
  const beforeSends = sentPushes.length;
  const suppressedBody = await (await sweep()).json() as { sent: number; suppressed: number };
  assert.equal(suppressedBody.sent, 0);
  assert.equal(suppressedBody.suppressed, 1);
  assert.equal(sentPushes.length, beforeSends);

  // Signing in again restores that hour's reminder.
  recorderToken = await login('recorder@example.test', 'recorder-password');
  const restoredBody = await (await sweep()).json() as { sent: number; hourly: number };
  assert.equal(restoredBody.hourly, 1);
  assert.equal(sentPushes.at(-1)!.endpoint, recorderEndpoint);
});
