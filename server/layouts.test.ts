import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { createApp } from './app.js';
import { createFakeAuthService } from './auth.js';

process.env.NODE_ENV = 'test';

type FakeLayoutRow = {
  id: string; layout_version: number; created_by_uid: string;
  wrapped_key: string | null; iv: string | null; ciphertext: string | null;
  envelope_version: number; key_wraps: unknown;
  created_at: Date; updated_at: Date;
};

const layouts: FakeLayoutRow[] = [];
const roles = new Map<string, string>();
const recorderStamps = new Map<string, number>();

const database = {
  async query(sql: string, values: unknown[] = []) {
    if (
      sql.includes('CREATE TABLE') || sql.includes('ALTER TABLE') ||
      sql.includes('CREATE INDEX') || sql.includes('CREATE UNIQUE INDEX') || sql.includes('DO $$')
    ) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('INSERT INTO security_events')) {
      return { rows: [{ id: 'evt' }], rowCount: 1 };
    }
    if (sql.includes('COUNT(*)') && sql.includes('FROM security_events')) {
      return { rows: [{ count: 0, oldest: null }], rowCount: 1 };
    }
    if (sql.includes('security_events') || sql.includes('device_registrations')) {
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM admin_key_vault')) return { rows: [], rowCount: 0 };
    if (sql.includes('active_recorder_auth_time') && sql.includes('UPDATE app_users')) {
      recorderStamps.set(String(values[0]), Number(values[1]));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO app_users')) {
      roles.set(String(values[0]), String(values[2]));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('SELECT role') && sql.includes('FROM app_users')) {
      const role = roles.get(String(values[0]));
      return role
        ? { rows: [{ role, is_owner: false, active_recorder_auth_time: recorderStamps.get(String(values[0])) ?? null }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (sql.includes('INSERT INTO encrypted_layouts')) {
      const [id, createdByUid, wrappedKey, iv, ciphertext, envelopeVersion, keyWraps] =
        values as [string, string, string | null, string, string, number, string | null];
      const row: FakeLayoutRow = {
        id, layout_version: layouts.length + 1, created_by_uid: createdByUid,
        wrapped_key: wrappedKey, iv, ciphertext,
        envelope_version: envelopeVersion,
        key_wraps: keyWraps ? JSON.parse(keyWraps) as unknown : null,
        created_at: new Date(), updated_at: new Date(),
      };
      layouts.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('FROM encrypted_layouts')) {
      const rows = [...layouts].sort((a, b) => a.layout_version - b.layout_version);
      return { rows, rowCount: rows.length };
    }
    throw new Error(`Unexpected test query: ${sql}`);
  },
  async connect() {
    return {
      async query(sql: string, values: unknown[] = []) {
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
        return database.query(sql, values);
      },
      release() { /* no-op */ },
    };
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
});
after(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); });

async function login(email: string, password: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
  });
  assert.equal(response.status, 200);
  return (await response.json() as { token: string }).token;
}

const envelopeV2 = (character: string) => ({
  version: 2,
  iv: 'I'.repeat(16),
  ciphertext: character.repeat(87_403),
  wraps: [
    { managerIdentityId: 'manager-a', keyId: 'A'.repeat(64), wrappedKey: 'W'.repeat(342) },
    { managerIdentityId: 'manager-b', keyId: 'B'.repeat(64), wrappedKey: 'W'.repeat(342) },
  ],
});
const envelopeV1 = (character: string) => ({
  version: 1,
  wrappedKey: 'W'.repeat(342),
  iv: 'I'.repeat(16),
  ciphertext: character.repeat(87_403),
});

async function postLayout(token: string, envelope: unknown, path = '/api/layouts') {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ envelope }),
  });
}

test('managers save immutable layout versions; recorders and anonymous users never reach them', async () => {
  const managerToken = await login('manager@example.test', 'manager-password');
  const recorderToken = await login('recorder@example.test', 'recorder-password');

  // Recorders and anonymous callers cannot list or save layouts.
  assert.equal((await fetch(`${baseUrl}/api/layouts`, { headers: { Authorization: `Bearer ${recorderToken}` } })).status, 403);
  assert.equal((await postLayout(recorderToken, envelopeV2('A'))).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/layouts`)).status, 401);
  assert.equal((await postLayout(recorderToken, envelopeV2('A'), '/api/readings/layouts')).status, 403);
  assert.equal(layouts.length, 0);

  const first = await postLayout(managerToken, envelopeV2('A'));
  assert.equal(first.status, 201);
  const firstBody = await first.json() as {
    ack: string; id: string; layoutVersion: number;
    layout: { id: string; layoutVersion: number; envelope: { version: number; wraps: unknown[] } };
  };
  assert.equal(firstBody.ack, 'layout-saved');
  assert.equal(firstBody.layoutVersion, 1);
  assert.equal(firstBody.layout.layoutVersion, 1);
  assert.equal(firstBody.layout.envelope.version, 2);
  assert.equal(firstBody.layout.envelope.wraps.length, 2);

  const second = await postLayout(managerToken, envelopeV1('B'));
  assert.equal(second.status, 201);
  const secondBody = await second.json() as { layoutVersion: number; layout: { envelope: { version: number } } };
  assert.equal(secondBody.layoutVersion, 2);
  assert.equal(secondBody.layout.envelope.version, 1);

  // The store holds only opaque envelope fields, never layout plaintext columns.
  for (const row of layouts) {
    assert.equal(row.ciphertext?.length, 87_403);
    assert.equal(JSON.stringify(row).includes('unitTypeId'), false);
    assert.equal(JSON.stringify(row).includes('fromRow'), false);
  }

  const list = await fetch(`${baseUrl}/api/layouts`, { headers: { Authorization: `Bearer ${managerToken}` } });
  assert.equal(list.status, 200);
  const listed = (await list.json() as { layouts: Array<{ layoutVersion: number; envelope: { version: number } }> }).layouts;
  assert.deepEqual(listed.map(item => item.layoutVersion), [1, 2]);
  assert.deepEqual(listed.map(item => item.envelope.version), [2, 1]);

  // The readings-namespace alias serves the same manager-only store.
  const alias = await fetch(`${baseUrl}/api/readings/layouts`, { headers: { Authorization: `Bearer ${managerToken}` } });
  assert.equal(alias.status, 200);
  assert.equal(((await alias.json()) as { layouts: unknown[] }).layouts.length, 2);
});

test('managerIdentityId filter returns only that manager wrap for v2 layouts', async () => {
  const managerToken = await login('manager@example.test', 'manager-password');
  const response = await fetch(`${baseUrl}/api/layouts?managerIdentityId=manager-b`, {
    headers: { Authorization: `Bearer ${managerToken}` },
  });
  assert.equal(response.status, 200);
  const listed = (await response.json() as {
    layouts: Array<{ envelope: { version: number; wraps?: Array<{ managerIdentityId: string }> } }>;
  }).layouts;
  const v2 = listed.find(item => item.envelope.version === 2)!;
  assert.deepEqual(v2.envelope.wraps?.map(wrap => wrap.managerIdentityId), ['manager-b']);
  // Legacy v1 rows keep their single wrap regardless of the filter.
  const v1 = listed.find(item => item.envelope.version === 1)!;
  assert.ok(v1);
});

test('malformed layout envelopes are rejected without storing anything', async () => {
  const managerToken = await login('manager@example.test', 'manager-password');
  const before = layouts.length;
  const invalid: Array<[string, unknown]> = [
    ['short ciphertext', { ...envelopeV2('A'), ciphertext: 'short' }],
    ['short iv', { ...envelopeV2('A'), iv: 'short' }],
    ['v1 short wrapped key', { ...envelopeV1('A'), wrappedKey: 'short' }],
    ['v2 no wraps', { version: 2, iv: 'I'.repeat(16), ciphertext: 'A'.repeat(87_403), wraps: [] }],
    ['v2 duplicate manager', {
      version: 2, iv: 'I'.repeat(16), ciphertext: 'A'.repeat(87_403),
      wraps: [envelopeV2('A').wraps[0], envelopeV2('A').wraps[0]],
    }],
    ['v2 bad keyId', {
      version: 2, iv: 'I'.repeat(16), ciphertext: 'A'.repeat(87_403),
      wraps: [{ managerIdentityId: 'manager-a', keyId: 'not-hex', wrappedKey: 'W'.repeat(342) }],
    }],
    ['unknown version', { ...envelopeV2('A'), version: 3 }],
    ['missing envelope', undefined],
  ];
  for (const [name, envelope] of invalid) {
    const response = await postLayout(managerToken, envelope);
    assert.equal(response.status, 400, name);
    assert.equal((await response.json() as { code: string }).code, 'invalid-layout-envelope', name);
  }
  assert.equal(layouts.length, before);
});
