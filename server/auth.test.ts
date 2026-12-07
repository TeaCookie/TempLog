import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { createApp } from './app.js';
import { createFakeAuthService } from './auth.js';

const roles = new Map<string, { email: string; role: string; active: boolean }>();
const database = {
  async query(sql: string, values: unknown[] = []) {
    if (sql.includes('CREATE TABLE') || sql.includes('ALTER TABLE')) return { rows: [], rowCount: 0 };
    if (sql.includes('INSERT INTO app_users')) {
      roles.set(String(values[0]), { email: String(values[1]), role: String(values[2] ?? (sql.includes("'recorder'") ? 'recorder' : 'manager')), active: true });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('SELECT role FROM app_users')) {
      const user = roles.get(String(values[0]));
      return { rows: user?.active ? [{ role: user.role }] : [], rowCount: user?.active ? 1 : 0 };
    }
    if (sql.includes('UPDATE app_users')) {
      const user = roles.get(String(values[0]));
      if (user?.active && user.role === 'recorder') { user.active = false; return { rows: [{ firebase_uid: values[0] }], rowCount: 1 }; }
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('SELECT id,ciphertext')) return { rows: [{ id: 'reading-1', ciphertext: 'A'.repeat(128) }], rowCount: 1 };
    if (sql.includes('INSERT INTO readings')) return { rows: [], rowCount: 1 };
    throw new Error(`Unexpected test query: ${sql}`);
  },
};
const auth = createFakeAuthService({ accounts: [
  { email: 'manager@example.test', password: 'manager-password', role: 'manager' },
  { email: 'manager2@example.test', password: 'manager-password', role: 'manager' },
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
test('anonymous and recorder requests cannot retrieve sessions or encrypted readings', async () => {
  assert.equal((await get('/api/sessions')).status, 401);
  assert.equal((await get('/api/readings')).status, 401);
  const token = await login('recorder@example.test', 'recorder-password');
  assert.equal((await get('/api/sessions', token)).status, 403);
  assert.equal((await get('/api/readings', token)).status, 403);
});
test('multiple active managers have identical access to encrypted readings and sessions', async () => {
  for (const email of ['manager@example.test', 'manager2@example.test']) {
    const token = await login(email, 'manager-password');
    assert.equal((await get('/api/sessions', token)).status, 200);
    const response = await get('/api/readings', token);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { readings: [{ id: 'reading-1', ciphertext: 'A'.repeat(128) }] });
  }
});
test('recorders can submit encrypted readings but managers cannot use the recorder submission endpoint', async () => {
  const recorder = await login('recorder@example.test', 'recorder-password');
  const response = await fetch(`${baseUrl}/api/readings`, { method: 'POST', headers: { Authorization: `Bearer ${recorder}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ciphertext: 'A'.repeat(128) }) });
  assert.equal(response.status, 201);
  const manager = await login('manager@example.test', 'manager-password');
  const forbidden = await fetch(`${baseUrl}/api/readings`, { method: 'POST', headers: { Authorization: `Bearer ${manager}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ciphertext: 'A'.repeat(128) }) });
  assert.equal(forbidden.status, 403);
});
test('unknown and revoked identities are denied even with a valid authentication token', async () => {
  const token = await login('recorder@example.test', 'recorder-password');
  roles.delete('recorder@example.test');
  assert.equal((await get('/api/readings', token)).status, 403);
  await login('recorder@example.test', 'recorder-password');
  roles.get('recorder@example.test')!.active = false;
  assert.equal((await get('/api/auth/me', token)).status, 403);
});
test('a manager can create a recorder and cannot create or promote a manager', async () => {
  const manager = await login('manager@example.test', 'manager-password');
  const response = await fetch(`${baseUrl}/api/recorders`, { method: 'POST', headers: { Authorization: `Bearer ${manager}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'new-recorder@example.test', password: 'new-password', phoneNumber: '+14155550123' }) });
  assert.equal(response.status, 201);
  assert.equal(roles.get('new-recorder@example.test')?.role, 'recorder');
  assert.equal((await fetch(`${baseUrl}/api/managers`, { method: 'POST', headers: { Authorization: `Bearer ${manager}` } })).status, 404);
});
test('recorders cannot create or disable recorder accounts', async () => {
  const recorder = await login('recorder@example.test', 'recorder-password');
  const response = await fetch(`${baseUrl}/api/recorders`, { method: 'POST', headers: { Authorization: `Bearer ${recorder}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'other@example.test', password: 'password', phoneNumber: '+14155550124' }) });
  assert.equal(response.status, 403);
  assert.equal((await fetch(`${baseUrl}/api/recorders/other/disable`, { method: 'POST', headers: { Authorization: `Bearer ${recorder}` } })).status, 403);
});
test('manager can disable a recorder but cannot disable a manager', async () => {
  const manager = await login('manager@example.test', 'manager-password');
  const recorder = await login('recorder@example.test', 'recorder-password');
  assert.equal((await fetch(`${baseUrl}/api/recorders/recorder@example.test/disable`, { method: 'POST', headers: { Authorization: `Bearer ${manager}` } })).status, 204);
  assert.equal((await get('/api/auth/me', recorder)).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/recorders/manager@example.test/disable`, { method: 'POST', headers: { Authorization: `Bearer ${manager}` } })).status, 404);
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
