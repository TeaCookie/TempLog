import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { createApp } from './app.js';
import { createFakeAuthService } from './auth.js';

// Issue #144 HTTP tests: account list, the server-enforced permission
// matrix (manager -> recorders only, owner -> managers + recorders,
// never self, non-owner never owner), reversible disable, delete with
// typed confirmation (sessions retained), and the owner-only reset-key
// endpoint. Rewrap completion itself is covered in
// manager-identities.test.ts and reset-key.mock.test.ts.

type UserRow = { email: string; role: string; active: boolean; isOwner: boolean };
const users = new Map<string, UserRow>([
  ['owner@example.test', { email: 'owner@example.test', role: 'manager', active: true, isOwner: true }],
  ['manager@example.test', { email: 'manager@example.test', role: 'manager', active: true, isOwner: false }],
  ['manager2@example.test', { email: 'manager2@example.test', role: 'manager', active: true, isOwner: false }],
  ['manager3@example.test', { email: 'manager3@example.test', role: 'manager', active: true, isOwner: false }],
  ['recorder@example.test', { email: 'recorder@example.test', role: 'recorder', active: true, isOwner: false }],
]);
const identities: Array<Record<string, unknown>> = [];
const resets: Array<Record<string, unknown>> = [];
const events: Array<{ actorUid: string; target: string; action: string; outcome: string }> = [];
const retainedSessions = new Map<string, { account_uid: string }>([
  ['11111111-2222-4333-8444-555555555555', { account_uid: 'recorder@example.test' }],
]);
const queries: string[] = [];

function seedIdentity(uid: string, id: string) {
  identities.push({
    id, firebase_uid: uid, public_key_pem: 'pem', key_id: 'K'.repeat(64), is_owner: uid === 'owner@example.test',
    status: 'current', encrypted_private_key: 'enc', salt: 's', iv: 'i', kdf_iterations: 600_000,
    recovery_encrypted_private_key: null, recovery_salt: null, recovery_iv: null, recovery_kdf_iterations: null,
    master_recovery_encrypted_private_key: null, master_recovery_salt: null, master_recovery_iv: null,
    master_recovery_kdf_iterations: null, created_at: new Date(), retired_at: null,
  });
}
seedIdentity('owner@example.test', 'owner-identity-1');
seedIdentity('manager@example.test', 'manager-identity-1');
seedIdentity('manager2@example.test', 'manager2-identity-1');

const database = {
  async query(sql: string, values: unknown[] = []) {
    queries.push(sql);
    if (sql.includes('CREATE TABLE') || sql.includes('ALTER TABLE') || sql.includes('CREATE INDEX') || sql.includes('CREATE UNIQUE INDEX')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('INSERT INTO security_events')) {
      if (sql.includes('actor_email')) {
        const [actorUid, , targetUid, , action, outcome] = values as string[];
        events.push({ actorUid: String(actorUid), target: String(targetUid), action: String(action), outcome: String(outcome) });
      } else {
        const [actorUid, target, action, outcome] = values as string[];
        events.push({ actorUid: String(actorUid), target: String(target), action: String(action), outcome: String(outcome) });
      }
      return { rows: [{ id: 'evt' }], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO app_users')) {
      const uid = String(values[0]);
      const existing = users.get(uid);
      users.set(uid, { email: String(values[1]), role: String(values[2]), active: true, isOwner: existing?.isOwner ?? false });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('SELECT is_owner FROM app_users')) {
      const user = users.get(String(values[0]));
      const valid = user?.active && user.role === 'manager';
      return { rows: valid ? [{ is_owner: user.isOwner }] : [], rowCount: valid ? 1 : 0 };
    }
    if (sql.includes('FROM app_users ORDER BY email')) {
      const rows = [...users.entries()]
        .map(([firebase_uid, user]) => ({ firebase_uid, email: user.email, role: user.role, is_owner: user.isOwner, active: user.active, created_at: new Date() }))
        .sort((a, b) => a.email.localeCompare(b.email));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('SELECT firebase_uid, email, role, is_owner, active, created_at FROM app_users')) {
      const user = users.get(String(values[0]));
      return user
        ? { rows: [{ firebase_uid: values[0], email: user.email, role: user.role, is_owner: user.isOwner, active: user.active, created_at: new Date() }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (sql.includes('SELECT firebase_uid, email, role, is_owner, active FROM app_users')) {
      const user = users.get(String(values[0]));
      return user
        ? { rows: [{ firebase_uid: values[0], email: user.email, role: user.role, is_owner: user.isOwner, active: user.active }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (sql.includes('SELECT role') && sql.includes('FROM app_users')) {
      const user = users.get(String(values[0]));
      return user?.active
        ? { rows: [{ role: user.role, is_owner: user.isOwner, active_recorder_auth_time: null }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (sql.includes('/* account-disable */')) {
      const user = users.get(String(values[0]));
      if (user?.active) { user.active = false; return { rows: [{ firebase_uid: values[0] }], rowCount: 1 }; }
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('/* account-enable */')) {
      const user = users.get(String(values[0]));
      if (user && !user.active) { user.active = true; return { rows: [{ firebase_uid: values[0] }], rowCount: 1 }; }
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('active_recorder_auth_time') && sql.includes('UPDATE app_users')) {
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('DELETE FROM app_users')) {
      const existed = users.delete(String(values[0]));
      return { rows: existed ? [{ firebase_uid: values[0] }] : [], rowCount: existed ? 1 : 0 };
    }
    if (sql.includes("SET status = 'displaced'")) {
      const row = identities.find(item => item.id === values[0] && item.status === 'current');
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'displaced';
      row.encrypted_private_key = '';
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (sql.includes("SET status = 'retired'")) {
      const row = sql.includes('WHERE firebase_uid')
        ? identities.find(item => item.firebase_uid === values[0] && item.status === 'current')
        : identities.find(item => item.id === values[0]);
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'retired';
      row.encrypted_private_key = '';
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('FROM manager_identities WHERE firebase_uid')) {
      const current = identities.filter(item => item.firebase_uid === values[0] && item.status === 'current');
      const row = current[current.length - 1];
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('manager_key_resets')) {
      if (sql.includes('INSERT INTO manager_key_resets')) {
        const [id, firebase_uid, displaced_manager_identity_id, requested_by] = values as string[];
        const row: Record<string, unknown> = {
          id, firebase_uid, displaced_manager_identity_id, status: 'awaiting-new-identity',
          requested_by, rewrap_operation_id: null, created_at: new Date(), updated_at: new Date(), completed_at: null,
        };
        resets.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (sql.includes("status IN ('awaiting-new-identity', 'awaiting-rewrap')")) {
        const rows = resets.filter(row => row.firebase_uid === values[0] && row.status !== 'completed');
        return { rows: rows.slice(-1), rowCount: Math.min(rows.length, 1) };
      }
      const mine = resets.filter(row => row.firebase_uid === values[0]);
      const row = mine[mine.length - 1];
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    throw new Error(`Unexpected test query: ${sql}`);
  },
};

const auth = createFakeAuthService({ accounts: [
  { email: 'owner@example.test', password: 'owner-password', role: 'manager' },
  { email: 'manager@example.test', password: 'manager-password', role: 'manager' },
  { email: 'manager2@example.test', password: 'manager2-password', role: 'manager' },
  { email: 'manager3@example.test', password: 'manager3-password', role: 'manager' },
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
  assert.equal(response.status, 200, `login ${email}`);
  return (await response.json() as { token: string }).token;
}
const authHeaders = (token: string) => ({ Authorization: `Bearer ${token}` });
const post = (path: string, token: string) => fetch(`${baseUrl}${path}`, { method: 'POST', headers: authHeaders(token) });
const del = (path: string, token: string, body?: unknown) => fetch(`${baseUrl}${path}`, {
  method: 'DELETE',
  headers: { ...authHeaders(token), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
});

type AccountJson = { uid: string; email: string; role: string; isOwner: boolean; active: boolean; status: string; createdAt: string | null };
async function listAccounts(token: string): Promise<AccountJson[]> {
  const response = await fetch(`${baseUrl}/api/accounts`, { headers: authHeaders(token) });
  assert.equal(response.status, 200);
  return (await response.json() as { accounts: AccountJson[] }).accounts;
}

test('account list is manager-only and carries uid/email/role/isOwner/active/status (#144)', async () => {
  const recorder = await login('recorder@example.test', 'recorder-password');
  assert.equal((await fetch(`${baseUrl}/api/accounts`, { headers: authHeaders(recorder) })).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/accounts`)).status, 401);
  const manager = await login('manager@example.test', 'manager-password');
  const accounts = await listAccounts(manager);
  assert.equal(accounts.length, 5);
  const owner = accounts.find(account => account.uid === 'owner@example.test');
  assert.deepEqual(
    { role: owner?.role, isOwner: owner?.isOwner, active: owner?.active, status: owner?.status },
    { role: 'manager', isOwner: true, active: true, status: 'active' },
  );
  assert.equal(typeof owner?.createdAt, 'string');
  const recorderRow = accounts.find(account => account.uid === 'recorder@example.test');
  assert.deepEqual(
    { email: recorderRow?.email, role: recorderRow?.role, isOwner: recorderRow?.isOwner },
    { email: 'recorder@example.test', role: 'recorder', isOwner: false },
  );
});

test('permission matrix for disable/enable is enforced server-side (#144)', async () => {
  const manager = await login('manager@example.test', 'manager-password');
  const owner = await login('owner@example.test', 'owner-password');
  const recorder = await login('recorder@example.test', 'recorder-password');
  // Recorders cannot use the account endpoints at all.
  assert.equal((await post('/api/accounts/manager2@example.test/disable', recorder)).status, 403);
  // Manager -> manager / owner / self are refused; unknown is 404.
  assert.equal((await post('/api/accounts/manager2@example.test/disable', manager)).status, 403);
  assert.equal((await post('/api/accounts/owner@example.test/disable', manager)).status, 403);
  assert.equal((await post('/api/accounts/manager@example.test/disable', manager)).status, 403);
  assert.equal((await post('/api/accounts/missing@example.test/disable', manager)).status, 404);
  // Owner -> manager works, and disabling leaves the crypto identity current.
  assert.equal((await post('/api/accounts/manager2@example.test/disable', owner)).status, 204);
  assert.equal(identities.find(item => item.id === 'manager2-identity-1')?.status, 'current');
  assert.equal(users.get('manager2@example.test')?.active, false);
  const disabledLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'manager2@example.test', password: 'manager2-password' }),
  });
  assert.equal(disabledLogin.status, 401);
  // A non-owner manager cannot re-enable a manager; the owner can.
  assert.equal((await post('/api/accounts/manager2@example.test/enable', manager)).status, 403);
  assert.equal((await post('/api/accounts/manager2@example.test/enable', owner)).status, 204);
  await login('manager2@example.test', 'manager2-password');
  // Owner -> self is refused for both directions.
  assert.equal((await post('/api/accounts/owner@example.test/disable', owner)).status, 403);
  assert.equal((await post('/api/accounts/owner@example.test/enable', owner)).status, 403);
  // Enabling an active account or an unknown account is 404.
  assert.equal((await post('/api/accounts/recorder@example.test/enable', manager)).status, 404);
  assert.equal((await post('/api/accounts/missing@example.test/enable', owner)).status, 404);
});

test('disable then enable round-trip restores the same recorder password (#144)', async () => {
  const manager = await login('manager@example.test', 'manager-password');
  assert.equal((await post('/api/accounts/recorder@example.test/disable', manager)).status, 204);
  const accounts = await listAccounts(manager);
  assert.equal(accounts.find(account => account.uid === 'recorder@example.test')?.status, 'disabled');
  const blocked = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'recorder@example.test', password: 'recorder-password' }),
  });
  assert.equal(blocked.status, 401);
  assert.equal((await post('/api/accounts/recorder@example.test/disable', manager)).status, 404);
  assert.equal((await post('/api/accounts/recorder@example.test/enable', manager)).status, 204);
  await login('recorder@example.test', 'recorder-password');
});

test('owner reset-key displaces the manager identity; login untouched; idempotent (#144)', async () => {
  const manager = await login('manager@example.test', 'manager-password');
  const owner = await login('owner@example.test', 'owner-password');
  // Owner-only, managers only, never self, known account, identity exists.
  assert.equal((await post('/api/accounts/manager2@example.test/reset-key', manager)).status, 403);
  assert.equal((await post('/api/accounts/recorder@example.test/reset-key', owner)).status, 400);
  assert.equal((await post('/api/accounts/owner@example.test/reset-key', owner)).status, 403);
  assert.equal((await post('/api/accounts/missing@example.test/reset-key', owner)).status, 404);
  assert.equal((await post('/api/accounts/manager3@example.test/reset-key', owner)).status, 409);

  const created = await post('/api/accounts/manager2@example.test/reset-key', owner);
  assert.equal(created.status, 201);
  const createdBody = await created.json() as { reset: { id: string; firebaseUid: string; status: string; displacedManagerIdentityId: string } };
  assert.equal(createdBody.reset.status, 'awaiting-new-identity');
  assert.equal(createdBody.reset.displacedManagerIdentityId, 'manager2-identity-1');
  const displaced = identities.find(item => item.id === 'manager2-identity-1');
  assert.equal(displaced?.status, 'displaced');
  assert.equal(displaced?.encrypted_private_key, '');
  // Login account untouched: still active and the same password signs in.
  assert.equal(users.get('manager2@example.test')?.active, true);
  await login('manager2@example.test', 'manager2-password');
  // Status is readable by the manager themselves and the owner only.
  const manager2 = await login('manager2@example.test', 'manager2-password');
  const ownStatus = await fetch(`${baseUrl}/api/accounts/manager2@example.test/reset-key`, { headers: authHeaders(manager2) });
  assert.equal(ownStatus.status, 200);
  assert.equal(((await ownStatus.json()) as { reset: { status: string } }).reset.status, 'awaiting-new-identity');
  assert.equal((await fetch(`${baseUrl}/api/accounts/manager2@example.test/reset-key`, { headers: authHeaders(manager) })).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/accounts/manager2@example.test/reset-key`, { headers: authHeaders(owner) })).status, 200);
  // Repeating the request is idempotent and audits once.
  const repeated = await post('/api/accounts/manager2@example.test/reset-key', owner);
  assert.equal(repeated.status, 200);
  assert.equal(((await repeated.json()) as { reset: { id: string } }).reset.id, createdBody.reset.id);
  assert.equal(events.filter(event => event.action === 'manager.key-reset-requested').length, 1);
  assert.ok(events.some(event => event.action === 'manager.key-reset-requested' && event.target === 'manager2@example.test'));
});

test('delete removes auth and row (retiring a manager identity) but retains sessions (#144)', async () => {
  const manager = await login('manager@example.test', 'manager-password');
  const owner = await login('owner@example.test', 'owner-password');
  // Typed confirmation must match the target email when supplied.
  const wrongConfirm = await del('/api/accounts/recorder@example.test', manager, { confirmEmail: 'wrong@example.test' });
  assert.equal(wrongConfirm.status, 400);
  assert.ok(users.has('recorder@example.test'));
  // Matrix: manager -> manager/owner/self refused; owner -> self refused.
  assert.equal((await del('/api/accounts/manager3@example.test', manager, { confirmEmail: 'manager3@example.test' })).status, 403);
  assert.equal((await del('/api/accounts/owner@example.test', manager, { confirmEmail: 'owner@example.test' })).status, 403);
  assert.equal((await del('/api/accounts/manager@example.test', manager, { confirmEmail: 'manager@example.test' })).status, 403);
  assert.equal((await del('/api/accounts/owner@example.test', owner, { confirmEmail: 'owner@example.test' })).status, 403);
  assert.equal((await del('/api/accounts/missing@example.test', owner, { confirmEmail: 'missing@example.test' })).status, 404);

  // Recorder delete by a manager: row + auth gone, sessions retained.
  assert.equal((await del('/api/accounts/recorder@example.test', manager, { confirmEmail: 'recorder@example.test' })).status, 204);
  assert.equal(users.has('recorder@example.test'), false);
  assert.equal(retainedSessions.get('11111111-2222-4333-8444-555555555555')?.account_uid, 'recorder@example.test');
  assert.ok(!queries.some(sql => sql.includes('DELETE FROM sessions')));
  const deletedLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'recorder@example.test', password: 'recorder-password' }),
  });
  assert.equal(deletedLogin.status, 401);
  const afterRecorder = await listAccounts(owner);
  assert.ok(!afterRecorder.some(account => account.uid === 'recorder@example.test'));

  // Manager delete by the owner retires the crypto identity.
  assert.equal((await del('/api/accounts/manager@example.test', owner, { confirmEmail: 'manager@example.test' })).status, 204);
  const retired = identities.find(item => item.id === 'manager-identity-1');
  assert.equal(retired?.status, 'retired');
  assert.equal(retired?.encrypted_private_key, '');
  assert.ok(events.some(event => event.action === 'account.deleted' && event.target === 'manager@example.test' && event.outcome === 'success'));
  assert.ok(events.some(event => event.action === 'account.disabled' && event.outcome === 'success'));
  assert.ok(events.some(event => event.action === 'account.enabled' && event.outcome === 'success'));
});
