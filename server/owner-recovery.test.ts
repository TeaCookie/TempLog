import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import {
  commitRewrapOperation,
  computeKeyId,
  createManagerIdentity,
  createSuccessorOwnerIdentity,
  getCurrentIdentityForUser,
  getIdentityById,
  getRewrapOperation,
  listCurrentManagerIdentities,
  prepareRewrapOperation,
  recordRewrapVerification,
  uploadRewrapWraps,
  type KeyEnvelope,
} from './manager-identities.js';
import {
  SESSION_RETENTION_MS,
  deleteCompany,
  enforceCompanyTombstone,
  isCompanyTombstoned,
  listRetainedSessions,
  prepareExceptionalOwnerRecovery,
} from './owner-recovery.js';

type AppUser = { email: string; role: string; active: boolean; isOwner: boolean; agreedAt: string | null; disclosureVersion: string | null };
type IdentityRow = Record<string, unknown>;
type OperationRow = Record<string, unknown>;
type SessionRow = { id: string; hour_slot: Date; key_wraps: unknown; envelope_version: number; wrapped_key: string | null };

const NOW = new Date('2026-12-12T12:00:00.000Z');
const SESSION_1 = '11111111-2222-4333-8444-555555555555';
const SESSION_2 = '11111111-2222-4333-8444-555555555556';
const SESSION_EXPIRED = '11111111-2222-4333-8444-555555555557';
const SESSION_DRAFT = '11111111-2222-4333-8444-555555555558';
const UNKNOWN_SESSION = '11111111-2222-4333-8444-555555555559';
const HASH_1 = 'A'.repeat(64);
const HASH_2 = 'B'.repeat(64);
const WRAPPED = 'W'.repeat(342);

function fakeStore(options: { agreed?: boolean } = {}) {
  const appUsers = new Map<string, AppUser>([
    ['owner-uid', { email: 'owner@example.test', role: 'manager', active: true, isOwner: true, agreedAt: options.agreed === false ? null : '2026-01-01T00:00:00.000Z', disclosureVersion: options.agreed === false ? null : 'master-recovery-v1' }],
    ['second-uid', { email: 'second@example.test', role: 'manager', active: true, isOwner: false, agreedAt: null, disclosureVersion: null }],
  ]);
  let identities: IdentityRow[] = [];
  const operations = new Map<string, OperationRow>();
  let staged: Array<Record<string, string>> = [];
  let verifications: Array<Record<string, string>> = [];
  const events: Array<Record<string, unknown>> = [];
  const sessions = new Map<string, SessionRow>([
    [SESSION_1, { id: SESSION_1, hour_slot: new Date('2026-12-10T12:00:00.000Z'), key_wraps: null, envelope_version: 1, wrapped_key: 'legacy-1' }],
    [SESSION_2, { id: SESSION_2, hour_slot: new Date('2026-12-09T12:00:00.000Z'), key_wraps: null, envelope_version: 1, wrapped_key: 'legacy-2' }],
    [SESSION_EXPIRED, { id: SESSION_EXPIRED, hour_slot: new Date(NOW.getTime() - SESSION_RETENTION_MS - 24 * 60 * 60 * 1000), key_wraps: null, envelope_version: 1, wrapped_key: 'legacy-expired' }],
    [SESSION_DRAFT, { id: SESSION_DRAFT, hour_slot: new Date('2026-12-11T12:00:00.000Z'), key_wraps: null, envelope_version: 1, wrapped_key: null }],
  ]);
  let tombstone: Record<string, unknown> | null = null;
  let failSessionUpdate = false;
  let snapshot: string | null = null;

  function takeSnapshot(): string {
    return JSON.stringify({
      identities, staged, verifications, tombstone,
      operations: [...operations.entries()], sessions: [...sessions.entries()],
      appUsers: [...appUsers.entries()], events,
    });
  }
  function restoreSnapshot(value: string): void {
    const state = JSON.parse(value) as {
      identities: IdentityRow[]; staged: Array<Record<string, string>>; verifications: Array<Record<string, string>>;
      tombstone: Record<string, unknown> | null;
      operations: Array<[string, OperationRow]>; sessions: Array<[string, SessionRow]>;
      appUsers: Array<[string, AppUser]>; events: Array<Record<string, unknown>>;
    };
    identities = state.identities;
    staged = state.staged;
    verifications = state.verifications;
    tombstone = state.tombstone;
    operations.clear();
    for (const [key, row] of state.operations) operations.set(key, row);
    sessions.clear();
    for (const [key, row] of state.sessions) sessions.set(key, row);
    appUsers.clear();
    for (const [key, row] of state.appUsers) appUsers.set(key, row);
    events.length = 0;
    events.push(...state.events);
  }

  function blankMaterial(row: IdentityRow): void {
    row.encrypted_private_key = '';
    row.salt = '';
    row.iv = '';
    row.recovery_encrypted_private_key = '';
    row.recovery_salt = '';
    row.recovery_iv = '';
  }

  async function handle(sql: string, values: unknown[] = []): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number }> {
    if (sql.startsWith('CREATE') || sql.startsWith('ALTER')) return { rows: [], rowCount: 0 };
    if (sql.includes('INSERT INTO security_events')) {
      const [actor_uid, target, action, outcome, operation_id, event_class] = values as string[];
      const id = crypto.randomUUID();
      events.push({ id, actor_uid, target, action, outcome, operation_id, event_class, created_at: new Date() });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (sql.includes('master_recovery_agreed_at') && sql.includes('FROM app_users')) {
      const user = appUsers.get(String(values[0]));
      const valid = user?.active && user.role === 'manager' && user.isOwner;
      return { rows: valid ? [{ master_recovery_agreed_at: user.agreedAt, master_recovery_disclosure_version: user.disclosureVersion }] : [], rowCount: valid ? 1 : 0 };
    }
    if (sql.includes('SELECT is_owner FROM app_users')) {
      const user = appUsers.get(String(values[0]));
      const valid = user?.active && user.role === 'manager';
      return { rows: valid ? [{ is_owner: user.isOwner }] : [], rowCount: valid ? 1 : 0 };
    }
    if (sql.includes('INSERT INTO company_tombstones')) {
      const [company_key, deleted_at, master_material_destroyed_at, deleted_by] = values as string[];
      tombstone = { company_key, deleted_at, master_material_destroyed_at, deleted_by };
      return { rows: [tombstone], rowCount: 1 };
    }
    if (sql.includes('FROM company_tombstones')) {
      return { rows: tombstone && tombstone.company_key === values[0] ? [tombstone] : [], rowCount: tombstone ? 1 : 0 };
    }
    if (sql.includes('INSERT INTO manager_identities')) {
      const pending = sql.includes("'pending'");
      const row: IdentityRow = pending
        ? {
          id: values[0], firebase_uid: values[1], public_key_pem: values[2], key_id: values[3], is_owner: true, status: 'pending',
          encrypted_private_key: values[4], salt: values[5], iv: values[6], kdf_iterations: values[7],
          recovery_encrypted_private_key: values[8], recovery_salt: values[9], recovery_iv: values[10], recovery_kdf_iterations: values[11],
          created_at: new Date(), retired_at: null,
        }
        : {
          id: values[0], firebase_uid: values[1], public_key_pem: values[2], key_id: values[3], is_owner: values[4], status: 'current',
          encrypted_private_key: values[5], salt: values[6], iv: values[7], kdf_iterations: values[8],
          recovery_encrypted_private_key: values[9], recovery_salt: values[10], recovery_iv: values[11], recovery_kdf_iterations: values[12],
          created_at: new Date(), retired_at: null,
        };
      identities.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes("status IN ('current', 'pending')")) {
      let count = 0;
      for (const row of identities) {
        if (row.status === 'current' || row.status === 'pending') {
          row.status = 'retired';
          row.retired_at = new Date();
          blankMaterial(row);
          count++;
        }
      }
      return { rows: [], rowCount: count };
    }
    if (sql.includes('FROM manager_identities WHERE firebase_uid') && sql.includes("status = 'pending'")) {
      const row = [...identities].reverse().find(item => item.firebase_uid === values[0] && item.status === 'pending');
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
    if (sql.includes("SET status = 'current'")) {
      const row = identities.find(item => item.id === values[0] && item.status === 'pending');
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'current';
      row.is_owner = true;
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("SET status = 'retired'")) {
      const row = identities.find(item => item.id === values[0]);
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'retired';
      row.retired_at = new Date();
      blankMaterial(row);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO rewrap_operations')) {
      const [id, kind, initiated_by, targets, sessionIds, retire, hashes, successor] = values;
      const row: OperationRow = {
        id, kind, state: 'prepared', initiated_by,
        target_manager_identity_ids: JSON.parse(String(targets)),
        session_ids: JSON.parse(String(sessionIds)),
        retire_manager_identity_id: retire,
        successor_owner_identity_id: successor ?? null,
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
    if (sql.includes('SELECT id, hour_slot FROM sessions')) {
      const cutoff = Date.parse(String(values[0]));
      const rows = [...sessions.values()]
        .filter(row => row.hour_slot.getTime() >= cutoff && (row.wrapped_key !== null || row.key_wraps !== null))
        .sort((a, b) => a.hour_slot.getTime() - b.hour_slot.getTime() || a.id.localeCompare(b.id))
        .map(row => ({ id: row.id, hour_slot: row.hour_slot }));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('UPDATE sessions SET key_wraps')) {
      if (failSessionUpdate) {
        failSessionUpdate = false;
        throw new Error('simulated crash during commit');
      }
      const row = sessions.get(String(values[0]));
      if (!row) return { rows: [], rowCount: 0 };
      row.key_wraps = JSON.parse(String(values[1]));
      row.envelope_version = 2;
      row.wrapped_key = null;
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('DELETE FROM sessions')) {
      const count = sessions.size;
      sessions.clear();
      return { rows: [], rowCount: count };
    }
    if (sql.includes('UPDATE app_users SET active = FALSE')) {
      if (values.length) {
        const user = appUsers.get(String(values[0]));
        if (!user?.active) return { rows: [], rowCount: 0 };
        user.active = false;
        return { rows: [], rowCount: 1 };
      }
      let count = 0;
      for (const user of appUsers.values()) {
        if (user.active) { user.active = false; count++; }
      }
      return { rows: [], rowCount: count };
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
  return {
    database, pool, appUsers, sessions, events, operations,
    get identities() { return identities; },
    get tombstone() { return tombstone; },
    failNextSessionUpdate() { failSessionUpdate = true; },
  };
}

function makePublicKeyPem(): string {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  }).publicKey;
}

const envelope = (character: string): KeyEnvelope => ({
  encryptedPrivateKey: character.repeat(1600),
  salt: character.repeat(22),
  iv: character.repeat(16),
  kdfIterations: 600_000,
});

async function createIdentity(store: ReturnType<typeof fakeStore>, uid: string, character: string) {
  const publicKeyPem = makePublicKeyPem();
  const identity = await createManagerIdentity(store.database, uid, {
    publicKeyPem,
    passphraseEnvelope: envelope(character),
    recoveryEnvelope: envelope(character.toLowerCase()),
  });
  assert.equal(identity.keyId, computeKeyId(publicKeyPem));
  return identity;
}

async function setupRecovery(options: { agreed?: boolean } = {}) {
  const store = fakeStore(options);
  const oldOwner = await createIdentity(store, 'owner-uid', 'A');
  const successor = await createSuccessorOwnerIdentity(store.database, 'owner-uid', {
    publicKeyPem: makePublicKeyPem(),
    passphraseEnvelope: envelope('S'),
    recoveryEnvelope: envelope('s'),
  });
  const remaining = await createIdentity(store, 'second-uid', 'B');
  return { store, oldOwner, successor, remaining };
}

const wrapFor = (sessionId: string, identity: { managerIdentityId: string; keyId: string }) => ({
  sessionId, managerIdentityId: identity.managerIdentityId, keyId: identity.keyId, wrappedKey: WRAPPED,
});

test('retained sessions are the in-window sessions with key material; expired and draft sessions are excluded', async () => {
  const store = fakeStore();
  const retained = await listRetainedSessions(store.database, NOW);
  assert.deepEqual(retained.map(session => session.id).sort(), [SESSION_1, SESSION_2].sort());
});

test('exceptional recovery rewraps all retained keys for successor and remaining managers before retiring the old owner identity', async () => {
  const { store, oldOwner, successor, remaining } = await setupRecovery();
  assert.equal(successor.status, 'pending');
  // The old identity stays current and authoritative while the successor is pending.
  assert.equal((await getCurrentIdentityForUser(store.database, 'owner-uid'))?.managerIdentityId, oldOwner.managerIdentityId);
  await assert.rejects(
    createSuccessorOwnerIdentity(store.database, 'owner-uid', {
      publicKeyPem: makePublicKeyPem(), passphraseEnvelope: envelope('T'), recoveryEnvelope: envelope('t'),
    }),
    /already pending/,
  );

  const prepared = await prepareExceptionalOwnerRecovery(store.database, 'owner-uid', {
    successorOwnerIdentityId: successor.managerIdentityId,
    remainingManagerIdentityIds: [remaining.managerIdentityId],
    expectedKeyHashes: { [SESSION_1]: HASH_1, [SESSION_2]: HASH_2 },
    now: NOW,
  });
  assert.equal(prepared.directCompletion, false);
  const operation = prepared.operation!;
  assert.equal(operation.kind, 'recovery');
  assert.equal(operation.successorOwnerIdentityId, successor.managerIdentityId);
  assert.equal(operation.retireManagerIdentityId, oldOwner.managerIdentityId);
  assert.deepEqual([...operation.sessionIds].sort(), [SESSION_1, SESSION_2].sort());
  assert.deepEqual([...operation.targetManagerIdentityIds].sort(), [successor.managerIdentityId, remaining.managerIdentityId].sort());
  assert.equal((await getCurrentIdentityForUser(store.database, 'owner-uid'))?.managerIdentityId, oldOwner.managerIdentityId);

  const uploaded = await uploadRewrapWraps(store.database, 'owner-uid', operation.id, [
    wrapFor(SESSION_1, successor), wrapFor(SESSION_2, successor),
    wrapFor(SESSION_1, remaining), wrapFor(SESSION_2, remaining),
  ]);
  assert.equal(uploaded.state, 'wraps-uploaded');
  assert.equal(uploaded.missingWraps, 0);
  // Old wraps stay authoritative until the verified commit.
  assert.equal(store.sessions.get(SESSION_1)?.envelope_version, 1);

  await assert.rejects(commitRewrapOperation(store.pool, 'owner-uid', operation.id), /must be verified/);

  await recordRewrapVerification(store.database, 'owner-uid', operation.id, {
    sessionId: SESSION_1, managerIdentityId: successor.managerIdentityId, keyHash: HASH_1,
  });
  await recordRewrapVerification(store.database, 'owner-uid', operation.id, {
    sessionId: SESSION_2, managerIdentityId: successor.managerIdentityId, keyHash: HASH_2,
  });
  const almost = await recordRewrapVerification(store.database, 'second-uid', operation.id, {
    sessionId: SESSION_1, managerIdentityId: remaining.managerIdentityId, keyHash: HASH_1,
  });
  assert.equal(almost.state, 'wraps-uploaded');
  const verified = await recordRewrapVerification(store.database, 'second-uid', operation.id, {
    sessionId: SESSION_2, managerIdentityId: remaining.managerIdentityId, keyHash: HASH_2,
  });
  assert.equal(verified.state, 'verified');
  // Still not retired before commit completes.
  assert.equal((await getCurrentIdentityForUser(store.database, 'owner-uid'))?.managerIdentityId, oldOwner.managerIdentityId);

  const committed = await commitRewrapOperation(store.pool, 'owner-uid', operation.id);
  assert.equal(committed.operation.state, 'committed');
  assert.equal(committed.alreadyCommitted, false);
  for (const sessionId of [SESSION_1, SESSION_2]) {
    const row = store.sessions.get(sessionId)!;
    assert.equal(row.envelope_version, 2);
    assert.equal(row.wrapped_key, null);
    assert.deepEqual(
      (row.key_wraps as Array<{ managerIdentityId: string }>).map(wrap => wrap.managerIdentityId).sort(),
      [successor.managerIdentityId, remaining.managerIdentityId].sort(),
    );
  }
  // Expired and keyless draft sessions were not restored or rewritten.
  assert.equal(store.sessions.get(SESSION_EXPIRED)?.envelope_version, 1);
  assert.equal(store.sessions.get(SESSION_EXPIRED)?.wrapped_key, 'legacy-expired');
  assert.equal(store.sessions.get(SESSION_DRAFT)?.wrapped_key, null);

  const current = await getCurrentIdentityForUser(store.database, 'owner-uid');
  assert.equal(current?.managerIdentityId, successor.managerIdentityId);
  assert.equal(current?.status, 'current');
  assert.equal(current?.isOwner, true);
  const retired = await getIdentityById(store.database, oldOwner.managerIdentityId);
  assert.equal(retired?.status, 'retired');
  assert.equal(retired?.passphraseEnvelope.encryptedPrivateKey, '');
  assert.equal(retired?.recoveryEnvelope, null);
  assert.ok(!(await listCurrentManagerIdentities(store.database)).some(item => item.managerIdentityId === oldOwner.managerIdentityId));

  const masterRecoveryEvents = store.events.filter(event => event.action === 'owner.master-recovery');
  assert.deepEqual(masterRecoveryEvents.map(event => event.outcome).sort(), ['committed', 'started']);
  for (const event of masterRecoveryEvents) assert.equal(event.event_class, 'significant');
  assert.ok(store.events.some(event => event.action === 'rewrap.committed' && event.operation_id === operation.id));

  const again = await commitRewrapOperation(store.pool, 'owner-uid', operation.id);
  assert.equal(again.alreadyCommitted, true);
});

test('a crashed recovery commit rolls back wraps and retirement, then resumes idempotently', async () => {
  const { store, oldOwner, successor, remaining } = await setupRecovery();
  const prepared = await prepareExceptionalOwnerRecovery(store.database, 'owner-uid', {
    successorOwnerIdentityId: successor.managerIdentityId,
    remainingManagerIdentityIds: [remaining.managerIdentityId],
    expectedKeyHashes: { [SESSION_1]: HASH_1, [SESSION_2]: HASH_2 },
    now: NOW,
  });
  const operation = prepared.operation!;
  await uploadRewrapWraps(store.database, 'owner-uid', operation.id, [
    wrapFor(SESSION_1, successor), wrapFor(SESSION_2, successor),
    wrapFor(SESSION_1, remaining), wrapFor(SESSION_2, remaining),
  ]);
  for (const [uid, identity, hash, sessionId] of [
    ['owner-uid', successor, HASH_1, SESSION_1],
    ['owner-uid', successor, HASH_2, SESSION_2],
    ['second-uid', remaining, HASH_1, SESSION_1],
    ['second-uid', remaining, HASH_2, SESSION_2],
  ] as const) {
    await recordRewrapVerification(store.database, uid, operation.id, {
      sessionId, managerIdentityId: identity.managerIdentityId, keyHash: hash,
    });
  }
  store.failNextSessionUpdate();
  await assert.rejects(commitRewrapOperation(store.pool, 'owner-uid', operation.id), /simulated crash/);
  assert.equal(store.sessions.get(SESSION_1)?.envelope_version, 1);
  assert.equal((await getRewrapOperation(store.database, operation.id)).state, 'verified');
  assert.equal((await getCurrentIdentityForUser(store.database, 'owner-uid'))?.managerIdentityId, oldOwner.managerIdentityId);
  assert.equal((await getIdentityById(store.database, successor.managerIdentityId))?.status, 'pending');

  const committed = await commitRewrapOperation(store.pool, 'owner-uid', operation.id);
  assert.equal(committed.operation.state, 'committed');
  assert.equal((await getCurrentIdentityForUser(store.database, 'owner-uid'))?.managerIdentityId, successor.managerIdentityId);
});

test('exceptional recovery requires the advance agreement and the designated owner', async () => {
  const noAgreement = await setupRecovery({ agreed: false });
  await assert.rejects(
    prepareExceptionalOwnerRecovery(noAgreement.store.database, 'owner-uid', {
      successorOwnerIdentityId: noAgreement.successor.managerIdentityId,
      remainingManagerIdentityIds: [noAgreement.remaining.managerIdentityId],
      now: NOW,
    }),
    /advance master-recovery agreement/,
  );
  assert.equal(noAgreement.store.operations.size, 0);
  // The generic rewrap endpoint enforces the same gate for kind=recovery.
  await assert.rejects(
    prepareRewrapOperation(noAgreement.store.database, 'owner-uid', {
      kind: 'recovery',
      targetManagerIdentityIds: [noAgreement.successor.managerIdentityId, noAgreement.remaining.managerIdentityId],
      sessionIds: [SESSION_1],
      retireManagerIdentityId: noAgreement.oldOwner.managerIdentityId,
      successorOwnerIdentityId: noAgreement.successor.managerIdentityId,
    }),
    /advance master-recovery agreement/,
  );
  assert.equal(noAgreement.store.operations.size, 0);

  const { store, successor, remaining } = await setupRecovery();
  await assert.rejects(
    prepareExceptionalOwnerRecovery(store.database, 'second-uid', {
      successorOwnerIdentityId: successor.managerIdentityId,
      remainingManagerIdentityIds: [remaining.managerIdentityId],
      now: NOW,
    }),
    /Only the designated owner/,
  );
  assert.equal(store.operations.size, 0);
});

test('session scope must be exactly the retained set; expired sessions are not restored', async () => {
  const { store, successor, remaining } = await setupRecovery();
  const base = {
    successorOwnerIdentityId: successor.managerIdentityId,
    remainingManagerIdentityIds: [remaining.managerIdentityId],
    now: NOW,
  };
  await assert.rejects(
    prepareExceptionalOwnerRecovery(store.database, 'owner-uid', { ...base, sessionIds: [SESSION_1, SESSION_2, SESSION_EXPIRED] }),
    /expired sessions are not restored/,
  );
  await assert.rejects(
    prepareExceptionalOwnerRecovery(store.database, 'owner-uid', { ...base, sessionIds: [SESSION_1] }),
    /expired sessions are not restored/,
  );
  await assert.rejects(
    prepareExceptionalOwnerRecovery(store.database, 'owner-uid', { ...base, sessionIds: [SESSION_1, SESSION_2, UNKNOWN_SESSION] }),
    /expired sessions are not restored/,
  );
  assert.equal(store.operations.size, 0);
  const exact = await prepareExceptionalOwnerRecovery(store.database, 'owner-uid', {
    ...base, sessionIds: [SESSION_2, SESSION_1], expectedKeyHashes: { [SESSION_1]: HASH_1, [SESSION_2]: HASH_2 },
  });
  assert.equal(exact.operation?.state, 'prepared');
});

test('recovery preparation validates successor, retiring owner, and kind', async () => {
  const { store, oldOwner, successor, remaining } = await setupRecovery();
  const base = {
    targetManagerIdentityIds: [successor.managerIdentityId, remaining.managerIdentityId],
    sessionIds: [SESSION_1],
    retireManagerIdentityId: oldOwner.managerIdentityId,
  };
  await assert.rejects(
    prepareRewrapOperation(store.database, 'owner-uid', { ...base, kind: 'recovery' }),
    /requires a successor/,
  );
  await assert.rejects(
    prepareRewrapOperation(store.database, 'owner-uid', {
      ...base, kind: 'recovery', successorOwnerIdentityId: remaining.managerIdentityId,
    }),
    /not the pending successor/,
  );
  await assert.rejects(
    prepareRewrapOperation(store.database, 'owner-uid', {
      ...base, kind: 'onboarding', successorOwnerIdentityId: successor.managerIdentityId,
    }),
    /only valid for exceptional/,
  );
  await assert.rejects(
    prepareRewrapOperation(store.database, 'owner-uid', {
      kind: 'recovery',
      targetManagerIdentityIds: [successor.managerIdentityId, remaining.managerIdentityId],
      sessionIds: [SESSION_1],
      successorOwnerIdentityId: successor.managerIdentityId,
    }),
    /must retire the old owner/,
  );
  assert.equal(store.operations.size, 0);
});

test('with no retained sessions the successor is promoted directly and the old identity retired', async () => {
  const { store, oldOwner, successor, remaining } = await setupRecovery();
  store.sessions.delete(SESSION_1);
  store.sessions.delete(SESSION_2);
  const result = await prepareExceptionalOwnerRecovery(store.database, 'owner-uid', {
    successorOwnerIdentityId: successor.managerIdentityId,
    remainingManagerIdentityIds: [remaining.managerIdentityId],
    now: NOW,
  });
  assert.equal(result.directCompletion, true);
  assert.equal(result.operation, null);
  assert.deepEqual(result.retainedSessionIds, []);
  assert.equal((await getCurrentIdentityForUser(store.database, 'owner-uid'))?.managerIdentityId, successor.managerIdentityId);
  const retired = await getIdentityById(store.database, oldOwner.managerIdentityId);
  assert.equal(retired?.status, 'retired');
  assert.equal(retired?.passphraseEnvelope.encryptedPrivateKey, '');
  assert.ok(store.events.some(event => event.action === 'owner.master-recovery' && event.outcome === 'committed'));
  // The expired session remains untouched and unrestored.
  assert.equal(store.sessions.get(SESSION_EXPIRED)?.wrapped_key, 'legacy-expired');
});

test('company deletion requires master-material destruction attestation and tombstones the company', async () => {
  const { store, oldOwner, remaining } = await setupRecovery();
  await assert.rejects(
    deleteCompany(store.pool, 'owner-uid', { masterMaterialDestroyed: false, now: NOW }),
    /attested destruction/,
  );
  assert.equal(store.sessions.size, 4);
  assert.equal(await isCompanyTombstoned(store.database), false);

  await assert.rejects(
    deleteCompany(store.pool, 'second-uid', { masterMaterialDestroyed: true, now: NOW }),
    /Only the designated owner/,
  );
  assert.equal(store.sessions.size, 4);
  assert.equal(await isCompanyTombstoned(store.database), false);

  const result = await deleteCompany(store.pool, 'owner-uid', { masterMaterialDestroyed: true, now: NOW });
  assert.equal(result.deletedSessions, 4);
  assert.equal(result.destroyedIdentityMaterial, 3);
  assert.equal(store.sessions.size, 0);
  assert.equal(await isCompanyTombstoned(store.database), true);
  assert.equal(store.tombstone?.master_material_destroyed_at, NOW.toISOString());
  for (const identity of [oldOwner, remaining]) {
    const row = await getIdentityById(store.database, identity.managerIdentityId);
    assert.equal(row?.status, 'retired');
    assert.equal(row?.passphraseEnvelope.encryptedPrivateKey, '');
    assert.equal(row?.recoveryEnvelope, null);
  }
  assert.equal(store.appUsers.get('owner-uid')?.active, false);
  const deletedEvents = store.events.filter(event => event.action === 'company.deleted');
  assert.equal(deletedEvents.length, 1);
  assert.equal(deletedEvents[0].event_class, 'significant');
});

test('restore-time purge enforces the tombstone and is a no-op without one', async () => {
  const { store } = await setupRecovery();
  const before = await enforceCompanyTombstone(store.database);
  assert.equal(before.tombstoned, false);
  assert.equal(store.sessions.size, 4);

  await deleteCompany(store.pool, 'owner-uid', { masterMaterialDestroyed: true, now: NOW });
  // Simulate a provider restore reintroducing live data and identity material.
  store.sessions.set(SESSION_1, { id: SESSION_1, hour_slot: new Date('2026-12-10T12:00:00.000Z'), key_wraps: null, envelope_version: 1, wrapped_key: 'restored-1' });
  const restoredIdentity = store.identities.find(row => row.status === 'retired');
  assert.ok(restoredIdentity);
  restoredIdentity!.status = 'current';
  restoredIdentity!.encrypted_private_key = 'restored-material';

  const enforced = await enforceCompanyTombstone(store.database);
  assert.equal(enforced.tombstoned, true);
  assert.equal(enforced.deletedSessions, 1);
  assert.equal(enforced.destroyedIdentityMaterial, 1);
  assert.equal(store.sessions.size, 0);
  assert.equal(restoredIdentity!.encrypted_private_key, '');
});
