import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import {
  applyDirectoryAdmission,
  commitRewrapOperation,
  computeKeyId,
  createManagerIdentity,
  getCurrentIdentityForUser,
  getLatestKeyResetForUser,
  getRewrapOperation,
  listAwaitingRewrapResets,
  listCurrentIdentitiesForUser,
  listCurrentManagerIdentities,
  listRewrapOperationsForIdentity,
  prepareRewrapOperation,
  reconcileLegacyOwnerIdentity,
  recordRewrapVerification,
  requestManagerKeyReset,
  retireManagerIdentityForUser,
  updatePassphraseEnvelope,
  updateRecoveryEnvelope,
  uploadRewrapWraps,
  IdentityServiceError,
  type KeyEnvelope,
} from './manager-identities.js';

type AppUser = { email: string; role: string; active: boolean; isOwner: boolean };
type IdentityRow = Record<string, unknown>;
type OperationRow = Record<string, unknown>;
type SessionRow = { id: string; key_wraps: unknown; envelope_version: number; wrapped_key: string | null };

const SESSION_1 = '11111111-2222-4333-8444-555555555555';
const SESSION_2 = '11111111-2222-4333-8444-555555555556';
const HASH_1 = 'A'.repeat(64);
const HASH_2 = 'B'.repeat(64);
const WRAPPED = 'W'.repeat(342);

function fakeStore() {
  const appUsers = new Map<string, AppUser>([
    ['owner-uid', { email: 'owner@example.test', role: 'manager', active: true, isOwner: true }],
    ['second-uid', { email: 'second@example.test', role: 'manager', active: true, isOwner: false }],
    ['third-uid', { email: 'third@example.test', role: 'manager', active: true, isOwner: false }],
  ]);
  let identities: IdentityRow[] = [];
  let resets: Array<Record<string, unknown>> = [];
  const operations = new Map<string, OperationRow>();
  let staged: Array<Record<string, string>> = [];
  let verifications: Array<Record<string, string>> = [];
  const events: Array<Record<string, unknown>> = [];
  const sessions = new Map<string, SessionRow>([
    [SESSION_1, { id: SESSION_1, key_wraps: null, envelope_version: 1, wrapped_key: 'legacy-1' }],
    [SESSION_2, { id: SESSION_2, key_wraps: null, envelope_version: 1, wrapped_key: 'legacy-2' }],
  ]);
  let failSessionUpdate = false;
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
    if (sql.includes('FROM manager_identities WHERE firebase_uid') && sql.includes("status = 'current'") && !sql.includes('LIMIT 1')) {
      const rows = identities.filter(row => row.firebase_uid === values[0] && row.status === 'current');
      return { rows, rowCount: rows.length };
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
    if (sql.includes('SET recovery_encrypted_private_key = $1')) {
      const row = identities.find(item => item.firebase_uid === values[4] && item.status === 'current');
      if (!row) return { rows: [], rowCount: 0 };
      [row.recovery_encrypted_private_key, row.recovery_salt, row.recovery_iv, row.recovery_kdf_iterations] = values.slice(0, 4);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (sql.includes('SET encrypted_private_key = $1')) {
      const row = identities.find(item => item.firebase_uid === values[4] && item.status === 'current');
      if (!row) return { rows: [], rowCount: 0 };
      [row.encrypted_private_key, row.salt, row.iv, row.kdf_iterations] = values.slice(0, 4);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (sql.includes('SET is_owner = TRUE')) {
      const row = identities.find(item => item.id === values[0] && item.status === 'current');
      if (!row) return { rows: [], rowCount: 0 };
      row.is_owner = true;
      row.admitted = true;
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('SET admitted = $1')) {
      const row = identities.find(item => item.id === values[1] && item.status === 'current');
      if (!row) return { rows: [], rowCount: 0 };
      row.admitted = values[0] === true;
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (sql.includes("SET status = 'retired'")) {
      const row = sql.includes('WHERE firebase_uid')
        ? identities.find(item => item.firebase_uid === values[0] && item.status === 'current')
        : identities.find(item => item.id === values[0]);
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'retired';
      row.retired_at = new Date();
      row.encrypted_private_key = '';
      row.salt = '';
      row.iv = '';
      row.recovery_encrypted_private_key = '';
      row.recovery_salt = '';
      row.recovery_iv = '';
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
    if (sql.includes('SELECT firebase_uid, email, role, is_owner, active FROM app_users')) {
      const user = appUsers.get(String(values[0]));
      if (!user) return { rows: [], rowCount: 0 };
      return { rows: [{ firebase_uid: values[0], email: user.email, role: user.role, is_owner: user.isOwner, active: user.active }], rowCount: 1 };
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
    if (sql.includes('FROM rewrap_operations ORDER BY')) {
      const rows = [...operations.values()];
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
    if (sql.includes('UPDATE app_users SET active = FALSE')) {
      const user = appUsers.get(String(values[0]));
      if (!user?.active) return { rows: [], rowCount: 0 };
      user.active = false;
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
  return {
    database, pool, appUsers, sessions, events,
    identitiesList: () => identities,
    resetsList: () => resets,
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

test('each manager has an independent identity record with owner flag from provisioning', async () => {
  const store = fakeStore();
  const owner = await createIdentity(store, 'owner-uid', 'A');
  const second = await createIdentity(store, 'second-uid', 'B');
  assert.equal(owner.isOwner, true);
  assert.equal(second.isOwner, false);
  // #203: the owner identity starts admitted (genesis invariant); a later
  // manager's identity starts unadmitted until a directory publish lists it.
  assert.equal(owner.admitted, true);
  assert.equal(second.admitted, false);
  assert.notEqual(owner.managerIdentityId, second.managerIdentityId);
  assert.equal((await getCurrentIdentityForUser(store.database, 'owner-uid'))?.managerIdentityId, owner.managerIdentityId);
  assert.equal((await getCurrentIdentityForUser(store.database, 'second-uid'))?.managerIdentityId, second.managerIdentityId);
  assert.equal((await listCurrentManagerIdentities(store.database)).length, 2);
  await assert.rejects(
    createIdentity(store, 'owner-uid', 'C'),
    (error: unknown) => error instanceof Error && error.message.includes('already has a cryptographic identity'),
  );
  // Passphrase and recovery updates touch only the caller's own record.
  await updatePassphraseEnvelope(store.database, 'second-uid', envelope('X'));
  await updateRecoveryEnvelope(store.database, 'second-uid', envelope('Y'));
  const ownerAfter = await getCurrentIdentityForUser(store.database, 'owner-uid');
  const secondAfter = await getCurrentIdentityForUser(store.database, 'second-uid');
  assert.equal(ownerAfter?.passphraseEnvelope.encryptedPrivateKey, 'A'.repeat(1600));
  assert.equal(secondAfter?.passphraseEnvelope.encryptedPrivateKey, 'X'.repeat(1600));
  assert.equal(secondAfter?.recoveryEnvelope?.encryptedPrivateKey, 'Y'.repeat(1600));
  await assert.rejects(updatePassphraseEnvelope(store.database, 'third-uid', envelope('Z')), /no current cryptographic identity/);
});

test('only the designated owner may prepare a rewrap operation', async () => {
  const store = fakeStore();
  const owner = await createIdentity(store, 'owner-uid', 'A');
  const second = await createIdentity(store, 'second-uid', 'B');
  await assert.rejects(
    prepareRewrapOperation(store.database, 'second-uid', {
      kind: 'onboarding',
      targetManagerIdentityIds: [owner.managerIdentityId, second.managerIdentityId],
      sessionIds: [SESSION_1],
    }),
    (error: unknown) => error instanceof Error && error.message.includes('Only the designated owner'),
  );
});

test('a non-owner manager cannot prepare a migration rewrap operation (#188)', async () => {
  const store = fakeStore();
  const owner = await createIdentity(store, 'owner-uid', 'A');
  const second = await createIdentity(store, 'second-uid', 'B');
  await assert.rejects(
    prepareRewrapOperation(store.database, 'second-uid', {
      kind: 'migration',
      targetManagerIdentityIds: [owner.managerIdentityId, second.managerIdentityId],
      sessionIds: [SESSION_1],
    }),
    (error: unknown) => error instanceof IdentityServiceError
      && error.status === 403
      && error.message.includes('Only the designated owner'),
  );
});

test('onboarding rewrap stages, verifies, and commits without touching old wraps until commit', async () => {
  const store = fakeStore();
  const owner = await createIdentity(store, 'owner-uid', 'A');
  const second = await createIdentity(store, 'second-uid', 'B');
  const wrap = (sessionId: string, identity: typeof owner) => ({
    sessionId, managerIdentityId: identity.managerIdentityId, keyId: identity.keyId, wrappedKey: WRAPPED,
  });
  // #203 publish-before-rewrap: the onboarding rewrap runs only after a
  // signed-directory publish admitted both managers (the owner is admitted
  // from creation, so only the joiner flips here).
  await applyDirectoryAdmission(store.database, 'owner-uid', [owner.managerIdentityId, second.managerIdentityId]);
  const operation = await prepareRewrapOperation(store.database, 'owner-uid', {
    kind: 'onboarding',
    targetManagerIdentityIds: [owner.managerIdentityId, second.managerIdentityId],
    sessionIds: [SESSION_1, SESSION_2],
    expectedKeyHashes: { [SESSION_1]: HASH_1, [SESSION_2]: HASH_2 },
  });
  assert.equal(operation.state, 'prepared');
  assert.equal(operation.missingWraps, 4);

  const partial = await uploadRewrapWraps(store.database, 'owner-uid', operation.id, [wrap(SESSION_1, owner)]);
  assert.equal(partial.state, 'prepared');
  assert.equal(partial.missingWraps, 3);
  assert.equal(store.sessions.get(SESSION_1)?.envelope_version, 1);
  assert.equal(store.sessions.get(SESSION_1)?.wrapped_key, 'legacy-1');

  // A wrap claiming the wrong manager key is rejected.
  await assert.rejects(
    uploadRewrapWraps(store.database, 'owner-uid', operation.id, [
      { sessionId: SESSION_1, managerIdentityId: second.managerIdentityId, keyId: owner.keyId, wrappedKey: WRAPPED },
    ]),
    /does not match the target manager public key/,
  );

  const uploaded = await uploadRewrapWraps(store.database, 'owner-uid', operation.id, [
    wrap(SESSION_1, owner), wrap(SESSION_2, owner), wrap(SESSION_1, second), wrap(SESSION_2, second),
  ]);
  assert.equal(uploaded.state, 'wraps-uploaded');
  assert.equal(uploaded.missingWraps, 0);
  // Re-uploading the same wraps is idempotent.
  const reuploaded = await uploadRewrapWraps(store.database, 'owner-uid', operation.id, [wrap(SESSION_1, second)]);
  assert.equal(reuploaded.missingWraps, 0);
  assert.equal(store.sessions.get(SESSION_1)?.envelope_version, 1);

  // Commit before verification is rejected and changes nothing.
  await assert.rejects(commitRewrapOperation(store.pool, 'owner-uid', operation.id), /must be verified/);
  assert.equal(store.sessions.get(SESSION_1)?.envelope_version, 1);

  // Wrong verification hash is rejected; a manager cannot verify for another manager.
  await assert.rejects(
    recordRewrapVerification(store.database, 'second-uid', operation.id, {
      sessionId: SESSION_1, managerIdentityId: second.managerIdentityId, keyHash: HASH_2,
    }),
    /does not match/,
  );
  await assert.rejects(
    recordRewrapVerification(store.database, 'second-uid', operation.id, {
      sessionId: SESSION_1, managerIdentityId: owner.managerIdentityId, keyHash: HASH_1,
    }),
    /only their own/,
  );

  await recordRewrapVerification(store.database, 'owner-uid', operation.id, {
    sessionId: SESSION_1, managerIdentityId: owner.managerIdentityId, keyHash: HASH_1,
  });
  await recordRewrapVerification(store.database, 'owner-uid', operation.id, {
    sessionId: SESSION_2, managerIdentityId: owner.managerIdentityId, keyHash: HASH_2,
  });
  await recordRewrapVerification(store.database, 'second-uid', operation.id, {
    sessionId: SESSION_1, managerIdentityId: second.managerIdentityId, keyHash: HASH_1,
  });
  const almostVerified = await recordRewrapVerification(store.database, 'second-uid', operation.id, {
    sessionId: SESSION_2, managerIdentityId: second.managerIdentityId, keyHash: HASH_2,
  });
  assert.equal(almostVerified.state, 'verified');

  // A non-initiator cannot commit.
  await assert.rejects(commitRewrapOperation(store.pool, 'second-uid', operation.id), /initiated/);

  const committed = await commitRewrapOperation(store.pool, 'owner-uid', operation.id);
  assert.equal(committed.operation.state, 'committed');
  assert.equal(committed.alreadyCommitted, false);
  for (const sessionId of [SESSION_1, SESSION_2]) {
    const row = store.sessions.get(sessionId)!;
    assert.equal(row.envelope_version, 2);
    assert.equal(row.wrapped_key, null);
    assert.equal((row.key_wraps as Array<{ managerIdentityId: string }>).length, 2);
  }
  assert.ok(store.events.some(event => event.action === 'rewrap.committed'));
  assert.ok(store.events.some(event => event.action === 'manager.onboarding'));

  const again = await commitRewrapOperation(store.pool, 'owner-uid', operation.id);
  assert.equal(again.alreadyCommitted, true);
});

test('directory admission flips admitted flags with audit events, and onboarding prepare is gated on admission (#203)', async () => {
  const store = fakeStore();
  const owner = await createIdentity(store, 'owner-uid', 'A');
  const second = await createIdentity(store, 'second-uid', 'B');

  // The joiner is unadmitted: an onboarding rewrap targeting them is
  // rejected with 409 directing the owner to publish first.
  await assert.rejects(
    prepareRewrapOperation(store.database, 'owner-uid', {
      kind: 'onboarding',
      targetManagerIdentityIds: [owner.managerIdentityId, second.managerIdentityId],
      sessionIds: [SESSION_1],
    }),
    (error: unknown) => error instanceof IdentityServiceError
      && error.status === 409
      && /not admitted yet/.test(error.message)
      && /Publish a signed manager directory/.test(error.message),
  );
  // Migration is ungated: it may target the unadmitted joiner.
  const migration = await prepareRewrapOperation(store.database, 'owner-uid', {
    kind: 'migration',
    targetManagerIdentityIds: [owner.managerIdentityId, second.managerIdentityId],
    sessionIds: [SESSION_1],
  });
  assert.equal(migration.state, 'prepared');

  // Publish-equivalent admission: exactly the listed identities flip.
  const admittedResult = await applyDirectoryAdmission(
    store.database, 'owner-uid', [owner.managerIdentityId, second.managerIdentityId],
  );
  assert.deepEqual(admittedResult, { admitted: [second.managerIdentityId], unadmitted: [] });
  assert.equal((await getCurrentIdentityForUser(store.database, 'second-uid'))?.admitted, true);
  assert.ok(store.events.some(event =>
    event.action === 'manager.admission' && event.outcome === 'admitted' && event.target === 'second-uid'));

  // After admission the onboarding rewrap prepares normally.
  const operation = await prepareRewrapOperation(store.database, 'owner-uid', {
    kind: 'onboarding',
    targetManagerIdentityIds: [owner.managerIdentityId, second.managerIdentityId],
    sessionIds: [SESSION_1],
  });
  assert.equal(operation.state, 'prepared');

  // A later publish excluding the joiner unadmits them (audited), while the
  // owner invariant keeps the owner admitted even when not listed.
  const unadmittedResult = await applyDirectoryAdmission(store.database, 'owner-uid', []);
  assert.deepEqual(unadmittedResult, { admitted: [], unadmitted: [second.managerIdentityId] });
  assert.equal((await getCurrentIdentityForUser(store.database, 'second-uid'))?.admitted, false);
  assert.equal((await getCurrentIdentityForUser(store.database, 'owner-uid'))?.admitted, true);
  assert.ok(store.events.some(event =>
    event.action === 'manager.admission' && event.outcome === 'unadmitted' && event.target === 'second-uid'));

  // Re-applying the same admission state is a no-op with no new events.
  const eventCount = store.events.length;
  assert.deepEqual(
    await applyDirectoryAdmission(store.database, 'owner-uid', []),
    { admitted: [], unadmitted: [] },
  );
  assert.equal(store.events.length, eventCount);
});

test('manager removal disables the account at prepare, retiring the identity only after a verified commit that survives a crash', async () => {
  const store = fakeStore();
  const owner = await createIdentity(store, 'owner-uid', 'A');
  const second = await createIdentity(store, 'second-uid', 'B');
  const third = await createIdentity(store, 'third-uid', 'C');
  const wrap = (identity: typeof owner) => ({
    sessionId: SESSION_1, managerIdentityId: identity.managerIdentityId, keyId: identity.keyId, wrappedKey: WRAPPED,
  });
  const operation = await prepareRewrapOperation(store.database, 'owner-uid', {
    kind: 'removal',
    targetManagerIdentityIds: [owner.managerIdentityId, third.managerIdentityId],
    retireManagerIdentityId: second.managerIdentityId,
    sessionIds: [SESSION_1],
    expectedKeyHashes: { [SESSION_1]: HASH_1 },
  });
  // Account disabled immediately; crypto identity still current until commit.
  assert.equal(store.appUsers.get('second-uid')?.active, false);
  assert.ok((await listCurrentManagerIdentities(store.database)).some(item => item.managerIdentityId === second.managerIdentityId));

  await uploadRewrapWraps(store.database, 'owner-uid', operation.id, [wrap(owner), wrap(third)]);
  await recordRewrapVerification(store.database, 'owner-uid', operation.id, {
    sessionId: SESSION_1, managerIdentityId: owner.managerIdentityId, keyHash: HASH_1,
  });
  await recordRewrapVerification(store.database, 'third-uid', operation.id, {
    sessionId: SESSION_1, managerIdentityId: third.managerIdentityId, keyHash: HASH_1,
  });

  // Crash mid-commit: transaction rolls back and records stay accessible as v1.
  store.failNextSessionUpdate();
  await assert.rejects(commitRewrapOperation(store.pool, 'owner-uid', operation.id), /simulated crash/);
  assert.equal(store.sessions.get(SESSION_1)?.envelope_version, 1);
  assert.equal(store.sessions.get(SESSION_1)?.wrapped_key, 'legacy-1');
  assert.equal((await getRewrapOperation(store.database, operation.id)).state, 'verified');
  assert.ok((await listCurrentManagerIdentities(store.database)).some(item => item.managerIdentityId === second.managerIdentityId));

  // Resume: the same commit now succeeds and retires the old identity material.
  const committed = await commitRewrapOperation(store.pool, 'owner-uid', operation.id);
  assert.equal(committed.operation.state, 'committed');
  const row = store.sessions.get(SESSION_1)!;
  assert.equal(row.envelope_version, 2);
  const wraps = row.key_wraps as Array<{ managerIdentityId: string }>;
  assert.deepEqual(wraps.map(item => item.managerIdentityId).sort(), [owner.managerIdentityId, third.managerIdentityId].sort());
  assert.equal(await getCurrentIdentityForUser(store.database, 'second-uid'), null);
  assert.ok(!(await listCurrentManagerIdentities(store.database)).some(item => item.managerIdentityId === second.managerIdentityId));
  assert.ok(store.events.some(event => event.action === 'manager.removal'));
});

test('legacy owner reconciliation fixes a stale identity owner flag without duplicating the identity', async () => {
  const store = fakeStore();
  const owner = await createIdentity(store, 'owner-uid', 'A');
  // Simulate an identity created before the account was flagged as owner.
  const row = store.identitiesList().find(item => item.id === owner.managerIdentityId);
  assert.ok(row);
  row.is_owner = false;
  assert.equal((await listCurrentIdentitiesForUser(store.database, 'owner-uid')).length, 1);
  assert.equal((await getCurrentIdentityForUser(store.database, 'owner-uid'))?.isOwner, false);

  const reconciled = await reconcileLegacyOwnerIdentity(store.database, 'owner-uid', 'provisioning-cli');
  assert.equal(reconciled.flagFixed, true);
  assert.equal(reconciled.needsIdentity, false);
  assert.equal(reconciled.identity?.managerIdentityId, owner.managerIdentityId);
  assert.equal(reconciled.identity?.isOwner, true);
  assert.equal((await listCurrentIdentitiesForUser(store.database, 'owner-uid')).length, 1);
  assert.ok(store.events.some(event => event.action === 'owner.bootstrapped' && event.outcome === 'reconciled'));

  const again = await reconcileLegacyOwnerIdentity(store.database, 'owner-uid', 'provisioning-cli');
  assert.equal(again.flagFixed, false);

  // A non-owner manager cannot be reconciled as owner, and an account with
  // no identity yet reports needsIdentity instead of inventing one.
  await assert.rejects(reconcileLegacyOwnerIdentity(store.database, 'third-uid', 'provisioning-cli'), /designated owner/);
  store.appUsers.get('third-uid')!.isOwner = true;
  const missing = await reconcileLegacyOwnerIdentity(store.database, 'third-uid', 'provisioning-cli');
  assert.equal(missing.needsIdentity, true);
  assert.equal(missing.identity, null);
});

test('key reset displaces the dead identity, then completes through the recovery rewrap (issue #144)', async () => {
  const store = fakeStore();
  const owner = await createIdentity(store, 'owner-uid', 'A');
  const second = await createIdentity(store, 'second-uid', 'B');

  // Guards: non-owner, self-reset, recorder target, unknown account, and a
  // manager with no identity yet are all refused before any displacement.
  await assert.rejects(requestManagerKeyReset(store.database, 'second-uid', 'third-uid'), /designated owner/);
  await assert.rejects(requestManagerKeyReset(store.database, 'owner-uid', 'owner-uid'), /own cryptographic key/);
  store.appUsers.set('recorder-uid', { email: 'recorder@example.test', role: 'recorder', active: true, isOwner: false });
  await assert.rejects(requestManagerKeyReset(store.database, 'owner-uid', 'recorder-uid'), /manager accounts only/);
  await assert.rejects(requestManagerKeyReset(store.database, 'owner-uid', 'missing-uid'), /not found/);
  await assert.rejects(requestManagerKeyReset(store.database, 'owner-uid', 'third-uid'), /no current cryptographic identity/);

  const requested = await requestManagerKeyReset(store.database, 'owner-uid', 'second-uid');
  assert.equal(requested.created, true);
  assert.equal(requested.reset.status, 'awaiting-new-identity');
  assert.equal(requested.reset.displacedManagerIdentityId, second.managerIdentityId);
  // The dead identity is displaced (not current, material cleared) while
  // the login account stays active; the offerable set drops it at once.
  assert.equal(await getCurrentIdentityForUser(store.database, 'second-uid'), null);
  assert.equal(store.appUsers.get('second-uid')?.active, true);
  const displacedRow = store.identitiesList().find(item => item.id === second.managerIdentityId);
  assert.equal(displacedRow?.status, 'displaced');
  assert.equal(displacedRow?.encrypted_private_key, '');
  assert.ok(!(await listCurrentManagerIdentities(store.database)).some(item => item.managerIdentityId === second.managerIdentityId));
  assert.ok(store.events.some(event => event.action === 'manager.key-reset-requested' && event.outcome === 'requested'));

  // Re-requesting while pending is idempotent and audits only once.
  const again = await requestManagerKeyReset(store.database, 'owner-uid', 'second-uid');
  assert.equal(again.created, false);
  assert.equal(again.reset.id, requested.reset.id);
  assert.equal(store.events.filter(event => event.action === 'manager.key-reset-requested').length, 1);

  // The manager creates a fresh identity; the reset now awaits the rewrap.
  const recovered = await createIdentity(store, 'second-uid', 'C');
  assert.equal((await getLatestKeyResetForUser(store.database, 'second-uid'))?.status, 'awaiting-rewrap');
  const awaiting = await listAwaitingRewrapResets(store.database);
  assert.equal(awaiting.length, 1);
  assert.equal(awaiting[0].newManagerIdentityId, recovered.managerIdentityId);

  // A reset-key rewrap must target the new identity and retires nothing.
  await assert.rejects(prepareRewrapOperation(store.database, 'owner-uid', {
    kind: 'reset-key', targetManagerIdentityIds: [owner.managerIdentityId],
    sessionIds: [SESSION_1], retireManagerIdentityId: recovered.managerIdentityId,
  }), /does not retire/);
  await assert.rejects(prepareRewrapOperation(store.database, 'owner-uid', {
    kind: 'reset-key', targetManagerIdentityIds: [owner.managerIdentityId],
    sessionIds: [SESSION_1],
  }), /awaiting a recovery rewrap/);

  const wrap = (identity: typeof owner) => ({
    sessionId: SESSION_1, managerIdentityId: identity.managerIdentityId, keyId: identity.keyId, wrappedKey: WRAPPED,
  });
  const operation = await prepareRewrapOperation(store.database, 'owner-uid', {
    kind: 'reset-key',
    targetManagerIdentityIds: [owner.managerIdentityId, recovered.managerIdentityId],
    sessionIds: [SESSION_1],
    expectedKeyHashes: { [SESSION_1]: HASH_1 },
  });
  await uploadRewrapWraps(store.database, 'owner-uid', operation.id, [wrap(owner), wrap(recovered)]);
  const targeting = await listRewrapOperationsForIdentity(store.database, recovered.managerIdentityId);
  assert.equal(targeting.length, 1);
  assert.equal(targeting[0].id, operation.id);
  await recordRewrapVerification(store.database, 'owner-uid', operation.id, {
    sessionId: SESSION_1, managerIdentityId: owner.managerIdentityId, keyHash: HASH_1,
  });
  await recordRewrapVerification(store.database, 'second-uid', operation.id, {
    sessionId: SESSION_1, managerIdentityId: recovered.managerIdentityId, keyHash: HASH_1,
  });
  // Incomplete until the verified commit: the reset is still awaiting.
  assert.equal((await getLatestKeyResetForUser(store.database, 'second-uid'))?.status, 'awaiting-rewrap');
  const committed = await commitRewrapOperation(store.pool, 'owner-uid', operation.id);
  assert.equal(committed.operation.state, 'committed');
  const completed = await getLatestKeyResetForUser(store.database, 'second-uid');
  assert.equal(completed?.status, 'completed');
  assert.equal(completed?.rewrapOperationId, operation.id);
  assert.ok(completed?.completedAt);
  assert.ok(store.events.some(event => event.action === 'manager.key-reset-completed' && event.outcome === 'committed'));
  const wraps = store.sessions.get(SESSION_1)!.key_wraps as Array<{ managerIdentityId: string }>;
  assert.deepEqual(wraps.map(item => item.managerIdentityId).sort(), [owner.managerIdentityId, recovered.managerIdentityId].sort());
  assert.equal((await listAwaitingRewrapResets(store.database)).length, 0);
});

test('retiring a manager identity for account delete clears it from the current set (issue #144)', async () => {
  const store = fakeStore();
  await createIdentity(store, 'owner-uid', 'A');
  const second = await createIdentity(store, 'second-uid', 'B');
  assert.equal(await retireManagerIdentityForUser(store.database, 'second-uid'), true);
  assert.equal(await getCurrentIdentityForUser(store.database, 'second-uid'), null);
  const row = store.identitiesList().find(item => item.id === second.managerIdentityId);
  assert.equal(row?.status, 'retired');
  assert.equal(row?.encrypted_private_key, '');
  assert.equal(await retireManagerIdentityForUser(store.database, 'second-uid'), false);
});
