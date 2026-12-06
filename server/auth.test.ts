import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { createApp } from './app.js';
import { createFakeAuthService } from './auth.js';

const auth = createFakeAuthService({
  accounts: [
    { email: 'admin@example.test', password: 'admin-password', role: 'admin' },
    { email: 'recorder@example.test', password: 'recorder-password', role: 'recorder' },
  ],
});
const database = {
  async query(sql: string) {
    if (sql.includes('CREATE TABLE')) return { rows: [] };
    if (sql.includes('SELECT id, ciphertext')) return { rows: [{ id: 'reading-1', ciphertext: 'A'.repeat(128) }] };
    if (sql.includes('INSERT INTO readings')) return { rows: [], rowCount: 1 };
    throw new Error(`Unexpected test query: ${sql}`);
  },
};
const app = createApp(auth, database as unknown as Pool);
let server: Server;
let baseUrl: string;

before(async () => {
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server did not bind to a TCP port');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

async function login(email: string, password: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(response.status, 200);
  return (await response.json() as { token: string }).token;
}

test('email and password sign-in returns the server-assigned account role', async () => {
  const token = await login('recorder@example.test', 'recorder-password');
  const response = await fetch(`${baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json() as { user: { role: string } }).user.role, 'recorder');
});

test('a recorder cannot fetch sessions even when requesting the API directly', async () => {
  const token = await login('recorder@example.test', 'recorder-password');
  const response = await fetch(`${baseUrl}/api/sessions`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(response.status, 403);
});

test('only an authenticated admin can fetch sessions', async () => {
  const anonymous = await fetch(`${baseUrl}/api/sessions`);
  assert.equal(anonymous.status, 401);

  const token = await login('admin@example.test', 'admin-password');
  const response = await fetch(`${baseUrl}/api/sessions`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { sessions: [] });
});

test('only an authenticated admin can retrieve encrypted readings', async () => {
  const anonymous = await fetch(`${baseUrl}/api/readings`);
  assert.equal(anonymous.status, 401);

  const recorderToken = await login('recorder@example.test', 'recorder-password');
  const recorderResponse = await fetch(`${baseUrl}/api/readings`, {
    headers: { Authorization: `Bearer ${recorderToken}` },
  });
  assert.equal(recorderResponse.status, 403);

  const adminToken = await login('admin@example.test', 'admin-password');
  const adminResponse = await fetch(`${baseUrl}/api/readings`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(adminResponse.status, 200);
  assert.deepEqual(await adminResponse.json(), {
    readings: [{ id: 'reading-1', ciphertext: 'A'.repeat(128) }],
  });
});

test('recorders can still submit encrypted readings', async () => {
  const recorderToken = await login('recorder@example.test', 'recorder-password');
  const response = await fetch(`${baseUrl}/api/readings`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${recorderToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ciphertext: 'A'.repeat(128) }),
  });
  assert.equal(response.status, 201);
});

test('fake local accounts reject incorrect credentials', async () => {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.test', password: 'wrong' }),
  });
  assert.equal(response.status, 401);
});

test('an admin can create a recorder who can then sign in', async () => {
  const adminToken = await login('admin@example.test', 'admin-password');
  const response = await fetch(`${baseUrl}/api/recorders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'new-recorder@example.test', password: 'new-password', phoneNumber: '+14155550123' }),
  });
  assert.equal(response.status, 201);
  assert.deepEqual((await response.json() as { user: { email: string; role: string } }).user, {
    uid: 'new-recorder@example.test', email: 'new-recorder@example.test', role: 'recorder',
  });

  const token = await login('new-recorder@example.test', 'new-password');
  const me = await fetch(`${baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(me.status, 200);
  assert.equal((await me.json() as { user: { role: string } }).user.role, 'recorder');
});

test('a recorder cannot create recorder accounts', async () => {
  const recorderToken = await login('recorder@example.test', 'recorder-password');
  const response = await fetch(`${baseUrl}/api/recorders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${recorderToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'another@example.test', password: 'password', phoneNumber: '+14155550124' }),
  });
  assert.equal(response.status, 403);
});

test('recorder creation rejects invalid details and duplicate accounts', async () => {
  const adminToken = await login('admin@example.test', 'admin-password');
  const request = (body: object) => fetch(`${baseUrl}/api/recorders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal((await request({ email: 'broken', password: 'short', phoneNumber: '555' })).status, 400);
  assert.equal((await request({ email: 'recorder@example.test', password: 'new-password', phoneNumber: '+14155550123' })).status, 409);
});

test('fake sign-in expires after 16 hours', async () => {
  let now = 0;
  const localAuth = createFakeAuthService({
    accounts: [{ email: 'recorder@example.test', password: 'password', role: 'recorder' }],
    now: () => now,
  });
  const { token } = await localAuth.signIn!('recorder@example.test', 'password');
  assert.ok(await localAuth.verify(token));
  now += 16 * 60 * 60 * 1000 + 1;
  assert.equal(await localAuth.verify(token), null);
});

test('fake sign-in expires at UTC midnight when its mocked second factor is from the prior day', async () => {
  let now = Date.parse('2026-12-05T23:55:00Z');
  const localAuth = createFakeAuthService({
    accounts: [{ email: 'recorder@example.test', password: 'password', role: 'recorder' }],
    now: () => now,
  });
  const { token, user } = await localAuth.signIn!('recorder@example.test', 'password');
  assert.equal(user.sessionExpiresAt, Date.parse('2026-12-06T00:00:00Z'));
  assert.ok(await localAuth.verify(token));

  now = Date.parse('2026-12-06T00:01:00Z');
  assert.equal(await localAuth.verify(token), null);
});

