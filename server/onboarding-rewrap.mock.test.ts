// #136 mock harness: the full second-manager onboarding assertion without
// Docker or Firebase. The owner identity exists first; a recorder session
// is encrypted for the owner only; a second manager is provisioned and
// creates a key (unadmitted, #203); the owner publishes a signed directory
// admitting them, then runs the onboarding rewrap
// (runRewrapOperation) through a RewrapApi adapter backed by the real
// server rewrap functions (prepare/upload/verify/commit in
// manager-identities.ts) over an in-memory store; the second manager
// verifies their own wraps; the owner commits; and the second manager
// decrypts the retained session with their private key. This is the same
// server logic the Docker/emulator stack exercises over HTTP — see
// compose.yaml's firebase-emulator profile for the networked variant and
// scripts/mock-onboarding.ts for the scripted version.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyDirectoryAdmission,
  commitRewrapOperation,
  computeKeyId,
  createManagerIdentity,
  getRewrapOperation,
  listStagedWrapsForManager,
  prepareRewrapOperation,
  recordRewrapVerification,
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
  type RewrapOperationSummary,
} from '../src/readings/rewrap-client.js';

type AppUser = { email: string; role: string; active: boolean; isOwner: boolean };
type IdentityRow = Record<string, unknown>;
type OperationRow = Record<string, unknown>;
type SessionRow = { id: string; key_wraps: unknown; envelope_version: number; wrapped_key: string | null };

const SESSION_ID = '11111111-2222-4333-8444-555555555555';

/** In-memory store mirroring the SQL the real rewrap functions issue. */
function fakeStore() {
  const appUsers = new Map<string, AppUser>([
    ['owner-uid', { email: 'owner@example.test', role: 'manager', active: true, isOwner: true }],
    ['second-uid', { email: 'second@example.test', role: 'manager', active: true, isOwner: false }],
  ]);
  let identities: IdentityRow[] = [];
  const operations = new Map<string, OperationRow>();
  let staged: Array<Record<string, string>> = [];
  let verifications: Array<Record<string, string>> = [];
  const events: Array<Record<string, unknown>> = [];
  const sessions = new Map<string, SessionRow>([
    [SESSION_ID, { id: SESSION_ID, key_wraps: null, envelope_version: 1, wrapped_key: 'legacy-seed' }],
  ]);
  let snapshot: string | null = null;

  function takeSnapshot(): string {
    return JSON.stringify({
      identities, staged, verifications,
      operations: [...operations.entries()], sessions: [...sessions.entries()],
      appUsers: [...appUsers.entries()], events,
    });
  }
  function restoreSnapshot(value: string): void {
    const state = JSON.parse(value) as {
      identities: IdentityRow[]; staged: Array<Record<string, string>>; verifications: Array<Record<string, string>>;
      operations: Array<[string, OperationRow]>; sessions: Array<[string, SessionRow]>;
      appUsers: Array<[string, AppUser]>; events: Array<Record<string, unknown>>;
    };
    identities = state.identities;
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
    if (sql.includes('INSERT INTO manager_identities')) {
      const [id, firebase_uid, public_key_pem, key_id, is_owner, encrypted, salt, iv, kdf, rEnc, rSalt, rIv, rKdf] = values;
      const row: IdentityRow = {
        id, firebase_uid, public_key_pem, key_id, is_owner, status: 'current',
        admitted: values[17] === true,
        encrypted_private_key: encrypted, salt, iv, kdf_iterations: kdf,
        recovery_encrypted_private_key: rEnc, recovery_salt: rSalt, recovery_iv: rIv, recovery_kdf_iterations: rKdf,
        created_at: new Date(), retired_at: null,
      };
      identities.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('SET admitted = $1')) {
      const row = identities.find(item => item.id === values[1] && item.status === 'current');
      if (!row) return { rows: [], rowCount: 0 };
      row.admitted = values[0] === true;
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (sql.includes('FROM manager_identities WHERE firebase_uid') && sql.includes("status = 'current'")) {
      const rows = identities.filter(row => row.firebase_uid === values[0] && row.status === 'current');
      return { rows, rowCount: rows.length };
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
    // Issue #144: identity creation advances any pending key reset; none exists here.
    if (sql.includes('manager_key_resets')) return { rows: [], rowCount: 0 };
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

test('mock onboarding: owner provisions second manager, triggers rewrap, second manager decrypts (#136)', async () => {
  const store = fakeStore();
  const payload = {
    version: 1,
    hourSlot: '2026-06-16T10:00:00.000Z',
    rows: [{ number: 1, temp: { state: 'value', history: [{ state: 'value', value: 3.5, recordedAt: '2026-06-16T10:05:00.000Z' }] }, product: { state: 'not-recorded', history: [] } }],
  };

  // Owner identity first, then a recorder session encrypted for owner only.
  const ownerKeys = await makeManagerKeys();
  const ownerIdentity = await createManagerIdentity(store.database, 'owner-uid', {
    publicKeyPem: ownerKeys.publicKeyPem,
    passphraseEnvelope: envelope('A'),
    recoveryEnvelope: envelope('a'),
  });
  assert.equal(ownerIdentity.isOwner, true);
  assert.equal(ownerIdentity.keyId, computeKeyId(ownerKeys.publicKeyPem));
  const ownerRecipient: SessionKeyRecipient = {
    managerIdentityId: ownerIdentity.managerIdentityId,
    publicKeyPem: ownerKeys.publicKeyPem,
    keyId: ownerKeys.keyId,
  };
  const ownerOnlyEnvelope: EncryptedSessionV2 = await encryptSession(payload, [ownerRecipient]);
  const seeded = store.sessions.get(SESSION_ID)!;
  seeded.key_wraps = ownerOnlyEnvelope.wraps;
  seeded.envelope_version = 2;
  seeded.wrapped_key = null;

  // Second manager provisions and publishes their key. Before onboarding
  // rewraps, they cannot decrypt the retained session.
  const secondKeys = await makeManagerKeys();
  const secondIdentity = await createManagerIdentity(store.database, 'second-uid', {
    publicKeyPem: secondKeys.publicKeyPem,
    passphraseEnvelope: envelope('B'),
    recoveryEnvelope: envelope('b'),
  });
  assert.equal(secondIdentity.isOwner, false);
  // #203: the joiner's identity exists but is unadmitted until the owner
  // publishes a signed directory listing them; recorders are unaffected.
  assert.equal(secondIdentity.admitted, false);
  const secondRecipient: SessionKeyRecipient = {
    managerIdentityId: secondIdentity.managerIdentityId,
    publicKeyPem: secondKeys.publicKeyPem,
    keyId: secondKeys.keyId,
  };
  await assert.rejects(
    decryptSession(ownerOnlyEnvelope, secondKeys.privateKeyPem, { managerIdentityId: secondIdentity.managerIdentityId }),
  );

  // Owner publishes the directory admitting the joiner (publish-before-
  // rewrap #203), then runs the onboarding rewrap for retained history.
  await applyDirectoryAdmission(store.database, 'owner-uid', [
    ownerIdentity.managerIdentityId, secondIdentity.managerIdentityId,
  ]);

  const api = new MockRewrapApi(store);
  const retained = [{ id: SESSION_ID, envelope: ownerOnlyEnvelope }];

  // Owner triggers the onboarding rewrap. Only the owner's own wraps verify
  // in this pass, so the operation waits for the second manager.
  api.actorUid = 'owner-uid';
  const firstPass = await runRewrapOperation(api, {
    kind: 'onboarding',
    privateKeyPem: ownerKeys.privateKeyPem,
    ownManagerIdentityId: ownerIdentity.managerIdentityId,
    targetManagers: [ownerRecipient, secondRecipient],
    sessions: retained,
  });
  assert.equal(firstPass.state, 'wraps-uploaded');
  assert.equal(firstPass.missingVerifications, 1);
  // Old wraps remain authoritative until commit.
  assert.equal((store.sessions.get(SESSION_ID)!.key_wraps as unknown[]).length, 1);

  // The new manager verifies their own staged wraps.
  api.actorUid = 'second-uid';
  await verifyOwnRewrapWraps(api, {
    operationId: firstPass.id,
    privateKeyPem: secondKeys.privateKeyPem,
    ownManagerIdentityId: secondIdentity.managerIdentityId,
    expectedKeyHashes: firstPass.sessionKeyHashes,
  });
  const verified = await getRewrapOperation(store.database, firstPass.id);
  assert.equal(verified.state, 'verified');
  assert.equal(verified.missingVerifications, 0);

  // Owner resumes and commits.
  api.actorUid = 'owner-uid';
  const committed = await runRewrapOperation(api, {
    kind: 'onboarding',
    privateKeyPem: ownerKeys.privateKeyPem,
    ownManagerIdentityId: ownerIdentity.managerIdentityId,
    targetManagers: [ownerRecipient, secondRecipient],
    sessions: retained,
    resumeOperationId: firstPass.id,
  });
  assert.equal(committed.state, 'committed');

  // The retained session now carries wraps for both managers, and the new
  // manager decrypts the original payload; the owner still can too.
  const row = store.sessions.get(SESSION_ID)!;
  const wraps = row.key_wraps as EncryptedSessionV2['wraps'];
  assert.equal(wraps.length, 2);
  assert.deepEqual(
    wraps.map((wrap) => wrap.managerIdentityId).sort(),
    [ownerIdentity.managerIdentityId, secondIdentity.managerIdentityId].sort(),
  );
  const committedEnvelope: EncryptedSessionV2 = { ...ownerOnlyEnvelope, wraps };
  assert.deepEqual(
    await decryptSession(committedEnvelope, secondKeys.privateKeyPem, { managerIdentityId: secondIdentity.managerIdentityId }),
    payload,
  );
  assert.deepEqual(
    await decryptSession(committedEnvelope, ownerKeys.privateKeyPem, { managerIdentityId: ownerIdentity.managerIdentityId }),
    payload,
  );
  assert.ok(store.events.some((event) => event.action === 'rewrap.committed'));
  assert.ok(store.events.some((event) => event.action === 'manager.onboarding'));
  const summary: RewrapOperationSummary = committed;
  assert.equal(summary.missingWraps, 0);
});
