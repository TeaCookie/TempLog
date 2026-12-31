import { randomUUID } from 'node:crypto';
import {
  IdentityServiceError,
  computeKeyId,
  getCurrentIdentityForUser,
  getIdentityById,
  getRewrapOperation,
  isDesignatedOwner,
  isValidKeyEnvelope,
  listCurrentManagerIdentities,
  listStagedWrapsForManager,
  reconcileLegacyOwnerIdentity,
  validateExpectedKeyHashes,
  writeSecurityEvent,
  type IdentityDatabase,
  type IdentityPool,
  type ManagerIdentityRecord,
  type RewrapOperationSummary,
} from './manager-identities.js';

/**
 * Exceptional owner recovery and company deletion (issue #70, spec 7.2/7.3).
 *
 * Offline operator seam only: there is deliberately no HTTP route for these
 * functions. The platform operator runs them with direct database access
 * while holding the per-company master recovery key offline (client side,
 * `src/readings/master-recovery.ts`). The master key itself is never passed
 * to, stored by, or accepted from this module or the database; only its
 * ciphertext envelope on the owner identity record lives in the database.
 *
 * Procedure enforced here: a provisioning advance agreement must exist, a
 * pending successor owner identity is created next to the still-current old
 * identity, the #69 rewrap operation (kind `recovery`) covers exactly the
 * retained (non-expired) sessions and the successor plus every remaining
 * authorized manager, every target verifies their own wrap, and only the
 * verified commit promotes the successor and retires the old identity.
 */

export const SINGLE_COMPANY_ID = 'templog-single-company';
export const OWNER_RECOVERY_DISCLOSURE_VERSION = 'master-recovery-v1';
/** Rolling retention measured from the hour slot (spec 9.1; mirrors the sessions router). */
export const SESSION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUCCESSOR_COLUMNS = 'id,firebase_uid,public_key_pem,key_id,is_owner,status,admitted,encrypted_private_key,salt,iv,kdf_iterations,recovery_encrypted_private_key,recovery_salt,recovery_iv,recovery_kdf_iterations,master_recovery_encrypted_private_key,master_recovery_salt,master_recovery_iv,master_recovery_kdf_iterations,created_at,retired_at';

export const OWNER_RECOVERY_SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS owner_recovery_agreements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    firebase_uid TEXT NOT NULL,
    company_id TEXT NOT NULL,
    disclosure_version TEXT NOT NULL,
    consented_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    recorded_by TEXT NOT NULL,
    UNIQUE (firebase_uid, company_id)
  )`,
  `CREATE TABLE IF NOT EXISTS company_tombstones (
    company_id TEXT PRIMARY KEY,
    deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_by TEXT,
    reason TEXT
  )`,
];

export async function ensureOwnerRecoverySchema(database: IdentityDatabase): Promise<void> {
  for (const sql of OWNER_RECOVERY_SCHEMA_SQL) await database.query(sql);
}

export type OwnerRecoveryAgreement = {
  id: string;
  firebaseUid: string;
  companyId: string;
  disclosureVersion: string;
  consentedAt: string;
  recordedBy: string;
};

/**
 * Record the advance agreement captured at provisioning: the owner was told
 * accurately that the operator's offline master key technically enables
 * access to historical data under this exceptional procedure, and consented.
 */
export async function recordOwnerRecoveryAgreement(
  database: IdentityDatabase,
  ownerUid: string,
  options: { recordedBy: string; companyId?: string; disclosureVersion?: string },
): Promise<OwnerRecoveryAgreement> {
  if (!options.recordedBy) throw new IdentityServiceError('Agreement recorder is required', 400);
  if (!(await isDesignatedOwner(database, ownerUid))) {
    throw new IdentityServiceError('Only the designated owner may record an owner recovery agreement', 403);
  }
  const companyId = options.companyId ?? SINGLE_COMPANY_ID;
  const disclosureVersion = options.disclosureVersion ?? OWNER_RECOVERY_DISCLOSURE_VERSION;
  const result = await database.query(
    `INSERT INTO owner_recovery_agreements (firebase_uid,company_id,disclosure_version,recorded_by)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (firebase_uid, company_id) DO UPDATE SET disclosure_version = EXCLUDED.disclosure_version, recorded_by = EXCLUDED.recorded_by, consented_at = NOW()
     RETURNING id::text AS id, firebase_uid, company_id, disclosure_version, consented_at::text AS consented_at, recorded_by`,
    [ownerUid, companyId, disclosureVersion, options.recordedBy],
  );
  const row = result.rows[0];
  if (!row) throw new IdentityServiceError('Could not record the owner recovery agreement', 503);
  await writeSecurityEvent(database, {
    actorUid: options.recordedBy, target: ownerUid, action: 'owner.recovery-agreement', outcome: 'recorded',
  });
  return {
    id: String(row.id), firebaseUid: String(row.firebase_uid), companyId: String(row.company_id),
    disclosureVersion: String(row.disclosure_version),
    consentedAt: row.consented_at ? new Date(String(row.consented_at)).toISOString() : '',
    recordedBy: String(row.recorded_by),
  };
}

export async function getOwnerRecoveryAgreement(
  database: IdentityDatabase,
  ownerUid: string,
  companyId: string = SINGLE_COMPANY_ID,
): Promise<OwnerRecoveryAgreement | null> {
  const result = await database.query(
    'SELECT id::text AS id, firebase_uid, company_id, disclosure_version, consented_at::text AS consented_at, recorded_by FROM owner_recovery_agreements WHERE firebase_uid = $1 AND company_id = $2',
    [ownerUid, companyId],
  );
  if (!result.rows[0]) return null;
  const row = result.rows[0];
  return {
    id: String(row.id), firebaseUid: String(row.firebase_uid), companyId: String(row.company_id),
    disclosureVersion: String(row.disclosure_version),
    consentedAt: row.consented_at ? new Date(String(row.consented_at)).toISOString() : '',
    recordedBy: String(row.recorded_by),
  };
}

export type OwnerBootstrapStatus = {
  ownerUid: string;
  isDesignatedOwner: boolean;
  hasCurrentIdentity: boolean;
  identityIsOwner: boolean;
  hasPassphraseEnvelope: boolean;
  hasRecoveryEnvelope: boolean;
  hasMasterRecoveryEnvelope: boolean;
  hasRecoveryAgreement: boolean;
  agreementDisclosureVersion: string | null;
  keyId: string | null;
  setupComplete: boolean;
  missing: string[];
};

/**
 * Verified first-owner bootstrap state (issue #123). Setup is complete only
 * when every required piece is durably established: the provider-provisioned
 * owner designation, a current cryptographic identity flagged as owner, its
 * passphrase and personal-recovery envelopes, the master-recovery envelope
 * (ciphertext only; the raw master key never reaches the server), and the
 * versioned advance recovery agreement. Metadata only; never returns secrets.
 */
export async function getOwnerBootstrapStatus(
  database: IdentityDatabase,
  ownerUid: string,
): Promise<OwnerBootstrapStatus> {
  const isDesignatedOwnerFlag = await isDesignatedOwner(database, ownerUid);
  const identity = await getCurrentIdentityForUser(database, ownerUid);
  const agreement = await getOwnerRecoveryAgreement(database, ownerUid).catch(() => null);
  const hasPassphraseEnvelope = Boolean(identity?.passphraseEnvelope.encryptedPrivateKey);
  const hasRecoveryEnvelope = Boolean(identity?.recoveryEnvelope?.encryptedPrivateKey);
  const hasMasterRecoveryEnvelope = Boolean(identity?.masterRecoveryEnvelope?.encryptedPrivateKey);
  const missing: string[] = [];
  if (!isDesignatedOwnerFlag) missing.push('owner-designation');
  if (!identity) missing.push('manager-identity');
  else {
    if (!identity.isOwner) missing.push('identity-owner-flag');
    if (!hasPassphraseEnvelope) missing.push('passphrase-envelope');
    if (!hasRecoveryEnvelope) missing.push('recovery-envelope');
    if (!hasMasterRecoveryEnvelope) missing.push('master-recovery-envelope');
  }
  if (!agreement) missing.push('recovery-agreement');
  return {
    ownerUid,
    isDesignatedOwner: isDesignatedOwnerFlag,
    hasCurrentIdentity: Boolean(identity),
    identityIsOwner: identity?.isOwner ?? false,
    hasPassphraseEnvelope,
    hasRecoveryEnvelope,
    hasMasterRecoveryEnvelope,
    hasRecoveryAgreement: Boolean(agreement),
    agreementDisclosureVersion: agreement?.disclosureVersion ?? null,
    keyId: identity?.keyId ?? null,
    setupComplete: missing.length === 0,
    missing,
  };
}

/**
 * Attach the ciphertext master-recovery envelope created during the offline
 * operator handoff (issue #123). The envelope is produced client-side from
 * the owner's private key under the per-company master recovery key; the raw
 * master key is never passed to this function, the server, or the database.
 * Requires the designated owner, the advance agreement, and a current owner
 * identity. Audited as a significant `owner.master-recovery` event.
 */
export async function attachOwnerMasterRecoveryEnvelope(
  database: IdentityDatabase,
  ownerUid: string,
  masterEnvelope: unknown,
  options: { recordedBy: string },
): Promise<ManagerIdentityRecord> {
  if (!options.recordedBy) throw new IdentityServiceError('Agreement recorder is required', 400);
  if (!isValidKeyEnvelope(masterEnvelope)) {
    throw new IdentityServiceError('A valid master recovery envelope is required', 400);
  }
  if (!(await isDesignatedOwner(database, ownerUid))) {
    throw new IdentityServiceError('Only the designated owner may hold a master recovery envelope', 403);
  }
  if (!(await getOwnerRecoveryAgreement(database, ownerUid))) {
    throw new IdentityServiceError('The advance recovery agreement must be recorded before attaching the master recovery envelope', 403);
  }
  const identity = await getCurrentIdentityForUser(database, ownerUid);
  if (!identity) throw new IdentityServiceError('The designated owner has no current cryptographic identity', 400);
  const result = await database.query(
    `UPDATE manager_identities SET master_recovery_encrypted_private_key = $1, master_recovery_salt = $2,
       master_recovery_iv = $3, master_recovery_kdf_iterations = $4, updated_at = NOW()
     WHERE firebase_uid = $5 AND status = 'current' RETURNING id`,
    [
      masterEnvelope.encryptedPrivateKey, masterEnvelope.salt,
      masterEnvelope.iv, masterEnvelope.kdfIterations, ownerUid,
    ],
  );
  if (!result.rowCount) throw new IdentityServiceError('The designated owner has no current cryptographic identity', 400);
  await writeSecurityEvent(database, {
    actorUid: options.recordedBy, target: ownerUid, action: 'owner.master-recovery', outcome: 'attached',
  });
  const refreshed = await getIdentityById(database, identity.managerIdentityId);
  if (!refreshed) throw new IdentityServiceError('Could not load the owner identity after attaching the master recovery envelope', 503);
  return refreshed;
}

/**
 * Mark first-owner bootstrap complete. Fails closed with the missing pieces
 * listed until `getOwnerBootstrapStatus` reports every requirement met, so
 * setup can never be marked complete before identity and recovery material
 * are durably established and verified (issue #123).
 */
export async function verifyOwnerBootstrap(
  database: IdentityDatabase,
  ownerUid: string,
  recordedBy: string,
): Promise<OwnerBootstrapStatus> {
  if (!recordedBy) throw new IdentityServiceError('Agreement recorder is required', 400);
  const status = await getOwnerBootstrapStatus(database, ownerUid);
  if (!status.setupComplete) {
    throw new IdentityServiceError(`Owner bootstrap is incomplete; missing: ${status.missing.join(', ')}`, 409);
  }
  await writeSecurityEvent(database, {
    actorUid: recordedBy, target: ownerUid, action: 'owner.bootstrapped', outcome: 'completed',
  });
  return status;
}

/**
 * Bring a pre-existing test manager account into the owner structure without
 * duplicating identities or touching session payloads (issue #123): fix the
 * stale owner flag on the existing current identity (if any), capture the
 * advance recovery agreement when the legacy account predates it, and report
 * the remaining bootstrap gaps. Retained session access is preserved because
 * no wraps or ciphertext are modified; any later wrap changes go through the
 * owner-authorized rewrap flow.
 */
export async function reconcileLegacyOwner(
  database: IdentityDatabase,
  ownerUid: string,
  recordedBy: string,
): Promise<{ flagFixed: boolean; needsIdentity: boolean; status: OwnerBootstrapStatus }> {
  if (!recordedBy) throw new IdentityServiceError('Agreement recorder is required', 400);
  const reconciliation = await reconcileLegacyOwnerIdentity(database, ownerUid, recordedBy);
  if (!(await getOwnerRecoveryAgreement(database, ownerUid))) {
    await recordOwnerRecoveryAgreement(database, ownerUid, { recordedBy });
  }
  const status = await getOwnerBootstrapStatus(database, ownerUid);
  return { flagFixed: reconciliation.flagFixed, needsIdentity: reconciliation.needsIdentity, status };
}

/**
 * Confirm a pre-existing account is still a recorder after owner bootstrap
 * (issue #123): bootstrap must never promote it to manager or deactivate it.
 * The recorder completes SMS MFA and fetches/pins the current manager
 * public-key set through the ordinary authenticated flows.
 */
export async function verifyRecorderBootstrapState(
  database: IdentityDatabase,
  recorderUid: string,
): Promise<{ uid: string; role: string; active: boolean }> {
  const result = await database.query(
    'SELECT role, active FROM app_users WHERE firebase_uid = $1',
    [recorderUid],
  );
  const row = result.rows[0];
  if (!row) throw new IdentityServiceError('Recorder account not found', 404);
  const role = String(row.role ?? '');
  const active = row.active === true;
  if (role !== 'recorder' || !active) {
    throw new IdentityServiceError('The pre-existing account is no longer an active recorder', 409);
  }
  return { uid: recorderUid, role, active };
}

/**
 * Create the pending successor owner identity for exceptional recovery. The
 * owner has chosen the new passphrase offline with the operator and receives
 * a new personal recovery key for it; this stores only the resulting
 * envelopes. The old identity stays current (and authoritative) until the
 * verified rewrap commit promotes this record.
 */
export async function createSuccessorOwnerIdentity(
  database: IdentityDatabase,
  ownerUid: string,
  input: { publicKeyPem: unknown; passphraseEnvelope: unknown; recoveryEnvelope?: unknown; masterEnvelope?: unknown },
): Promise<ManagerIdentityRecord> {
  if (!(await getOwnerRecoveryAgreement(database, ownerUid))) {
    throw new IdentityServiceError('Exceptional owner recovery requires the advance provisioning agreement', 403);
  }
  const current = await getCurrentIdentityForUser(database, ownerUid);
  if (!current || !current.isOwner) {
    throw new IdentityServiceError('The designated owner has no current cryptographic identity to replace', 400);
  }
  if (typeof input.publicKeyPem !== 'string' ||
    !/^-----BEGIN PUBLIC KEY-----[\s\S]+-----END PUBLIC KEY-----\s*$/.test(input.publicKeyPem) ||
    input.publicKeyPem.length > 2048 ||
    !isValidKeyEnvelope(input.passphraseEnvelope) ||
    (input.recoveryEnvelope !== undefined && input.recoveryEnvelope !== null && !isValidKeyEnvelope(input.recoveryEnvelope)) ||
    (input.masterEnvelope !== undefined && input.masterEnvelope !== null && !isValidKeyEnvelope(input.masterEnvelope))) {
    throw new IdentityServiceError('A valid public key, passphrase envelope, and recovery envelope are required', 400);
  }
  const pending = await database.query(
    "SELECT id FROM manager_identities WHERE firebase_uid = $1 AND status = 'pending' LIMIT 1",
    [ownerUid],
  );
  if (pending.rows[0]) throw new IdentityServiceError('A pending successor owner identity already exists', 409);
  const keyId = computeKeyId(input.publicKeyPem);
  if (keyId === current.keyId) throw new IdentityServiceError('The successor identity must use a new owner key', 400);
  const recovery = isValidKeyEnvelope(input.recoveryEnvelope) ? input.recoveryEnvelope : null;
  const master = isValidKeyEnvelope(input.masterEnvelope) ? input.masterEnvelope : null;
  const result = await database.query(
    `INSERT INTO manager_identities (id,firebase_uid,public_key_pem,key_id,is_owner,status,encrypted_private_key,salt,iv,kdf_iterations,recovery_encrypted_private_key,recovery_salt,recovery_iv,recovery_kdf_iterations,master_recovery_encrypted_private_key,master_recovery_salt,master_recovery_iv,master_recovery_kdf_iterations,admitted)
     VALUES ($1,$2,$3,$4,TRUE,'pending',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,TRUE) RETURNING ${SUCCESSOR_COLUMNS}`,
    [
      randomUUID(), ownerUid, input.publicKeyPem, keyId,
      input.passphraseEnvelope.encryptedPrivateKey, input.passphraseEnvelope.salt, input.passphraseEnvelope.iv, input.passphraseEnvelope.kdfIterations,
      recovery?.encryptedPrivateKey ?? null, recovery?.salt ?? null, recovery?.iv ?? null, recovery?.kdfIterations ?? null,
      master?.encryptedPrivateKey ?? null, master?.salt ?? null, master?.iv ?? null, master?.kdfIterations ?? null,
    ],
  );
  if (!result.rows[0]) throw new IdentityServiceError('Could not create the successor owner identity', 503);
  const created = await getIdentityById(database, String(result.rows[0].id));
  if (!created) throw new IdentityServiceError('Could not create the successor owner identity', 503);
  return created;
}

/** Retained sessions only: hour slot at or after now minus the retention window. Expired sessions are never in scope. */
export async function listRetainedSessions(
  database: IdentityDatabase,
  now: Date = new Date(),
): Promise<Array<{ id: string; hourSlot: string }>> {
  const cutoff = new Date(now.getTime() - SESSION_RETENTION_MS).toISOString();
  const result = await database.query(
    'SELECT id, hour_slot FROM sessions WHERE hour_slot >= $1 ORDER BY hour_slot ASC, id ASC',
    [cutoff],
  );
  return result.rows
    .map(row => ({ id: String(row.id), hourSlot: new Date(String(row.hour_slot)).toISOString() }))
    .filter(row => row.hourSlot >= cutoff);
}

/**
 * Prepare the exceptional-recovery rewrap (kind `recovery`). Operator actor
 * only (offline seam). Requires the advance agreement, the pending successor,
 * and covers exactly: every retained session, and the successor plus every
 * remaining authorized manager. With no retained sessions the operation is
 * vacuously verified so the successor can still be promoted by commit.
 */
export async function prepareOwnerRecoveryOperation(
  database: IdentityDatabase,
  operatorActor: string,
  input: {
    ownerUid: string;
    successorManagerIdentityId: string;
    targetManagerIdentityIds?: unknown;
    sessionIds?: unknown;
    expectedKeyHashes?: unknown;
    now?: Date;
  },
): Promise<RewrapOperationSummary> {
  if (!operatorActor) throw new IdentityServiceError('An operator actor is required', 400);
  if (!(await getOwnerRecoveryAgreement(database, input.ownerUid))) {
    throw new IdentityServiceError('Exceptional owner recovery requires the advance provisioning agreement', 403);
  }
  const oldIdentity = await getCurrentIdentityForUser(database, input.ownerUid);
  if (!oldIdentity || !oldIdentity.isOwner) {
    throw new IdentityServiceError('The designated owner has no current cryptographic identity to replace', 400);
  }
  const successor = await getIdentityById(database, input.successorManagerIdentityId);
  if (!successor || successor.status !== 'pending' || successor.firebaseUid !== input.ownerUid || !successor.isOwner) {
    throw new IdentityServiceError('Successor must be the pending owner identity created for this recovery', 400);
  }
  const activeManagers = await database.query(
    "SELECT firebase_uid FROM app_users WHERE role = 'manager' AND active = TRUE",
    [],
  );
  const activeUids = new Set(activeManagers.rows.map(row => String(row.firebase_uid)));
  const expectedTargets = [successor.managerIdentityId];
  for (const identity of await listCurrentManagerIdentities(database)) {
    if (identity.managerIdentityId === oldIdentity.managerIdentityId) continue;
    if (!activeUids.has(identity.firebaseUid)) continue;
    expectedTargets.push(identity.managerIdentityId);
  }
  let targetManagerIdentityIds = expectedTargets;
  if (input.targetManagerIdentityIds !== undefined) {
    if (!Array.isArray(input.targetManagerIdentityIds) ||
      !input.targetManagerIdentityIds.every(value => typeof value === 'string') ||
      new Set(input.targetManagerIdentityIds).size !== input.targetManagerIdentityIds.length ||
      new Set(input.targetManagerIdentityIds as string[]).size !== expectedTargets.length ||
      !(expectedTargets.every(id => (input.targetManagerIdentityIds as string[]).includes(id)))) {
      throw new IdentityServiceError('Recovery targets must be exactly the successor and the remaining authorized managers', 400);
    }
    targetManagerIdentityIds = input.targetManagerIdentityIds as string[];
  }
  if (targetManagerIdentityIds.includes(oldIdentity.managerIdentityId)) {
    throw new IdentityServiceError('The retiring owner identity must not be a recovery target', 400);
  }
  const retained = await listRetainedSessions(database, input.now ?? new Date());
  const sessionIds = retained.map(row => row.id);
  if (input.sessionIds !== undefined) {
    if (!Array.isArray(input.sessionIds) ||
      !input.sessionIds.every(value => typeof value === 'string' && UUID_PATTERN.test(value)) ||
      new Set(input.sessionIds).size !== input.sessionIds.length ||
      (input.sessionIds as string[]).length !== sessionIds.length ||
      !(sessionIds.every(id => (input.sessionIds as string[]).includes(id)))) {
      throw new IdentityServiceError('Recovery sessions must be exactly the retained sessions; expired sessions are not restored', 400);
    }
  }
  const expectedKeyHashes = validateExpectedKeyHashes(input.expectedKeyHashes, sessionIds);
  const id = randomUUID();
  const state = sessionIds.length ? 'prepared' : 'verified';
  const result = await database.query(
    `INSERT INTO rewrap_operations (id,kind,state,initiated_by,target_manager_identity_ids,session_ids,retire_manager_identity_id,session_key_hashes)
     VALUES ($1,'recovery',$2,$3,$4,$5,$6,$7) RETURNING id,kind,state,initiated_by,target_manager_identity_ids,session_ids,retire_manager_identity_id,session_key_hashes,created_at,committed_at`,
    [id, state, operatorActor, JSON.stringify(targetManagerIdentityIds), JSON.stringify(sessionIds), oldIdentity.managerIdentityId, JSON.stringify(expectedKeyHashes)],
  );
  if (!result.rows[0]) throw new IdentityServiceError('Could not prepare the owner recovery operation', 503);
  await writeSecurityEvent(database, {
    actorUid: operatorActor, target: String(input.successorManagerIdentityId), action: 'owner.recovery', outcome: 'prepared', operationId: id,
  });
  await writeSecurityEvent(database, {
    actorUid: operatorActor, target: String(input.successorManagerIdentityId), action: 'rewrap.started', outcome: 'prepared', operationId: id,
  });
  return getRewrapOperation(database, id);
}

/** Durable-storage check the operator runs before asking for commit: every staged wrap present and every target verification recorded. */
export async function verifyOwnerRecoveryWrapsStored(
  database: IdentityDatabase,
  operationId: string,
): Promise<RewrapOperationSummary & { complete: boolean }> {
  const operation = await getRewrapOperation(database, operationId);
  if (operation.kind !== 'recovery') throw new IdentityServiceError('Operation is not an owner recovery', 400);
  let stored = 0;
  for (const targetId of operation.targetManagerIdentityIds) {
    stored += (await listStagedWrapsForManager(database, operationId, targetId)).length;
  }
  const expectedWraps = operation.sessionIds.length * operation.targetManagerIdentityIds.length;
  const hashesRecorded = operation.sessionIds.every(sessionId => Boolean(operation.sessionKeyHashes[sessionId]));
  return {
    ...operation,
    complete: stored === expectedWraps && operation.missingWraps === 0 &&
      operation.missingVerifications === 0 && hashesRecorded,
  };
}

export type CompanyTombstone = { companyId: string; deletedAt: string; deletedBy: string | null; reason: string | null };

export async function getCompanyTombstone(
  database: IdentityDatabase,
  companyId: string = SINGLE_COMPANY_ID,
): Promise<CompanyTombstone | null> {
  const result = await database.query(
    'SELECT company_id, deleted_at::text AS deleted_at, deleted_by, reason FROM company_tombstones WHERE company_id = $1',
    [companyId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    companyId: String(row.company_id),
    deletedAt: row.deleted_at ? new Date(String(row.deleted_at)).toISOString() : '',
    deletedBy: (row.deleted_by as string | null) ?? null,
    reason: (row.reason as string | null) ?? null,
  };
}

const CLEAR_IDENTITY_MATERIAL_SQL =
  `UPDATE manager_identities SET status = 'retired', retired_at = NOW(),
     encrypted_private_key = '', salt = '', iv = '',
     recovery_encrypted_private_key = '', recovery_salt = '', recovery_iv = '',
     master_recovery_encrypted_private_key = '', master_recovery_salt = '', master_recovery_iv = '', updated_at = NOW()
   WHERE status IN ('current', 'pending')`;

/**
 * Company deletion (spec 7.3, counterpart lifecycle operation). The operator
 * first destroys the offline master recovery material outside the system and
 * attests it here; code cannot verify physical destruction, so the attestation
 * is required before anything is deleted. Then, in one transaction: tombstone
 * the company, delete live session data, and clear/retire all identity
 * recovery material. Security events (including `company.deleted`) are kept
 * indefinitely. Restores reapply the tombstone via purgeTombstonedCompanyData.
 */
export async function deleteCompany(
  pool: IdentityPool,
  actorUid: string,
  input: { masterMaterialDestroyed: boolean; reason?: string; companyId?: string },
): Promise<{ companyId: string; deletedSessions: number; alreadyDeleted: boolean }> {
  if (input.masterMaterialDestroyed !== true) {
    throw new IdentityServiceError('Confirm the offline master recovery material has been destroyed before deleting the company', 400);
  }
  const companyId = input.companyId ?? SINGLE_COMPANY_ID;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const tombstone = await client.query(
      'INSERT INTO company_tombstones (company_id,deleted_by,reason) VALUES ($1,$2,$3) ON CONFLICT (company_id) DO NOTHING RETURNING company_id',
      [companyId, actorUid, input.reason ?? null],
    );
    const alreadyDeleted = !tombstone.rowCount;
    const deleted = await client.query('DELETE FROM sessions');
    await client.query(CLEAR_IDENTITY_MATERIAL_SQL);
    await writeSecurityEvent(client, { actorUid, target: companyId, action: 'company.deleted', outcome: alreadyDeleted ? 'already-deleted' : 'committed' });
    await client.query('COMMIT');
    return { companyId, deletedSessions: deleted.rowCount ?? 0, alreadyDeleted };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* Nothing to roll back after a failed BEGIN. */ }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Restore-time purge (issues #35/#73 seam): after a database restore and
 * before the restored database serves traffic, delete the tombstoned
 * company's live data if the backup predates deletion. Idempotent; a no-op
 * returning `purged: false` when no tombstone exists.
 */
export async function purgeTombstonedCompanyData(
  database: IdentityDatabase,
  companyId: string = SINGLE_COMPANY_ID,
): Promise<{ purged: boolean; deletedSessions: number }> {
  if (!(await getCompanyTombstone(database, companyId))) {
    return { purged: false, deletedSessions: 0 };
  }
  const deleted = await database.query('DELETE FROM sessions');
  await database.query(CLEAR_IDENTITY_MATERIAL_SQL);
  return { purged: true, deletedSessions: deleted.rowCount ?? 0 };
}

