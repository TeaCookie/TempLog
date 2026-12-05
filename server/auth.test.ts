import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { createApp } from './app.js';
import { createFakeAuthService, dailySmsSessionExpiresAt, isValidDailySmsSession } from './auth.js';

const auth = createFakeAuthService({
  accounts: [
    { email: 'admin@example.test', password: 'admin-password', role: 'admin' },
    { email: 'recorder@example.test', password: 'recorder-password', role: 'recorder' },
  ],
});
const app = createApp(auth, {} as Pool);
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

test('fake local accounts reject incorrect credentials', async () => {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.test', password: 'wrong' }),
  });
  assert.equal(response.status, 401);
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

test('daily SMS sessions require a phone factor from the current UTC date', () => {
  const now = Date.parse('2026-12-05T00:10:00Z');
  const today = Date.parse('2026-12-05T00:00:00Z') / 1000;
  const yesterday = Date.parse('2026-12-04T23:59:00Z') / 1000;

  assert.equal(isValidDailySmsSession(today, 'phone', now), true);
  assert.equal(isValidDailySmsSession(today, undefined, now), false);
  assert.equal(isValidDailySmsSession(yesterday, 'phone', now), false);
  assert.equal(isValidDailySmsSession(today - 16 * 60 * 60 - 1, 'phone', now), false);
});

test('daily SMS session expiry is capped by both UTC midnight and 16 hours', () => {
  const lateSignIn = Date.parse('2026-12-05T23:50:00Z') / 1000;
  const earlySignIn = Date.parse('2026-12-05T02:00:00Z') / 1000;

  assert.equal(dailySmsSessionExpiresAt(lateSignIn), Date.parse('2026-12-06T00:00:00Z'));
  assert.equal(dailySmsSessionExpiresAt(earlySignIn), Date.parse('2026-12-05T18:00:00Z'));
});
