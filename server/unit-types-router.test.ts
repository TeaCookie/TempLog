import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Server } from 'node:http';
import express from 'express';
import type { RequestHandler } from 'express';
import { createUnitTypesRouter } from './unit-types/router.js';

process.env.NODE_ENV = 'test';

// Focused router test with an in-memory pool. The manager gate is stubbed
// at the same contract requireManager enforces in app.ts (manager role
// passes with authUser set; recorder gets 403; no credential gets 401) —
// the real middleware itself is covered by the sessions/auth suites.
type Stored = { envelope: unknown; revision: number; updated_at: Date; updated_by: string | null };
let stored: Stored | null = null;

const pool = {
  async query(sql: string, values: unknown[] = []) {
    if (sql.includes('CREATE TABLE')) return { rows: [], rowCount: 0 };
    if (sql.includes('SELECT envelope, revision, updated_at FROM unit_types_config')) {
      return { rows: stored ? [{ envelope: stored.envelope, revision: stored.revision, updated_at: stored.updated_at }] : [], rowCount: stored ? 1 : 0 };
    }
    if (sql.includes('SELECT revision FROM unit_types_config')) {
      return { rows: stored ? [{ revision: stored.revision }] : [], rowCount: stored ? 1 : 0 };
    }
    if (sql.includes('INSERT INTO unit_types_config')) {
      const [envelopeJson, revision, updatedBy] = values as [string, number, string | null];
      stored = { envelope: JSON.parse(envelopeJson) as unknown, revision, updated_by: updatedBy, updated_at: new Date() };
      return { rows: [{ envelope: stored.envelope, revision: stored.revision, updated_at: stored.updated_at }], rowCount: 1 };
    }
    throw new Error(`Unexpected SQL in unit-types test pool: ${sql}`);
  },
} as never;

const requireManagerStub: RequestHandler = (request, response, next) => {
  const role = request.get('x-test-role');
  if (!role) { response.status(401).json({ error: 'Sign-in is required' }); return; }
  if (role !== 'manager') { response.status(403).json({ error: 'Manager access is required' }); return; }
  request.authUser = { uid: 'manager-uid-1', email: 'manager@example.com', role: 'manager' } as never;
  next();
};

let server: Server;
let baseUrl = '';

before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/unit-types-config', createUnitTypesRouter(pool, requireManagerStub));
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

// Structurally valid v2 envelope (fixed sizes). The server cannot inspect
// the payload, so opaque filler is exactly what it must accept.
function validEnvelope(marker = 'A') {
  return {
    version: 2,
    iv: marker.repeat(16),
    ciphertext: marker.repeat(87_403),
    wraps: [{ managerIdentityId: 'manager-1', keyId: 'A'.repeat(64), wrappedKey: 'B'.repeat(342) }],
  };
}

async function call(method: string, body?: unknown, role?: string) {
  const response = await fetch(`${baseUrl}/api/unit-types-config`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(role ? { 'x-test-role': role } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, headers: response.headers, body: await response.json().catch(() => null) as Record<string, unknown> | null };
}

test('manager saves and loads an opaque encrypted config with revision checks (#29)', async () => {
  const empty = await call('GET', undefined, 'manager');
  assert.equal(empty.status, 200);
  assert.equal(empty.headers.get('cache-control'), 'no-store');
  assert.deepEqual(empty.body, { envelope: null, revision: 0, updatedAt: null });

  const envelope = validEnvelope();
  const saved = await call('PUT', { envelope, expectedRevision: 0 }, 'manager');
  assert.equal(saved.status, 200);
  assert.equal(saved.body?.revision, 1);
  assert.equal(typeof saved.body?.updatedAt, 'string');

  const loaded = await call('GET', undefined, 'manager');
  assert.equal(loaded.status, 200);
  assert.equal(loaded.body?.revision, 1);
  assert.deepEqual(loaded.body?.envelope, envelope);

  // Stale revision cannot overwrite: the other device must reload first.
  const stale = await call('PUT', { envelope: validEnvelope('C'), expectedRevision: 0 }, 'manager');
  assert.equal(stale.status, 409);
  assert.equal(stale.body?.currentRevision, 1);
  assert.deepEqual((await call('GET', undefined, 'manager')).body?.envelope, envelope);

  const updated = await call('PUT', { envelope: validEnvelope('C'), expectedRevision: 1 }, 'manager');
  assert.equal(updated.status, 200);
  assert.equal(updated.body?.revision, 2);
});

test('recorders and anonymous callers cannot read or write unit types (#29)', async () => {
  const recorderGet = await call('GET', undefined, 'recorder');
  assert.equal(recorderGet.status, 403);
  const recorderPut = await call('PUT', { envelope: validEnvelope(), expectedRevision: 2 }, 'recorder');
  assert.equal(recorderPut.status, 403);
  const anonGet = await call('GET');
  assert.equal(anonGet.status, 401);
  const anonPut = await call('PUT', { envelope: validEnvelope(), expectedRevision: 2 });
  assert.equal(anonPut.status, 401);
});

test('plaintext shapes and malformed envelopes are rejected before storage (#29)', async () => {
  const beforePut = (await call('GET', undefined, 'manager')).body;
  const cases: Array<[string, unknown]> = [
    ['plaintext types/limits body', { types: [{ id: 'freezer', name: 'Freezer', limits: { temp: { min: -25, max: -18 } } }], doorTypes: { door1: 'freezer' }, expectedRevision: 2 }],
    ['extra top-level field', { envelope: validEnvelope(), expectedRevision: 2, limits: { temp: { min: -25, max: -18 } } }],
    ['envelope with extra key', { envelope: { ...validEnvelope(), types: [] }, expectedRevision: 2 }],
    ['short ciphertext', { envelope: { ...validEnvelope(), ciphertext: 'AAAA' }, expectedRevision: 2 }],
    ['v1 envelope', { envelope: { version: 1, wrappedKey: 'B'.repeat(342), iv: 'A'.repeat(16), ciphertext: 'A'.repeat(87_403) }, expectedRevision: 2 }],
    ['no wraps', { envelope: { ...validEnvelope(), wraps: [] }, expectedRevision: 2 }],
    ['missing expectedRevision', { envelope: validEnvelope() }],
    ['string expectedRevision', { envelope: validEnvelope(), expectedRevision: '2' }],
  ];
  for (const [label, body] of cases) {
    const result = await call('PUT', body, 'manager');
    assert.equal(result.status, 400, `${label} should be 400, got ${result.status}: ${JSON.stringify(result.body)}`);
  }
  const afterPut = (await call('GET', undefined, 'manager')).body;
  assert.deepEqual(afterPut, beforePut);
});
