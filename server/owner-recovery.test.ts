import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import {
  commitRewrapOperation,
  computeKeyId,
  createManagerIdentity,
  getCurrentIdentityForUser,
  getIdentityById,
  listCurrentManagerIdentities,
  recordRewrapVerification,
  uploadRewrapWraps,
  type KeyEnvelope,
} from './manager-identities.js';
import {
  attachOwnerMasterRecoveryEnvelope,
  createSuccessorOwnerIdentity,
  deleteCompany,
  getCompanyTombstone,
  getOwnerBootstrapStatus,
  getOwnerRecoveryAgreement,
  prepareOwnerRecoveryOperation,
  purgeTombstonedCompanyData,
  reconcileLegacyOwner,
  recordOwnerRecoveryAgreement,
  verifyOwnerBootstrap,
  verifyOwnerRecoveryWrapsStored,
  verifyRecorderBootstrapState,
} from './owner-recovery.js';

type AppUser = { email: string; role: string; active: boolean; isOwner: boolean };
type SessionRow = { id: string; hour_slot: string; key_wraps: unknown; envelope_version: number; wrapped_key: string | null };

const NOW = new Date('2026-12-12T12:00:00.000Z');
const RETAINED_1 = '11111111-2222-4333-8444-555555555555';
const RETAINED_2 = '11111111-2222-4333-8444-555555555556';
const EXPIRED = '11111111-2222-4333-8444-555555555557';
const HASH_1 = 'A'.repeat(64);
const HASH_2 = 'B'.repeat(64);
const WRAPPED = 'W'.repeat(342);
const OPERATOR = 'platform-operator';

function fakeStore() {
  const appUsers = new Map<string, AppUser>([
    ['owner-uid', { email: 'owner@example.test', role: 'manager', active: true, isOwner: true }],
    ['second-uid', { email: 'second@example.test', role: 'manager', active: true, isOwner: false }],
    ['recorder-uid', { email: 'recorder@example.test', role: 'recorder', active: true, isOwner: false }],
  ]);
  let identities: Array<Record<string, unknown>> = [];
  const operations = new Map<string, Record<string, unknown>>();
  let staged: Array<Record<string, string>> = [];
  let verifications: Array<Record<string, string>> = [];
  const events: Array<Record<string, unknown>> = [];
  const agreements = new Map<string, Record<string, unknown>>();
  const tombstones = new Map<string, Record<string, unknown>>();
  const sessions = new Map<string, SessionRow>([
    [RETAINED_1, { id: RETAINED_1, hour_slot: '2026-12-11T12:00:00.000Z', key_wraps: null, envelope_version: 1, wrapped_key: 'legacy-1' }],
    [RETAINED_2, { id: RETAINED_2, hour_slot: '2026-12-10T12:00:00.000Z', key_wraps: null, envelope_version: 1, wrapped_key: 'legacy-2' }],
    [EXPIRED, { id: EXPIRED, hour_slot: '2026-09-01T12:00:00.000Z', key_wraps: null, envelope_version: 1, wrapped_key: 'legacy-old' }],
  ]);
  let snapshot: string | null = null;

  const takeSnapshot = () => JSON.stringify({
    identities, staged, verifications, operations: [...operations.entries()],
    sessions: [...sessions.entries()], appUsers: [...appUsers.entries()], events,
    agreements: [...agreements.entries()], tombstones: [...tombstones.entries()],
  });
  const restoreSnapshot = (value: string) => {
    const state = JSON.parse(value) as {
      identities: Array<Record<string, unknown>>; staged: Array<Record<string, string>>;
      verifications: Array<Record<string, string>>; operations: Array<[string, Record<string, unknown>]>;
      sessions: Array<[string, SessionRow]>; appUsers: Array<[string, AppUser]>;
      events: Array<Record<string, unknown>>; agreements: Array<[string, Record<string, unknown>]>;
      tombstones: Array<[string, Record<string, unknown>]>;
    };
    identities = state.identities; staged = state.staged; verifications = state.verifications;
    operations.clear(); for (const [k, v] of state.operations) operations.set(k, v);
    sessions.clear(); for (const [k, v] of state.sessions) sessions.set(k, v);
    appUsers.clear(); for (const [k, v] of state.appUsers) appUsers.set(k, v);
    events.length = 0; events.push(...state.events);
    agreements.clear(); for (const [k, v] of state.agreements) agreements.set(k, v);
    tombstones.clear(); for (const [k, v] of state.tombstones) tombstones.set(k, v);
  };

  async function handle(sql: string, values: unknown[] = []): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number }> {
    if (sql.startsWith('CREATE') || sql.startsWith('ALTER') || sql.startsWith('DO ')) return { rows: [], rowCount: 0 };
    if (sql.includes('INSERT INTO security_events')) {
      const [actor_uid, target, action, outcome, operation_id, event_class] = values as string[];
      const id = crypto.randomUUID();
      events.push({ id, actor_uid, target, action, outcome, operation_id, event_class, created_at: new Date() });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (sql.includes('SELECT is_owner FROM app_users')) {
      const user = appUsers.get(String(values[0]));
      const valid = user?.active && user.role === 'manager';
      return { rows: valid ? [{ is_owner: user.isOwner }] : [], rowCount: valid ? 1 : 0 };
    }
    if (sql.includes('SELECT role, active FROM app_users')) {
      const user = appUsers.get(String(values[0]));
      return user ? { rows: [{ role: user.role, active: user.active }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (sql.includes("role = 'manager' AND active = TRUE") && sql.includes('SELECT firebase_uid FROM app_users')) {
      const rows = [...appUsers.entries()].filter(([, u]) => u.active && u.role === 'manager').map(([uid]) => ({ firebase_uid: uid }));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('INSERT INTO owner_recovery_agreements')) {
      const [firebase_uid, company_id, disclosure_version, recorded_by] = values as string[];
      const key = `${firebase_uid}:${company_id}`;
      const row = { id: agreements.get(key)?.id ?? crypto.randomUUID(), firebase_uid, company_id, disclosure_version, recorded_by, consented_at: new Date() };
      agreements.set(key, row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('FROM owner_recovery_agreements')) {
      const row = agreements.get(`${String(values[0])}:${String(values[1])}`);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('INSERT INTO company_tombstones')) {
      const [company_id, deleted_by, reason] = values as string[];
      if (tombstones.has(company_id)) return { rows: [], rowCount: 0 };
      tombstones.set(company_id, { company_id, deleted_by, reason, deleted_at: new Date() });
      return { rows: [{ company_id }], rowCount: 1 };
    }
    if (sql.includes('FROM company_tombstones')) {
      const row = tombstones.get(String(values[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('INSERT INTO manager_identities')) {
      const pending = sql.includes("'pending'");
      const f = (offset: number) => values[offset];
      const row: Record<string, unknown> = pending ? {
        id: f(0), firebase_uid: f(1), public_key_pem: f(2), key_id: f(3), is_owner: true, status: 'pending',
        encrypted_private_key: f(4), salt: f(5), iv: f(6), kdf_iterations: f(7),
        recovery_encrypted_private_key: f(8), recovery_salt: f(9), recovery_iv: f(10), recovery_kdf_iterations: f(11),
        master_recovery_encrypted_private_key: f(12), master_recovery_salt: f(13), master_recovery_iv: f(14), master_recovery_kdf_iterations: f(15),
        created_at: new Date(), retired_at: null,
      } : {
        id: f(0), firebase_uid: f(1), public_key_pem: f(2), key_id: f(3), is_owner: f(4), status: 'current',
        encrypted_private_key: f(5), salt: f(6), iv: f(7), kdf_iterations: f(8),
        recovery_encrypted_private_key: f(9), recovery_salt: f(10), recovery_iv: f(11), recovery_kdf_iterations: f(12),
        master_recovery_encrypted_private_key: f(13), master_recovery_salt: f(14), master_recovery_iv: f(15), master_recovery_kdf_iterations: f(16),
        created_at: new Date(), retired_at: null,
      };
      identities.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes("status = 'pending'") && sql.includes('FROM manager_identities')) {
      const row = identities.find(item => item.firebase_uid === values[0] && item.status === 'pending');
      return { rows: row ? [{ id: row.id }] : [], rowCount: row ? 1 : 0 };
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
    if (sql.includes("WHERE status IN ('current', 'pending')")) {
      let count = 0;
      for (const row of identities) {
        if (row.status === 'current' || row.status === 'pending') {
          row.status = 'retired'; row.retired_at = new Date();
          row.encrypted_private_key = ''; row.salt = ''; row.iv = '';
          row.recovery_encrypted_private_key = ''; row.recovery_salt = ''; row.recovery_iv = '';
          row.master_recovery_encrypted_private_key = ''; row.master_recovery_salt = ''; row.master_recovery_iv = '';
          count++;
        }
      }
      return { rows: [], rowCount: count };
    }
    if (sql.includes('SET is_owner = TRUE')) {
      const row = identities.find(item => item.id === values[0] && item.status === 'current');
      if (!row) return { rows: [], rowCount: 0 };
      row.is_owner = true;
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('master_recovery_encrypted_private_key = $1')) {
      const row = identities.find(item => item.firebase_uid === values[4] && item.status === 'current');
      if (!row) return { rows: [], rowCount: 0 };
      [row.master_recovery_encrypted_private_key, row.master_recovery_salt, row.master_recovery_iv, row.master_recovery_kdf_iterations] = values.slice(0, 4);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (sql.includes("SET status = 'current'")) {
      const row = identities.find(item => item.id === values[0] && item.status === 'pending');
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'current'; row.retired_at = null;
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (sql.includes("SET status = 'retired'")) {
      const row = identities.find(item => item.id === values[0]);
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'retired'; row.retired_at = new Date();
      row.encrypted_private_key = ''; row.salt = ''; row.iv = '';
      row.recovery_encrypted_private_key = ''; row.recovery_salt = ''; row.recovery_iv = '';
      row.master_recovery_encrypted_private_key = ''; row.master_recovery_salt = ''; row.master_recovery_iv = '';
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO rewrap_operations')) {
      const recovery = sql.includes("'recovery'");
      const row: Record<string, unknown> = recovery ? {
        id: values[0], kind: 'recovery', state: values[1], initiated_by: values[2],
        target_manager_identity_ids: JSON.parse(String(values[3])),
        session_ids: JSON.parse(String(values[4])),
        retire_manager_identity_id: values[5],
        session_key_hashes: JSON.parse(String(values[6])),
        created_at: new Date(), committed_at: null,
      } : {
        id: values[0], kind: values[1], state: 'prepared', initiated_by: values[2],
        target_manager_identity_ids: JSON.parse(String(values[3])),
        session_ids: JSON.parse(String(values[4])),
        retire_manager_identity_id: values[5],
        session_key_hashes: JSON.parse(String(values[6])),
        created_at: new Date(), committed_at: null,
      };
      operations.set(String(row.id), row);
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
    if (sql.includes('FROM sessions WHERE hour_slot >=')) {
      const cutoff = String(values[0]);
      const rows = [...sessions.values()].filter(row => row.hour_slot >= cutoff).map(row => ({ id: row.id, hour_slot: row.hour_slot }));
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
    if (sql.trim() === 'DELETE FROM sessions') {
      const count = sessions.size;
      sessions.clear();
      return { rows: [], rowCount: count };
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
  return { database, pool, sessions, events, identitiesList: () => identities };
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
  return createManagerIdentity(store.database, uid, {
    publicKeyPem,
    passphraseEnvelope: envelope(character),
    recoveryEnvelope: envelope(character.toLowerCase()),
    masterEnvelope: envelope('M'),
  });
}

async function setupWithSuccessor() {
  const store = fakeStore();
  const owner = await createIdentity(store, 'owner-uid', 'A');
  const second = await createIdentity(store, 'second-uid', 'B');
  await recordOwnerRecoveryAgreement(store.database, 'owner-uid', { recordedBy: 'provisioning-cli' });
  const successorPem = makePublicKeyPem();
  const successor = await createSuccessorOwnerIdentity(store.database, 'owner-uid', {
    publicKeyPem: successorPem,
    passphraseEnvelope: envelope('N'),
    recoveryEnvelope: envelope('n'),
    masterEnvelope: envelope('M'),
  });
  assert.equal(successor.status, 'pending');
  assert.equal(successor.keyId, computeKeyId(successorPem));
  return { store, owner, second, successor };
}

test('advance agreement is recorded at provisioning and gates successor creation', async () => {
  const store = fakeStore();
  const owner = await createIdentity(store, 'owner-uid', 'A');
  await createIdentity(store, 'second-uid', 'B');
  assert.equal(await getOwnerRecoveryAgreement(store.database, 'owner-uid'), null);
  const pem = makePublicKeyPem();
  await assert.rejects(
    createSuccessorOwnerIdentity(store.database, 'owner-uid', { publicKeyPem: pem, passphraseEnvelope: envelope('N') }),
    /advance provisioning agreement/,
  );
  await assert.rejects(
    recordOwnerRecoveryAgreement(store.database, 'second-uid', { recordedBy: 'provisioning-cli' }),
    /designated owner/,
  );
  const agreement = await recordOwnerRecoveryAgreement(store.database, 'owner-uid', { recordedBy: 'provisioning-cli' });
  assert.equal(agreement.firebaseUid, 'owner-uid');
  assert.equal(agreement.disclosureVersion, 'master-recovery-v1');
  assert.ok(store.events.some(event => event.action === 'owner.recovery-agreement' && event.event_class === 'significant'));

  const successor = await createSuccessorOwnerIdentity(store.database, 'owner-uid', {
    publicKeyPem: pem, passphraseEnvelope: envelope('N'), recoveryEnvelope: envelope('n'),
  });
  assert.equal(successor.status, 'pending');
  assert.equal((await getCurrentIdentityForUser(store.database, 'owner-uid'))?.managerIdentityId, owner.managerIdentityId);
  assert.ok(!(await listCurrentManagerIdentities(store.database)).some(item => item.managerIdentityId === successor.managerIdentityId));
  await assert.rejects(
    createSuccessorOwnerIdentity(store.database, 'owner-uid', { publicKeyPem: makePublicKeyPem(), passphraseEnvelope: envelope('X') }),
    /already exists/,
  );
});

test('exceptional recovery rewraps retained sessions, verifies every wrap, then promotes successor and retires old identity', async () => {
  const { store, owner, second, successor } = await setupWithSuccessor();
  // Expired session in the requested set is rejected; targets must be exact.
  await assert.rejects(
    prepareOwnerRecoveryOperation(store.database, OPERATOR, {
      ownerUid: 'owner-uid', successorManagerIdentityId: successor.managerIdentityId,
      sessionIds: [RETAINED_1, RETAINED_2, EXPIRED], now: NOW,
    }),
    /expired sessions are not restored/,
  );
  await assert.rejects(
    prepareOwnerRecoveryOperation(store.database, OPERATOR, {
      ownerUid: 'owner-uid', successorManagerIdentityId: successor.managerIdentityId,
      targetManagerIdentityIds: [successor.managerIdentityId], now: NOW,
    }),
    /remaining authorized managers/,
  );

  const operation = await prepareOwnerRecoveryOperation(store.database, OPERATOR, {
    ownerUid: 'owner-uid',
    successorManagerIdentityId: successor.managerIdentityId,
    expectedKeyHashes: { [RETAINED_1]: HASH_1, [RETAINED_2]: HASH_2 },
    now: NOW,
  });
  assert.equal(operation.kind, 'recovery');
  assert.deepEqual([...operation.sessionIds].sort(), [RETAINED_1, RETAINED_2].sort());
  assert.deepEqual(
    [...operation.targetManagerIdentityIds].sort(),
    [second.managerIdentityId, successor.managerIdentityId].sort(),
  );
  assert.equal(operation.retireManagerIdentityId, owner.managerIdentityId);

  const wrap = (sessionId: string, identity: { managerIdentityId: string; keyId: string }) => ({
    sessionId, managerIdentityId: identity.managerIdentityId, keyId: identity.keyId, wrappedKey: WRAPPED,
  });
  const allWraps = [wrap(RETAINED_1, successor), wrap(RETAINED_2, successor), wrap(RETAINED_1, second), wrap(RETAINED_2, second)];

  await assert.rejects(uploadRewrapWraps(store.database, 'second-uid', operation.id, allWraps), /initiated/);
  const uploaded = await uploadRewrapWraps(store.database, OPERATOR, operation.id, allWraps);
  assert.equal(uploaded.state, 'wraps-uploaded');
  assert.equal(uploaded.missingWraps, 0);
  // Old wraps stay authoritative while staging.
  assert.equal(store.sessions.get(RETAINED_1)?.envelope_version, 1);

  const storedBeforeVerify = await verifyOwnerRecoveryWrapsStored(store.database, operation.id);
  assert.equal(storedBeforeVerify.complete, false);

  // Commit before full verification changes nothing.
  await assert.rejects(commitRewrapOperation(store.pool, OPERATOR, operation.id), /must be verified/);
  assert.equal((await getCurrentIdentityForUser(store.database, 'owner-uid'))?.managerIdentityId, owner.managerIdentityId);
  assert.equal((await getIdentityById(store.database, successor.managerIdentityId))?.status, 'pending');

  for (const sessionId of [RETAINED_1, RETAINED_2]) {
    await recordRewrapVerification(store.database, 'owner-uid', operation.id, {
      sessionId, managerIdentityId: successor.managerIdentityId, keyHash: sessionId === RETAINED_1 ? HASH_1 : HASH_2,
    });
    await recordRewrapVerification(store.database, 'second-uid', operation.id, {
      sessionId, managerIdentityId: second.managerIdentityId, keyHash: sessionId === RETAINED_1 ? HASH_1 : HASH_2,
    });
  }
  const stored = await verifyOwnerRecoveryWrapsStored(store.database, operation.id);
  assert.equal(stored.complete, true);
  assert.equal(stored.state, 'verified');

  await assert.rejects(commitRewrapOperation(store.pool, 'second-uid', operation.id), /initiated/);
  const committed = await commitRewrapOperation(store.pool, OPERATOR, operation.id);
  assert.equal(committed.operation.state, 'committed');
  assert.equal(committed.alreadyCommitted, false);

  // Successor promoted, old identity retired with material cleared.
  assert.equal((await getCurrentIdentityForUser(store.database, 'owner-uid'))?.managerIdentityId, successor.managerIdentityId);
  const oldAfter = await getIdentityById(store.database, owner.managerIdentityId);
  assert.equal(oldAfter?.status, 'retired');
  assert.equal(oldAfter?.passphraseEnvelope.encryptedPrivateKey, '');
  assert.equal(oldAfter?.masterRecoveryEnvelope?.encryptedPrivateKey ?? '', '');

  for (const sessionId of [RETAINED_1, RETAINED_2]) {
    const row = store.sessions.get(sessionId)!;
    assert.equal(row.envelope_version, 2);
    assert.equal(row.wrapped_key, null);
    assert.deepEqual(
      (row.key_wraps as Array<{ managerIdentityId: string }>).map(item => item.managerIdentityId).sort(),
      [second.managerIdentityId, successor.managerIdentityId].sort(),
    );
  }
  // Expired session untouched (not restored, not rewrapped).
  assert.equal(store.sessions.get(EXPIRED)?.envelope_version, 1);
  assert.equal(store.sessions.get(EXPIRED)?.wrapped_key, 'legacy-old');

  const recoveryEvents = store.events.filter(event => event.action === 'owner.recovery');
  assert.ok(recoveryEvents.length >= 2);
  assert.ok(recoveryEvents.every(event => event.event_class === 'significant'));
  assert.ok(store.events.some(event => event.action === 'rewrap.committed'));
  assert.ok(store.events.some(event => event.action === 'owner.master-recovery'));

  const again = await commitRewrapOperation(store.pool, OPERATOR, operation.id);
  assert.equal(again.alreadyCommitted, true);
});

test('recovery with no retained sessions still promotes the successor at commit', async () => {
  const { store, owner, successor } = await setupWithSuccessor();
  store.sessions.delete(RETAINED_1);
  store.sessions.delete(RETAINED_2);
  const operation = await prepareOwnerRecoveryOperation(store.database, OPERATOR, {
    ownerUid: 'owner-uid', successorManagerIdentityId: successor.managerIdentityId, now: NOW,
  });
  assert.deepEqual(operation.sessionIds, []);
  assert.equal(operation.state, 'verified');
  const committed = await commitRewrapOperation(store.pool, OPERATOR, operation.id);
  assert.equal(committed.operation.state, 'committed');
  assert.equal((await getCurrentIdentityForUser(store.database, 'owner-uid'))?.managerIdentityId, successor.managerIdentityId);
  assert.equal((await getIdentityById(store.database, owner.managerIdentityId))?.status, 'retired');
});

test('company deletion requires master-material destruction attestation, tombstones, deletes live data, and purge reapplies after restore', async () => {
  const { store, owner } = await setupWithSuccessor();
  await assert.rejects(
    deleteCompany(store.pool, OPERATOR, { masterMaterialDestroyed: false }),
    /destroyed/,
  );
  assert.equal(store.sessions.size, 3);
  assert.equal(await getCompanyTombstone(store.database), null);

  const deleted = await deleteCompany(store.pool, OPERATOR, { masterMaterialDestroyed: true, reason: 'teardown' });
  assert.equal(deleted.alreadyDeleted, false);
  assert.equal(deleted.deletedSessions, 3);
  assert.equal(store.sessions.size, 0);
  const tombstone = await getCompanyTombstone(store.database);
  assert.equal(tombstone?.companyId, 'templog-single-company');
  assert.equal(tombstone?.deletedBy, OPERATOR);
  const oldAfter = await getIdentityById(store.database, owner.managerIdentityId);
  assert.equal(oldAfter?.status, 'retired');
  assert.equal(oldAfter?.passphraseEnvelope.encryptedPrivateKey, '');
  assert.ok(store.events.some(event => event.action === 'company.deleted' && event.event_class === 'significant'));

  // Simulated restore: a pre-deletion backup reintroduces a session row.
  store.sessions.set(RETAINED_1, {
    id: RETAINED_1, hour_slot: '2026-12-11T12:00:00.000Z', key_wraps: null, envelope_version: 1, wrapped_key: 'legacy-1',
  });
  const purged = await purgeTombstonedCompanyData(store.database);
  assert.equal(purged.purged, true);
  assert.equal(purged.deletedSessions, 1);
  assert.equal(store.sessions.size, 0);
  const purgedAgain = await purgeTombstonedCompanyData(store.database);
  assert.equal(purgedAgain.purged, true);
  assert.equal(purgedAgain.deletedSessions, 0);

  const fresh = fakeStore();
  assert.deepEqual(await purgeTombstonedCompanyData(fresh.database), { purged: false, deletedSessions: 0 });
  assert.equal(fresh.sessions.size, 3);
});

test('fresh owner bootstrap completes only after identity, recovery material, master envelope, and agreement are all established', async () => {
  const store = fakeStore();
  // Owner completes cryptographic identity setup first (no master envelope yet).
  const identity = await createManagerIdentity(store.database, 'owner-uid', {
    publicKeyPem: makePublicKeyPem(),
    passphraseEnvelope: envelope('A'),
    recoveryEnvelope: envelope('a'),
  });
  assert.equal(identity.isOwner, true);

  let status = await getOwnerBootstrapStatus(store.database, 'owner-uid');
  assert.equal(status.setupComplete, false);
  assert.deepEqual(status.missing, ['master-recovery-envelope', 'recovery-agreement']);
  await assert.rejects(verifyOwnerBootstrap(store.database, 'owner-uid', 'provisioning-cli'), /incomplete; missing: master-recovery-envelope, recovery-agreement/);
  assert.ok(!store.events.some(event => event.action === 'owner.bootstrapped' && event.outcome === 'completed'));

  // The master envelope cannot be attached before the advance agreement.
  await assert.rejects(
    attachOwnerMasterRecoveryEnvelope(store.database, 'owner-uid', envelope('M'), { recordedBy: 'provisioning-cli' }),
    /advance recovery agreement/,
  );
  await recordOwnerRecoveryAgreement(store.database, 'owner-uid', { recordedBy: 'provisioning-cli' });

  // A non-owner manager cannot hold a master recovery envelope.
  await createIdentity(store, 'second-uid', 'B');
  await assert.rejects(
    attachOwnerMasterRecoveryEnvelope(store.database, 'second-uid', envelope('M'), { recordedBy: 'provisioning-cli' }),
    /designated owner/,
  );

  const attached = await attachOwnerMasterRecoveryEnvelope(store.database, 'owner-uid', envelope('M'), { recordedBy: 'provisioning-cli' });
  assert.equal(attached.masterRecoveryEnvelope?.encryptedPrivateKey, 'M'.repeat(1600));
  assert.ok(store.events.some(event => event.action === 'owner.master-recovery' && event.outcome === 'attached' && event.event_class === 'significant'));

  status = await getOwnerBootstrapStatus(store.database, 'owner-uid');
  assert.equal(status.setupComplete, true);
  assert.deepEqual(status.missing, []);
  assert.equal(status.agreementDisclosureVersion, 'master-recovery-v1');
  const verified = await verifyOwnerBootstrap(store.database, 'owner-uid', 'provisioning-cli');
  assert.equal(verified.setupComplete, true);
  assert.ok(store.events.some(event => event.action === 'owner.bootstrapped' && event.outcome === 'completed' && event.event_class === 'significant'));
  // Audit rows carry metadata only, never envelope material.
  assert.equal(JSON.stringify(store.events).includes('M'.repeat(1600)), false);
});

test('legacy test manager reconciles as designated owner without duplicate identities or session changes', async () => {
  const store = fakeStore();
  const legacy = await createManagerIdentity(store.database, 'owner-uid', {
    publicKeyPem: makePublicKeyPem(),
    passphraseEnvelope: envelope('A'),
    recoveryEnvelope: envelope('a'),
  });
  // Simulate pre-flag creation: the identity row predates is_owner provisioning.
  const row = store.identitiesList().find(item => item.id === legacy.managerIdentityId);
  assert.ok(row);
  row.is_owner = false;
  assert.equal((await getOwnerBootstrapStatus(store.database, 'owner-uid')).missing.includes('identity-owner-flag'), true);

  const sessionsBefore = JSON.stringify([...store.sessions.entries()]);
  const result = await reconcileLegacyOwner(store.database, 'owner-uid', 'provisioning-cli');
  assert.equal(result.flagFixed, true);
  assert.equal(result.needsIdentity, false);
  assert.equal(result.status.identityIsOwner, true);
  assert.equal(result.status.hasRecoveryAgreement, true);
  assert.equal((await listCurrentManagerIdentities(store.database)).filter(item => item.firebaseUid === 'owner-uid').length, 1);
  assert.ok(store.events.some(event => event.action === 'owner.bootstrapped' && event.outcome === 'reconciled'));
  // Retained sessions and their wraps are untouched by reconciliation.
  assert.equal(JSON.stringify([...store.sessions.entries()]), sessionsBefore);
  assert.equal(store.sessions.get(RETAINED_1)?.envelope_version, 1);

  // Reconciling again is a no-op flag-wise and keeps exactly one identity.
  const again = await reconcileLegacyOwner(store.database, 'owner-uid', 'provisioning-cli');
  assert.equal(again.flagFixed, false);
  assert.equal((await listCurrentManagerIdentities(store.database)).filter(item => item.firebaseUid === 'owner-uid').length, 1);

  // A non-owner account cannot be reconciled as owner.
  await assert.rejects(reconcileLegacyOwner(store.database, 'second-uid', 'provisioning-cli'), /designated owner/);
});

test('legacy reconcile reports a missing identity and blocks on duplicate current identities', async () => {
  const store = fakeStore();
  const missing = await reconcileLegacyOwner(store.database, 'owner-uid', 'provisioning-cli');
  assert.equal(missing.needsIdentity, true);
  assert.equal(missing.flagFixed, false);
  assert.equal(missing.status.setupComplete, false);
  assert.ok(missing.status.missing.includes('manager-identity'));

  const duplicate = fakeStore();
  const first = await createIdentity(duplicate, 'owner-uid', 'A');
  duplicate.identitiesList().push({ ...duplicate.identitiesList().find(item => item.id === first.managerIdentityId), id: crypto.randomUUID() });
  await assert.rejects(reconcileLegacyOwner(duplicate.database, 'owner-uid', 'provisioning-cli'), /Multiple current manager identities/);
});

test('recorder bootstrap state requires the pre-existing account to remain an active recorder', async () => {
  const store = fakeStore();
  assert.deepEqual(await verifyRecorderBootstrapState(store.database, 'recorder-uid'), {
    uid: 'recorder-uid', role: 'recorder', active: true,
  });
  await assert.rejects(verifyRecorderBootstrapState(store.database, 'owner-uid'), /no longer an active recorder/);
  await assert.rejects(verifyRecorderBootstrapState(store.database, 'missing-uid'), /not found/);
});
