// Issue #144 mock harness: the recovered-manager flow end to end without
// Docker or Firebase. A session encrypted for owner + second manager
// keeps its wraps when the owner resets the second manager's lost key;
// the second manager publishes a fresh identity; the owner runs the
// automatic 'reset-key' rewrap (runRewrapOperation through a RewrapApi
// adapter backed by the real server functions over an in-memory store) —
// including a session recorded during the gap — the recovered manager
// verifies their own wraps, the owner commits, and the new key decrypts
// the retained history while the dead key cannot.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  commitRewrapOperation,
  createManagerIdentity,
  getCurrentIdentityForUser,
  getLatestKeyResetForUser,
  getRewrapOperation,
  listStagedWrapsForManager,
  prepareRewrapOperation,
  recordRewrapVerification,
  requestManagerKeyReset,
  setExpectedKeyHashes,
  uploadRewrapWraps,
  type KeyEnvelope,
} from './manager-identities.js';
import {
  decryptSession,
  encryptSession,
  getManagerKeyId,
  type EncryptedSessionV2,
  type SessionKeyRecipient,
} from '../src/readings/session-crypto.js';
import {
  runRewrapOperation,
  verifyOwnRewrapWraps,
  type RewrapApi,
} from '../src/readings/rewrap-client.js';

type AppUser = { email: string; role: string; active: boolean; isOwner: boolean };
type IdentityRow = Record<string, unknown>;
type OperationRow = Record<string, unknown>;
type SessionRow = { id: string; key_wraps: unknown; envelope_version: number; wrapped_key: string | null };

const SESSION_1 = '11111111-2222-4333-8444-555555555555';
const SESSION_2 = '11111111-2222-4333-8444-555555555556';

/** In-memory store mirroring the SQL the real reset/rewrap functions issue. */
function fakeStore() {
  const appUsers = new Map<string, AppUser>([
    ['owner-uid', { email: 'owner@example.test', role: 'manager', active: true, isOwner: true }],
    ['second-uid', { email: 'second@example.test', role: 'manager', active: true, isOwner: false }],
  ]);
  let identities: IdentityRow[] = [];
  let resets: Array<Record<string, unknown>> = [];
  const operations = new Map<string, OperationRow>();
  let staged: Array<Record<string, string>> = [];
  let verifications: Array<Record<string, string>> = [];
  const events: Array<Record<string, unknown>> = [];
  const sessions = new Map<string, SessionRow>([
    [SESSION_1, { id: SESSION_1, key_wraps: null, envelope_version: 1, wrapped_key: 'legacy-seed-1' }],
    [SESSION_2, { id: SESSION_2, key_wraps: null, envelope_version: 1, wrapped_key: 'legacy-seed-2' }],
  ]);
  let snapshot: string | null = null;

  function takeSnapshot(): string {
    return JSON.stringify({
      identities, resets, staged, verifications,
      operations: [...operations.entries()], sessions: [...sessions.entries()],
      appUsers: [...appUsers.entries()], events,
    });
  }
  function restoreSnapshot(value: string): void {
    const state = JSON.parse(value) as {
      identities: IdentityRow[]; resets: Array<Record<string, unknown>>; staged: Array<Record<string, string>>; verifications: Array<Record<string, string>>;
      operations: Array<[string, OperationRow]>; sessions: Array<[string, SessionRow]>;
      appUsers: Array<[string, AppUser]>; events: Array<Record<string, unknown>>;
    };
    identities = state.identities;
    resets = state.resets ?? [];
    staged = state.staged;
    verifications = state.verifications;
    operations.clear();
    for (const [key, row] of state.operations) operations.set(key, row);
    sessions.clear();
    for (const [key, row] of state.sessions) sessions.set(key, row);
    appUsers.clear();
    for (const [key, row] of state.appUsers) appUsers.set(key, row);
    events.length = 0;
    events.push(...state.events);
  }

  async function handle(sql: string, values: unknown[] = []): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number }> {
    if (sql.startsWith('CREATE') || sql.startsWith('ALTER')) return { rows: [], rowCount: 0 };
    if (sql.includes('INSERT INTO security_events')) {
      const [actor_uid, target, action, outcome, operation_id] = values as string[];
      const id = crypto.randomUUID();
      events.push({ id, actor_uid, target, action, outcome, operation_id, created_at: new Date() });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (sql.includes('SELECT is_owner FROM app_users')) {
      const user = appUsers.get(String(values[0]));
      const valid = user?.active && user.role === 'manager';
      return { rows: valid ? [{ is_owner: user.isOwner }] : [], rowCount: valid ? 1 : 0 };
    }
    if (sql.includes('SELECT firebase_uid, email, role, is_owner, active FROM app_users')) {
      const user = appUsers.get(String(values[0]));
      if (!user) return { rows: [], rowCount: 0 };
      return { rows: [{ firebase_uid: values[0], email: user.email, role: user.role, is_owner: user.isOwner, active: user.active }], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO manager_identities')) {
      const [id, firebase_uid, public_key_pem, key_id, is_owner, encrypted, salt, iv, kdf, rEnc, rSalt, rIv, rKdf] = values;
      const row: IdentityRow = {
        id, firebase_uid, public_key_pem, key_id, is_owner, status: 'current',
        encrypted_private_key: encrypted, salt, iv, kdf_iterations: kdf,
        recovery_encrypted_private_key: rEnc, recovery_salt: rSalt, recovery_iv: rIv, recovery_kdf_iterations: rKdf,
        created_at: new Date(), retired_at: null,
      };
      identities.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes("SET status = 'displaced'")) {
      const row = identities.find(item => item.id === values[0] && item.status === 'current');
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'displaced';
      row.retired_at = new Date();
      row.encrypted_private_key = '';
      row.salt = '';
      row.iv = '';
      row.recovery_encrypted_private_key = '';
      row.recovery_salt = '';
      row.recovery_iv = '';
      return { rows: [{ id: row.id }], rowCount: 1 };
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
      if (sql.includes("SET status = 'completed'")) {
        const row = resets.find(item => item.id === values[0] && item.status === 'awaiting-rewrap');
        if (!row) return { rows: [], rowCount: 0 };
        row.status = 'completed';
        row.rewrap_operation_id = values[1];
        row.completed_at = new Date();
        row.updated_at = new Date();
        return { rows: [{ id: row.id }], rowCount: 1 };
      }
      if (sql.includes("SET status = 'awaiting-rewrap'")) {
        let count = 0;
        for (const row of resets) {
          if (row.firebase_uid === values[0] && row.status === 'awaiting-new-identity') {
            row.status = 'awaiting-rewrap';
            row.updated_at = new Date();
            count++;
          }
        }
        return { rows: [], rowCount: count };
      }
      if (sql.includes("status IN ('awaiting-new-identity', 'awaiting-rewrap')")) {
        const rows = resets.filter(row => row.firebase_uid === values[0] && row.status !== 'completed');
        return { rows: rows.slice(-1), rowCount: Math.min(rows.length, 1) };
      }
      if (sql.includes("WHERE status = 'awaiting-rewrap'")) {
        const rows = resets.filter(row => row.status === 'awaiting-rewrap');
        return { rows, rowCount: rows.length };
      }
      const mine = resets.filter(row => row.firebase_uid === values[0]);
      const row = mine[mine.length - 1];
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('FROM manager_identities WHERE firebase_uid')) {
      const current = identities.filter(row => row.firebase_uid === values[0] && row.status === 'current');
      const row = current[current.length - 1];
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('FROM manager_identities WHERE id')) {
      const row = identities.find(item => item.id === values[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes("FROM manager_identities WHERE status = 'current'")) {
      const rows = identities.filter(row => row.status === 'current');
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('INSERT INTO rewrap_operations')) {
      const [id, kind, initiated_by, targets, sessionIds, retire, hashes] = values;
      const row: OperationRow = {
        id, kind, state: 'prepared', initiated_by,
        target_manager_identity_ids: JSON.parse(String(targets)),
        session_ids: JSON.parse(String(sessionIds)),
        retire_manager_identity_id: retire,
        session_key_hashes: JSON.parse(String(hashes)),
        created_at: new Date(), committed_at: null,
      };
      operations.set(String(id), row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('FROM rewrap_operations WHERE id')) {
      const row = operations.get(String(values[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('UPDATE rewrap_operations SET session_key_hashes')) {
      const row = operations.get(String(values[1]));
      if (!row) return { rows: [], rowCount: 0 };
      row.session_key_hashes = JSON.parse(String(values[0]));
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('UPDATE rewrap_operations SET state')) {
      const row = operations.get(String(values[0]));
      if (!row) return { rows: [], rowCount: 0 };
      row.state = sql.includes("'wraps-uploaded'") ? 'wraps-uploaded' : sql.includes("'verified'") ? 'verified' : 'committed';
      if (row.state === 'committed') row.committed_at = new Date();
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO rewrap_staged_wraps')) {
      const [operation_id, session_id, manager_identity_id, key_id, wrapped_key] = values as string[];
      staged = staged.filter(row => !(row.operation_id === operation_id && row.session_id === session_id && row.manager_identity_id === manager_identity_id));
      staged.push({ operation_id, session_id, manager_identity_id, key_id, wrapped_key });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM rewrap_staged_wraps') && sql.includes('AND manager_identity_id')) {
      const rows = staged.filter(row => row.operation_id === values[0] && row.manager_identity_id === values[1]);
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('FROM rewrap_staged_wraps')) {
      const rows = staged.filter(row => row.operation_id === values[0]);
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('INSERT INTO rewrap_verifications')) {
      const [operation_id, session_id, manager_identity_id, key_hash, verified_by] = values as string[];
      verifications = verifications.filter(row => !(row.operation_id === operation_id && row.session_id === session_id && row.manager_identity_id === manager_identity_id));
      verifications.push({ operation_id, session_id, manager_identity_id, key_hash, verified_by });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM rewrap_verifications')) {
      const rows = verifications.filter(row => row.operation_id === values[0]);
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('UPDATE sessions SET key_wraps')) {
      const row = sessions.get(String(values[0]));
      if (!row) return { rows: [], rowCount: 0 };
      row.key_wraps = JSON.parse(String(values[1]));
      row.envelope_version = 2;
      row.wrapped_key = null;
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`Unexpected fake query: ${sql}`);
  }

  const database = { query: handle };
  const pool = {
    async connect() {
      return {
        async query(sql: string, values: unknown[] = []) {
          if (sql === 'BEGIN') { snapshot = takeSnapshot(); return { rows: [], rowCount: 0 }; }
          if (sql === 'COMMIT') { snapshot = null; return { rows: [], rowCount: 0 }; }
          if (sql === 'ROLLBACK') {
            if (snapshot) restoreSnapshot(snapshot);
            snapshot = null;
            return { rows: [], rowCount: 0 };
          }
          return handle(sql, values);
        },
        release() { snapshot = null; },
      };
    },
  };
  return { database, pool, sessions, events };
}

function pem(bytes: ArrayBuffer, label: string): string {
  const binary = String.fromCharCode(...new Uint8Array(bytes));
  const encoded = btoa(binary).match(/.{1,64}/g)!.join('\n');
  return `-----BEGIN ${label}-----\n${encoded}\n-----END ${label}-----`;
}

async function makeManagerKeys() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['encrypt', 'decrypt'],
  );
  const publicKeyPem = pem(await crypto.subtle.exportKey('spki', pair.publicKey), 'PUBLIC KEY');
  return {
    publicKeyPem,
    privateKeyPem: pem(await crypto.subtle.exportKey('pkcs8', pair.privateKey), 'PRIVATE KEY'),
    keyId: await getManagerKeyId(publicKeyPem),
  };
}

const envelope = (character: string): KeyEnvelope => ({
  encryptedPrivateKey: character.repeat(1600),
  salt: character.repeat(22),
  iv: character.repeat(16),
  kdfIterations: 600_000,
});

/** RewrapApi adapter: routes like server/readings/router.ts, acting as `actorUid`. */
class MockRewrapApi implements RewrapApi {
  actorUid = 'owner-uid';
  constructor(private store: ReturnType<typeof fakeStore>) {}

  async request<T>(path: string, init?: RequestInit): Promise<T> {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    const { database, pool } = this.store;
    const actor = this.actorUid;
    if (method === 'POST' && path === '/api/readings/rewrap/operations') {
      const operation = await prepareRewrapOperation(database, actor, {
        kind: body!.kind,
        targetManagerIdentityIds: body!.targetManagerIdentityIds,
        sessionIds: body!.sessionIds,
        retireManagerIdentityId: body!.retireManagerIdentityId,
        expectedKeyHashes: body!.expectedKeyHashes,
      });
      return operation as T;
    }
    const match = path.match(/^\/api\/readings\/rewrap\/operations\/([^/]+)(?:\/(wraps|key-hashes|verify|commit))?(\?.*)?$/);
    if (!match) throw new Error(`Unexpected mock rewrap path: ${path}`);
    const [, operationId, action, query] = match;
    if (method === 'GET' && !action) return (await getRewrapOperation(database, operationId)) as T;
    if (method === 'PUT' && action === 'key-hashes') {
      return (await setExpectedKeyHashes(database, actor, operationId, body!.expectedKeyHashes)) as T;
    }
    if (method === 'PUT' && action === 'wraps') {
      return (await uploadRewrapWraps(database, actor, operationId, body!.wraps)) as T;
    }
    if (method === 'GET' && action === 'wraps') {
      const managerIdentityId = decodeURIComponent(query!.split('managerIdentityId=')[1]);
      return { wraps: await listStagedWrapsForManager(database, operationId, managerIdentityId) } as T;
    }
    if (method === 'POST' && action === 'verify') {
      return (await recordRewrapVerification(database, actor, operationId, {
        sessionId: body!.sessionId,
        managerIdentityId: body!.managerIdentityId,
        keyHash: body!.keyHash,
      })) as T;
    }
    if (method === 'POST' && action === 'commit') {
      const committed = await commitRewrapOperation(pool, actor, operationId);
      return committed.operation as T;
    }
    throw new Error(`Unhandled mock rewrap request: ${method} ${path}`);
  }
}

test('mock reset-key: owner displaces lost key, recovered manager rewraps and decrypts history (#144)', async () => {
  const store = fakeStore();
  const payload1 = {
    version: 1,
    hourSlot: '2026-06-16T10:00:00.000Z',
    rows: [{ number: 1, temp: { state: 'value', history: [{ state: 'value', value: 3.5, recordedAt: '2026-06-16T10:05:00.000Z' }] }, product: { state: 'not-recorded', history: [] } }],
  };
  const payload2 = {
    version: 1,
    hourSlot: '2026-06-16T11:00:00.000Z',
    rows: [{ number: 1, temp: { state: 'value', history: [{ state: 'value', value: 4.5, recordedAt: '2026-06-16T11:05:00.000Z' }] }, product: { state: 'not-recorded', history: [] } }],
  };

  const ownerKeys = await makeManagerKeys();
  const ownerIdentity = await createManagerIdentity(store.database, 'owner-uid', {
    publicKeyPem: ownerKeys.publicKeyPem,
    passphraseEnvelope: envelope('A'),
    recoveryEnvelope: envelope('a'),
  });
  const oldSecondKeys = await makeManagerKeys();
  const oldSecondIdentity = await createManagerIdentity(store.database, 'second-uid', {
    publicKeyPem: oldSecondKeys.publicKeyPem,
    passphraseEnvelope: envelope('B'),
    recoveryEnvelope: envelope('b'),
  });
  const ownerRecipient: SessionKeyRecipient = {
    managerIdentityId: ownerIdentity.managerIdentityId,
    publicKeyPem: ownerKeys.publicKeyPem,
    keyId: ownerKeys.keyId,
  };
  const oldSecondRecipient: SessionKeyRecipient = {
    managerIdentityId: oldSecondIdentity.managerIdentityId,
    publicKeyPem: oldSecondKeys.publicKeyPem,
    keyId: oldSecondKeys.keyId,
  };

  // Session 1 was recorded for owner + second manager before the loss.
  const envelope1: EncryptedSessionV2 = await encryptSession(payload1, [ownerRecipient, oldSecondRecipient]);
  const seeded1 = store.sessions.get(SESSION_1)!;
  seeded1.key_wraps = envelope1.wraps;
  seeded1.envelope_version = 2;
  seeded1.wrapped_key = null;

  // The owner resets the lost key: the dead identity is displaced at once,
  // and the login account is untouched.
  const requested = await requestManagerKeyReset(store.database, 'owner-uid', 'second-uid');
  assert.equal(requested.reset.status, 'awaiting-new-identity');
  assert.equal(await getCurrentIdentityForUser(store.database, 'second-uid'), null);

  // Session 2 is recorded during the gap: the displaced key is no longer
  // offered, so it is encrypted for the owner alone.
  const envelope2: EncryptedSessionV2 = await encryptSession(payload2, [ownerRecipient]);
  const seeded2 = store.sessions.get(SESSION_2)!;
  seeded2.key_wraps = envelope2.wraps;
  seeded2.envelope_version = 2;
  seeded2.wrapped_key = null;

  // The recovered manager creates a fresh identity at their next unlock.
  const newSecondKeys = await makeManagerKeys();
  const newSecondIdentity = await createManagerIdentity(store.database, 'second-uid', {
    publicKeyPem: newSecondKeys.publicKeyPem,
    passphraseEnvelope: envelope('C'),
    recoveryEnvelope: envelope('c'),
  });
  const newSecondRecipient: SessionKeyRecipient = {
    managerIdentityId: newSecondIdentity.managerIdentityId,
    publicKeyPem: newSecondKeys.publicKeyPem,
    keyId: newSecondKeys.keyId,
  };
  assert.equal((await getLatestKeyResetForUser(store.database, 'second-uid'))?.status, 'awaiting-rewrap');
  await assert.rejects(
    decryptSession(envelope1, newSecondKeys.privateKeyPem, { managerIdentityId: newSecondIdentity.managerIdentityId }),
  );

  // Owner unlock: the automatic recovery rewrap covers both sessions.
  const api = new MockRewrapApi(store);
  const retained = [
    { id: SESSION_1, envelope: envelope1 },
    { id: SESSION_2, envelope: envelope2 },
  ];
  api.actorUid = 'owner-uid';
  const firstPass = await runRewrapOperation(api, {
    kind: 'reset-key',
    privateKeyPem: ownerKeys.privateKeyPem,
    ownManagerIdentityId: ownerIdentity.managerIdentityId,
    targetManagers: [ownerRecipient, newSecondRecipient],
    sessions: retained,
  });
  assert.equal(firstPass.state, 'wraps-uploaded');
  assert.equal(firstPass.missingVerifications, 2);
  // Old wraps remain authoritative until commit; the reset is incomplete.
  assert.equal((store.sessions.get(SESSION_1)!.key_wraps as unknown[]).length, 2);
  assert.equal((await getLatestKeyResetForUser(store.database, 'second-uid'))?.status, 'awaiting-rewrap');

  // The recovered manager verifies their own wraps at unlock.
  api.actorUid = 'second-uid';
  await verifyOwnRewrapWraps(api, {
    operationId: firstPass.id,
    privateKeyPem: newSecondKeys.privateKeyPem,
    ownManagerIdentityId: newSecondIdentity.managerIdentityId,
    expectedKeyHashes: firstPass.sessionKeyHashes,
  });
  assert.equal((await getRewrapOperation(store.database, firstPass.id)).state, 'verified');

  // The owner resumes and commits; the reset completes in the same commit.
  api.actorUid = 'owner-uid';
  const committed = await runRewrapOperation(api, {
    kind: 'reset-key',
    privateKeyPem: ownerKeys.privateKeyPem,
    ownManagerIdentityId: ownerIdentity.managerIdentityId,
    targetManagers: [ownerRecipient, newSecondRecipient],
    sessions: retained,
    resumeOperationId: firstPass.id,
  });
  assert.equal(committed.state, 'committed');
  const completed = await getLatestKeyResetForUser(store.database, 'second-uid');
  assert.equal(completed?.status, 'completed');
  assert.ok(store.events.some(event => event.action === 'manager.key-reset-completed'));

  // Both sessions now decrypt for the new key and the owner; the dead key
  // has no wrap left and cannot decrypt the committed envelopes.
  for (const [sessionId, original, payload] of [
    [SESSION_1, envelope1, payload1],
    [SESSION_2, envelope2, payload2],
  ] as const) {
    const wraps = store.sessions.get(sessionId)!.key_wraps as EncryptedSessionV2['wraps'];
    assert.deepEqual(
      wraps.map(wrap => wrap.managerIdentityId).sort(),
      [ownerIdentity.managerIdentityId, newSecondIdentity.managerIdentityId].sort(),
    );
    const committedEnvelope: EncryptedSessionV2 = { ...original, wraps };
    assert.deepEqual(
      await decryptSession(committedEnvelope, newSecondKeys.privateKeyPem, { managerIdentityId: newSecondIdentity.managerIdentityId }),
      payload,
    );
    assert.deepEqual(
      await decryptSession(committedEnvelope, ownerKeys.privateKeyPem, { managerIdentityId: ownerIdentity.managerIdentityId }),
      payload,
    );
    await assert.rejects(
      decryptSession(committedEnvelope, oldSecondKeys.privateKeyPem, { managerIdentityId: oldSecondIdentity.managerIdentityId }),
    );
  }
});
