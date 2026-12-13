import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { buildNewUploadPayload, createPushRouter, notifyManagerNewUpload } from './push/router.js';
import { createSessionsRouter } from './sessions/router.js';
import type { PushSubscription } from './push/router.js';

const SESSION_ID = '11111111-2222-4333-8444-555555555555';
const subscription: PushSubscription = {
  endpoint: 'https://push.example/sub-1',
  keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
};

async function withServer(app: express.Express, run: (base: string) => Promise<void>): Promise<void> {
  const server: Server = await new Promise((resolve) => {
    const started = app.listen(0, '127.0.0.1', () => resolve(started));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('new-upload payload is a distinct generic event carrying no values', () => {
  const payload = buildNewUploadPayload(SESSION_ID);
  assert.deepEqual(payload, {
    event: 'new-upload',
    sessionId: SESSION_ID,
    title: 'TempLog',
    body: 'A new session arrived.',
    url: '/',
  });
  assert.deepEqual(Object.keys(payload).sort(), ['body', 'event', 'sessionId', 'title', 'url']);
});

test('notifyManagerNewUpload sends the generic payload only to manager devices', async () => {
  const queries: string[] = [];
  const sent: Array<{ subscription: PushSubscription; payload: string }> = [];
  const pool = {
    async query(sql: string) {
      queries.push(sql);
      return { rows: [{ endpoint: subscription.endpoint, subscription }], rowCount: 1 };
    },
  } as unknown as Pool;

  const result = await notifyManagerNewUpload(pool, SESSION_ID, {
    sendPush: async (rowSubscription, payload) => { sent.push({ subscription: rowSubscription, payload }); },
  });

  assert.deepEqual(result, { sent: 1, total: 1 });
  assert.match(queries[0], /FROM push_subscriptions ps/);
  assert.match(queries[0], /u\.role = 'manager' AND u\.active = TRUE/);
  assert.equal(sent.length, 1);
  const payload = JSON.parse(sent[0].payload) as Record<string, unknown>;
  assert.equal(payload.event, 'new-upload');
  assert.equal(payload.body, 'A new session arrived.');
  assert.equal(payload.sessionId, SESSION_ID);
});

test('notifyManagerNewUpload without push configuration sends nothing and does not fail', async () => {
  const saved = { ...process.env };
  delete process.env.VAPID_SUBJECT;
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  try {
    const pool = {
      async query() { throw new Error('must not be queried'); },
    } as unknown as Pool;
    assert.deepEqual(await notifyManagerNewUpload(pool, SESSION_ID), { sent: 0, total: 0, skipped: 'push-not-configured' });
  } finally {
    process.env = saved;
  }
});

test('notifyManagerNewUpload is best effort: a 410 deletes the subscription and a send error never throws', async () => {
  const deleted: string[] = [];
  const pool = {
    async query(sql: string, values: unknown[] = []) {
      if (sql.includes('DELETE FROM push_subscriptions')) { deleted.push(String(values[0])); return { rows: [], rowCount: 1 }; }
      return { rows: [{ endpoint: subscription.endpoint, subscription }], rowCount: 1 };
    },
  } as unknown as Pool;
  const gone = Object.assign(new Error('gone'), { statusCode: 410 });

  const result = await notifyManagerNewUpload(pool, SESSION_ID, {
    sendPush: async () => { throw gone; },
  });

  assert.deepEqual(result, { sent: 0, total: 1 });
  assert.deepEqual(deleted, [subscription.endpoint]);
});

type BundleState = {
  subscriptions: Map<string, { owner_uid: string | null; background_opt_in: boolean }>;
  users: Map<string, { role: string; active: boolean }>;
  sessions: Map<string, Record<string, unknown>>;
};

function bundlePool(state: BundleState): Pool {
  return {
    async query(sql: string, values: unknown[] = []) {
      if (sql.includes('SELECT owner_uid, background_opt_in FROM push_subscriptions')) {
        const row = state.subscriptions.get(String(values[0]));
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (sql.includes('SELECT role, active FROM app_users')) {
        const row = state.users.get(String(values[0]));
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (sql.includes('snapshot_version FROM sessions')) {
        const row = state.sessions.get(String(values[0]));
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Pool;
}

const wrap = { managerIdentityId: 'manager-1', keyId: 'A'.repeat(64), wrappedKey: 'W'.repeat(342) };

function bundleState(overrides: Partial<BundleState> = {}): BundleState {
  return {
    subscriptions: new Map([[subscription.endpoint, { owner_uid: 'manager-1', background_opt_in: true }]]),
    users: new Map([['manager-1', { role: 'manager', active: true }]]),
    sessions: new Map([[SESSION_ID, {
      iv: 'I'.repeat(16), ciphertext: 'C'.repeat(87403), wrapped_key: null,
      envelope_version: 2, key_wraps: [wrap], snapshot_version: 3,
    }]]),
    ...overrides,
  };
}

async function postBundle(base: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${base}/api/push/background-bundle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() as Record<string, unknown> };
}

test('background-bundle serves the opaque v2 envelope verbatim to an opted-in manager device', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/push', createPushRouter(bundlePool(bundleState())));
  await withServer(app, async (base) => {
    const result = await postBundle(base, { endpoint: subscription.endpoint, sessionId: SESSION_ID });
    assert.equal(result.status, 200);
    assert.equal(result.json.sessionId, SESSION_ID);
    assert.equal(result.json.snapshotVersion, 3);
    assert.deepEqual(result.json.envelope, {
      version: 2, iv: 'I'.repeat(16), ciphertext: 'C'.repeat(87403), wraps: [wrap],
    });
  });
});

test('background-bundle serves a v1 envelope with its single wrap', async () => {
  const state = bundleState();
  state.sessions.set(SESSION_ID, {
    iv: 'I'.repeat(16), ciphertext: 'C'.repeat(87403), wrapped_key: 'W'.repeat(342),
    envelope_version: 1, key_wraps: null, snapshot_version: 1,
  });
  const app = express();
  app.use(express.json());
  app.use('/api/push', createPushRouter(bundlePool(state)));
  await withServer(app, async (base) => {
    const result = await postBundle(base, { endpoint: subscription.endpoint, sessionId: SESSION_ID });
    assert.equal(result.status, 200);
    assert.deepEqual(result.json.envelope, {
      version: 1, iv: 'I'.repeat(16), ciphertext: 'C'.repeat(87403), wrappedKey: 'W'.repeat(342),
    });
  });
});

test('background-bundle refuses non-opted-in, non-manager, unknown-session, and malformed requests', async () => {
  const cases: Array<{ name: string; state: BundleState; body: unknown; status: number }> = [];
  const notOptedIn = bundleState();
  notOptedIn.subscriptions.set(subscription.endpoint, { owner_uid: 'manager-1', background_opt_in: false });
  cases.push({ name: 'not opted in', state: notOptedIn, body: { endpoint: subscription.endpoint, sessionId: SESSION_ID }, status: 403 });

  const recorder = bundleState();
  recorder.users.set('manager-1', { role: 'recorder', active: true });
  cases.push({ name: 'recorder owner', state: recorder, body: { endpoint: subscription.endpoint, sessionId: SESSION_ID }, status: 403 });

  cases.push({ name: 'unknown session', state: bundleState(), body: { endpoint: subscription.endpoint, sessionId: '99999999-8888-4777-8666-555555555555' }, status: 404 });
  cases.push({ name: 'malformed session id', state: bundleState(), body: { endpoint: subscription.endpoint, sessionId: 'nope' }, status: 400 });
  cases.push({ name: 'missing endpoint', state: bundleState(), body: { sessionId: SESSION_ID }, status: 400 });

  for (const entry of cases) {
    const app = express();
    app.use(express.json());
    app.use('/api/push', createPushRouter(bundlePool(entry.state)));
    await withServer(app, async (base) => {
      const result = await postBundle(base, entry.body);
      assert.equal(result.status, entry.status, entry.name);
    });
  }
});

type FakeSessionRow = {
  id: string; account_uid: string; device_id: string | null; hour_slot: string;
  recording_status: string; sync_status: string; snapshot_version: number;
  finalized_at: Date | null; finalization_reason: string | null; sync_completed_at: Date | null;
  wrapped_key: string | null; iv: string | null; ciphertext: string | null;
  envelope_version: number; key_wraps: unknown; uploaded_at: Date; updated_at: Date;
};

function sessionArrivalHarness(onSessionArrival: (sessionId: string) => void | Promise<void>) {
  const rows = new Map<string, FakeSessionRow>();
  const pool = {
    async query(sql: string, values: unknown[] = []) {
      if (sql.includes('/* draft */')) {
        const [id, , wrappedKey, iv, ciphertext, snapshotVersion] = values as [string, string, string | null, string, string, number];
        const row = rows.get(id);
        if (!row || snapshotVersion <= row.snapshot_version) return { rows: [], rowCount: 0 };
        row.wrapped_key = wrappedKey;
        row.iv = iv;
        row.ciphertext = ciphertext;
        row.snapshot_version = snapshotVersion;
        return { rows: [{ ...row }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO sessions')) {
        const [id, accountUid, deviceId, hourSlot] = values as [string, string, string | null, string];
        const slot = new Date(hourSlot);
        const row: FakeSessionRow = {
          id, account_uid: accountUid, device_id: deviceId, hour_slot: hourSlot,
          recording_status: 'draft', sync_status: 'pending', snapshot_version: 0,
          finalized_at: null, finalization_reason: null, sync_completed_at: null,
          wrapped_key: null, iv: null, ciphertext: null,
          envelope_version: 1, key_wraps: null, uploaded_at: slot, updated_at: slot,
        };
        rows.set(id, row);
        return { rows: [{ ...row }], rowCount: 1 };
      }
      if (sql.includes('FROM sessions') && sql.includes('WHERE id = $1')) {
        const row = rows.get(String(values[0]));
        return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Pool;

  const asUser = (uid: string): express.RequestHandler => (request, _response, next) => {
    request.authUser = { uid, email: `${uid}@example.com`, role: uid === 'recorder-1' ? 'recorder' : 'manager' } as never;
    next();
  };
  const app = express();
  app.use(express.json());
  app.use('/api/sessions', createSessionsRouter(
    pool,
    asUser('manager-1'),
    asUser('recorder-1'),
    () => new Date('2026-12-07T12:34:56.000Z'),
    { onSessionArrival },
  ));
  return { app, rows };
}

async function putDraft(base: string, id: string, snapshotVersion: number, fill: string): Promise<number> {
  const response = await fetch(`${base}/api/sessions/${id}/draft`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      snapshotVersion,
      ciphertext: fill.repeat(87403),
      iv: 'A'.repeat(16),
    }),
  });
  return response.status;
}

test('sessions router fires onSessionArrival once, on the first snapshot only', async () => {
  const arrivals: string[] = [];
  const { app } = sessionArrivalHarness((id) => { arrivals.push(id); });
  await withServer(app, async (base) => {
    const created = await fetch(`${base}/api/sessions/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(created.status, 201);
    const { id } = await created.json() as { id: string };

    assert.equal(await putDraft(base, id, 1, 'A'), 200);
    assert.deepEqual(arrivals, [id]);

    assert.equal(await putDraft(base, id, 2, 'B'), 200);
    assert.deepEqual(arrivals, [id]);
  });
});

test('sessions router still accepts the draft when the arrival callback fails', async () => {
  const { app } = sessionArrivalHarness(() => { throw new Error('push down'); });
  await withServer(app, async (base) => {
    const created = await fetch(`${base}/api/sessions/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(created.status, 201);
    const { id } = await created.json() as { id: string };
    assert.equal(await putDraft(base, id, 1, 'A'), 200);
  });
});
