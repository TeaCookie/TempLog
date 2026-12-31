import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { createApp } from './app.js';
import { createFakeAuthService } from './auth.js';
import { createFakeMailProvider } from './mail.js';

process.env.NODE_ENV = 'test';

type Row = Record<string, unknown>;
const deviceA = '123e4567-e89b-42d3-a456-426614174000';
const deviceB = '123e4567-e89b-42d3-a456-426614174999';

const roles = new Map<string, { email: string; role: string; active: boolean }>();
const recorderStamps = new Map<string, number>();
const registrations: Row[] = [];
const events: Row[] = [];
let eventSeq = 0;
let nowMs = Date.parse('2026-12-05T09:00:00Z');

const database = {
  async query(sql: string, values: unknown[] = []) {
    if (sql.includes('CREATE TABLE') || sql.includes('CREATE INDEX') || sql.includes('CREATE UNIQUE INDEX') || sql.includes('ALTER TABLE') || sql.includes('DROP TABLE') || sql.includes('DO $$')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('INSERT INTO app_users')) {
      roles.set(String(values[0]), { email: String(values[1]), role: String(values[2] ?? 'manager'), active: true });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('active_recorder_auth_time') && sql.includes('UPDATE app_users')) {
      recorderStamps.set(String(values[0]), Number(values[1]));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('SELECT role') && sql.includes('FROM app_users')) {
      const user = roles.get(String(values[0]));
      return { rows: user?.active ? [{ role: user.role, is_owner: false, active_recorder_auth_time: recorderStamps.get(String(values[0])) ?? null }] : [], rowCount: user?.active ? 1 : 0 };
    }
    if (sql.includes('SELECT is_owner FROM app_users')) {
      return { rows: [{ is_owner: false }], rowCount: 1 };
    }
    // #203 admission backfill at schema setup: no identity rows exist here.
    if (sql.includes('UPDATE manager_identities mi')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM manager_identities')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('INSERT INTO security_events')) {
      const [actorUid, actorEmail, targetUid, targetId, action, outcome, eventClass] = values as string[];
      events.push({
        id: String(++eventSeq), actor_uid: actorUid, actor_email: actorEmail, target_uid: targetUid,
        target_id: targetId, action, outcome, event_class: eventClass,
        created_at: new Date(nowMs).toISOString(),
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('DELETE FROM security_events')) {
      const cutoff = Date.parse(String(values[0]));
      let removed = 0;
      for (let i = events.length - 1; i >= 0; i--) {
        if (events[i].event_class === 'routine' && Date.parse(String(events[i].created_at)) < cutoff) {
          events.splice(i, 1);
          removed++;
        }
      }
      return { rows: [], rowCount: removed };
    }
    if (sql.includes('FROM security_events')) {
      const rows = [...events].reverse().slice(0, Number(values[0] ?? 100));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('INSERT INTO device_registrations')) {
      const [id, accountUid, accountEmail, deviceId, smsAuthTime, smsAuthDate, userAgent, ip, location] = values as string[];
      const row: Row = {
        id, account_uid: accountUid, account_email: accountEmail, device_id: deviceId,
        sms_auth_time: smsAuthTime, sms_auth_date: smsAuthDate, user_agent: userAgent,
        ip_address: ip, approx_location: location, status: 'active',
        notification_status: 'pending', notification_error: null,
        created_at: new Date(nowMs).toISOString(), last_seen_at: new Date(nowMs).toISOString(),
        revoked_at: null, revoked_by: null,
      };
      registrations.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('WHERE account_uid = $1 AND device_id = $2')) {
      const matches = registrations.filter((r) => r.account_uid === values[0] && r.device_id === values[1]);
      const row = matches[matches.length - 1];
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes("status = 'expired'")) {
      const row = registrations.find((r) => r.id === values[0] && r.status === 'active');
      if (row) row.status = 'expired';
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes("status = 'revoked'")) {
      const row = registrations.find((r) => r.id === values[0]);
      if (!row || row.status !== 'active') return { rows: [], rowCount: 0 };
      row.status = 'revoked';
      row.revoked_at = new Date(nowMs).toISOString();
      row.revoked_by = values[1];
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('notification_status = $2')) {
      const row = registrations.find((r) => r.id === values[0]);
      if (row) { row.notification_status = values[1]; row.notification_error = values[2]; }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('last_seen_at = NOW()')) {
      const row = registrations.find((r) => r.id === values[0]);
      if (row) row.last_seen_at = new Date(nowMs).toISOString();
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('FROM device_registrations WHERE id = $1')) {
      const row = registrations.find((r) => r.id === values[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('FROM device_registrations')) {
      return { rows: [...registrations].reverse(), rowCount: registrations.length };
    }
    if (sql.includes('FROM admin_key_vault')) return { rows: [], rowCount: 0 };
    throw new Error(`Unexpected test query: ${sql}`);
  },
};

const auth = createFakeAuthService({
  accounts: [
    { email: 'manager@example.test', password: 'manager-password', role: 'manager' },
    { email: 'recorder@example.test', password: 'recorder-password', role: 'recorder' },
  ],
  now: () => nowMs,
});
const mail = createFakeMailProvider();
const app = createApp(auth, database as unknown as Pool, { mailProvider: mail, now: () => new Date(nowMs) });
let server: Server;
let baseUrl: string;
before(async () => {
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server did not bind to a TCP port');
  baseUrl = `http://127.0.0.1:${address.port}`;
});
after(async () => { await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))); });

async function login(email: string, password: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(response.status, 200);
  return (await response.json() as { token: string }).token;
}
const registerDevice = (token: string, deviceId: string) => fetch(`${baseUrl}/api/devices/register`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'TestBrowser/1.0' },
  body: JSON.stringify({ deviceId }),
});

let firstRegistrationId = '';

test('login success and failure are recorded as routine security events', async () => {
  const failed = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'manager@example.test', password: 'wrong-password' }),
  });
  assert.equal(failed.status, 401);
  const token = await login('manager@example.test', 'manager-password');
  const response = await fetch(`${baseUrl}/api/security-events`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  const body = await response.json() as { events: Array<{ action: string; outcome: string; eventClass: string }> };
  assert.equal(body.events.some((e) => e.action === 'login.failure' && e.eventClass === 'routine'), true);
  assert.equal(body.events.some((e) => e.action === 'login.success' && e.eventClass === 'routine'), true);
  assert.equal(JSON.stringify(body).includes('wrong-password'), false);
  assert.equal(JSON.stringify(body).includes('manager-password'), false);
});

test('authenticated login-event endpoint records a routine login.success for client-side sign-ins', async () => {
  const token = await login('manager@example.test', 'manager-password');
  const before = events.filter((e) => e.action === 'login.success').length;
  const response = await fetch(`${baseUrl}/api/auth/login-event`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 204);
  assert.equal(events.filter((e) => e.action === 'login.success').length, before + 1);
  assert.equal((await fetch(`${baseUrl}/api/auth/login-event`, { method: 'POST' })).status, 401);
});

test('logout-event ends the active recorder session and records a routine logout.success', async () => {
  const token = await login('recorder@example.test', 'recorder-password');
  assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } })).status, 200);
  const before = events.filter((e) => e.action === 'logout.success').length;
  const response = await fetch(`${baseUrl}/api/auth/logout-event`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 204);
  assert.equal(events.filter((e) => e.action === 'logout.success').length, before + 1);
  assert.equal(events.some((e) => e.action === 'logout.success' && e.event_class === 'routine'), true);
  // The ended session is rejected like any superseded recorder sign-in.
  assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } })).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/auth/logout-event`, { method: 'POST' })).status, 401);

  // Managers hold no recorder stamp: their sign-out report is a no-op for
  // their other sessions.
  const managerToken = await login('manager@example.test', 'manager-password');
  assert.equal((await fetch(`${baseUrl}/api/auth/logout-event`, {
    method: 'POST', headers: { Authorization: `Bearer ${managerToken}` },
  })).status, 204);
  assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${managerToken}` } })).status, 200);
});

test('manager registration sends email once per new device and lists active separately', async () => {
  const token = await login('manager@example.test', 'manager-password');
  const created = await registerDevice(token, deviceA);
  assert.equal(created.status, 201);
  const createdBody = await created.json() as { created: boolean; emailNotification: string; registration: { id: string; smsAuthDate: string } };
  assert.equal(createdBody.created, true);
  assert.equal(createdBody.emailNotification, 'sent');
  assert.equal(createdBody.registration.smsAuthDate, '2026-12-05');
  firstRegistrationId = createdBody.registration.id;
  assert.equal(mail.sent.length, 1);

  const again = await registerDevice(token, deviceA);
  assert.equal(again.status, 200);
  assert.equal((await again.json() as { created: boolean }).created, false);
  assert.equal(mail.sent.length, 1);

  const list = await fetch(`${baseUrl}/api/devices`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(list.status, 200);
  const listBody = await list.json() as { activeRegistrations: unknown[]; historicalRegistrations: unknown[] };
  assert.equal(listBody.activeRegistrations.length, 1);
  assert.equal(listBody.historicalRegistrations.length, 0);
});

test('recorders cannot register manager devices and invalid device IDs are rejected', async () => {
  const recorder = await login('recorder@example.test', 'recorder-password');
  assert.equal((await registerDevice(recorder, deviceB)).status, 403);
  const manager = await login('manager@example.test', 'manager-password');
  assert.equal((await registerDevice(manager, 'not-a-uuid')).status, 400);
});

test('revocation is independent per registration, significant, and visible in history', async () => {
  const token = await login('manager@example.test', 'manager-password');
  const second = await registerDevice(token, deviceB);
  assert.equal(second.status, 201);
  assert.equal(mail.sent.length, 2);

  const revoked = await fetch(`${baseUrl}/api/devices/${firstRegistrationId}/revoke`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(revoked.status, 200);
  assert.equal((await revoked.json() as { registration: { status: string } }).registration.status, 'revoked');

  const list = await (await fetch(`${baseUrl}/api/devices`, { headers: { Authorization: `Bearer ${token}` } })).json() as {
    activeRegistrations: Array<{ deviceId: string }>;
    historicalRegistrations: Array<{ id: string }>;
  };
  assert.deepEqual(list.activeRegistrations.map((r) => r.deviceId), [deviceB]);
  assert.deepEqual(list.historicalRegistrations.map((r) => r.id), [firstRegistrationId]);

  const revokeAgain = await fetch(`${baseUrl}/api/devices/${firstRegistrationId}/revoke`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(revokeAgain.status, 409);

  const events = await (await fetch(`${baseUrl}/api/security-events`, { headers: { Authorization: `Bearer ${token}` } })).json() as {
    events: Array<{ action: string; eventClass: string }>;
  };
  assert.equal(events.events.some((e) => e.action === 'device.revoked' && e.eventClass === 'significant'), true);
});

test('key-envelope fetch is recorded as a routine security event', async () => {
  const token = await login('manager@example.test', 'manager-password');
  const response = await fetch(`${baseUrl}/api/readings/admin-key`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  const events = await (await fetch(`${baseUrl}/api/security-events`, { headers: { Authorization: `Bearer ${token}` } })).json() as {
    events: Array<{ action: string; eventClass: string }>;
  };
  assert.equal(events.events.some((e) => e.action === 'envelope.fetch' && e.eventClass === 'routine'), true);
});

test('listing purges old routine events but keeps old significant events', async () => {
  const dayMs = 24 * 60 * 60 * 1000;
  events.push(
    { id: 'old-routine', actor_uid: 'm', actor_email: null, target_uid: null, target_id: null, action: 'login.success', outcome: 'success', event_class: 'routine', created_at: new Date(nowMs - 100 * dayMs).toISOString() },
    { id: 'old-significant', actor_uid: 'm', actor_email: null, target_uid: 'x', target_id: null, action: 'company.deleted', outcome: 'success', event_class: 'significant', created_at: new Date(nowMs - 400 * dayMs).toISOString() },
  );
  const token = await login('manager@example.test', 'manager-password');
  const body = await (await fetch(`${baseUrl}/api/security-events`, { headers: { Authorization: `Bearer ${token}` } })).json() as {
    events: Array<{ id: string }>;
  };
  assert.equal(body.events.some((e) => e.id === 'old-routine'), false);
  assert.equal(body.events.some((e) => e.id === 'old-significant'), true);
});

test('next day registration for the same device ID is fresh and expires the prior day', async () => {
  nowMs = Date.parse('2026-12-06T09:00:00Z');
  const token = await login('manager@example.test', 'manager-password');
  const mailBefore = mail.sent.length;
  const created = await registerDevice(token, deviceB);
  assert.equal(created.status, 201);
  const body = await created.json() as { registration: { smsAuthDate: string } };
  assert.equal(body.registration.smsAuthDate, '2026-12-06');
  assert.equal(mail.sent.length, mailBefore + 1);
  const list = await (await fetch(`${baseUrl}/api/devices`, { headers: { Authorization: `Bearer ${token}` } })).json() as {
    activeRegistrations: Array<{ smsAuthDate: string }>;
    historicalRegistrations: Array<{ deviceId: string; status: string }>;
  };
  assert.equal(list.activeRegistrations.some((r) => r.smsAuthDate === '2026-12-06'), true);
  assert.equal(list.historicalRegistrations.some((r) => r.deviceId === deviceB && r.status === 'expired'), true);
});
