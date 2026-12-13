import {
  IdentityServiceError,
  getCurrentIdentityForUser,
  getIdentityById,
  getMasterRecoveryAgreement,
  isDesignatedOwner,
  prepareRewrapOperation,
  writeSecurityEvent,
  type IdentityDatabase,
  type IdentityPool,
  type RewrapOperationSummary,
} from './manager-identities.js';

/**
 * Exceptional owner recovery and company deletion (issue #70, spec Sections
 * 7.2 and 7.3). Single-company deployment (spec Section 1): there is one
 * company, one designated owner, and one offline per-company master key.
 *
 * Master-key custody stays outside this server: the master key is physically
 * held by the operator, never in the database or server configuration, and
 * no function here accepts key material. The operator works offline with the
 * master key, produces wraps for the new owner identity and the remaining
 * managers, and only recipient IDs, key IDs, wrapped keys, and raw-key
 * hashes ever reach the server (the #69 rewrap staging surface). This module
 * owns everything server-side around that: the advance agreement recorded at
 * provisioning, the retained-session scope (expired sessions are never
 * restored), the pending-successor lifecycle, the significant audit events,
 * company deletion, and the tombstone that restore-time purge enforces.
 */

export const SESSION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const SINGLE_COMPANY_KEY = 'single';
export const MASTER_RECOVERY_ACTION = 'owner.master-recovery';
export const COMPANY_DELETED_ACTION = 'company.deleted';

/** DDL owned by this module; the readings router runs it during schema setup. */
export const OWNER_RECOVERY_SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS company_tombstones (
    company_key TEXT PRIMARY KEY,
    deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    master_material_destroyed_at TIMESTAMPTZ,
    deleted_by TEXT
  )`,
  'ALTER TABLE app_users ADD COLUMN IF NOT EXISTS master_recovery_agreed_at TIMESTAMPTZ',
  'ALTER TABLE app_users ADD COLUMN IF NOT EXISTS master_recovery_disclosure_version TEXT',
];

const RETIRE_IDENTITY_SQL = `UPDATE manager_identities SET status = 'retired', retired_at = NOW(),
  encrypted_private_key = '', salt = '', iv = '',
  recovery_encrypted_private_key = '', recovery_salt = '', recovery_iv = '', updated_at = NOW()
  WHERE id = $1 AND status = 'current'`;
const PROMOTE_SUCCESSOR_SQL = "UPDATE manager_identities SET status = 'current', is_owner = TRUE, updated_at = NOW() WHERE id = $1 AND status = 'pending'";
const DESTROY_IDENTITY_MATERIAL_SQL = `UPDATE manager_identities SET status = 'retired', retired_at = COALESCE(retired_at, NOW()),
  encrypted_private_key = '', salt = '', iv = '',
  recovery_encrypted_private_key = '', recovery_salt = '', recovery_iv = '', updated_at = NOW()
  WHERE status IN ('current', 'pending')`;

export type RetainedSession = { id: string; hourSlot: string };

/**
 * Retained sessions eligible for rewrapping: hour slots inside the rolling
 * 90-day window (spec Section 9.1, measured from the start of the hour slot)
 * that still carry key material. Expired sessions are excluded here and must
 * never be restored by exceptional recovery, however they are requested.
 */
export async function listRetainedSessions(
  database: IdentityDatabase,
  now: Date = new Date(),
): Promise<RetainedSession[]> {
  const cutoff = new Date(now.getTime() - SESSION_RETENTION_MS).toISOString();
  const result = await database.query(
    `SELECT id, hour_slot FROM sessions
     WHERE hour_slot >= $1 AND (wrapped_key IS NOT NULL OR key_wraps IS NOT NULL)
     ORDER BY hour_slot ASC, id ASC`,
    [cutoff],
  );
  return result.rows.map(row => ({
    id: String(row.id),
    hourSlot: new Date(String(row.hour_slot)).toISOString(),
  }));
}

/** Require the designated owner and their recorded advance agreement (spec 7.2). */
export async function requireMasterRecoveryAgreement(database: IdentityDatabase, uid: string) {
  if (!(await isDesignatedOwner(database, uid))) {
    throw new IdentityServiceError('Only the designated owner may use exceptional master recovery', 403);
  }
  const agreement = await getMasterRecoveryAgreement(database, uid);
  if (!agreement?.agreedAt) {
    throw new IdentityServiceError('Exceptional owner recovery requires the advance master-recovery agreement recorded during provisioning', 403);
  }
  return agreement;
}

export type ExceptionalOwnerRecoveryInput = {
  successorOwnerIdentityId: string;
  /** Remaining authorized managers (current identities); successor and old owner excluded. */
  remainingManagerIdentityIds: string[];
  /** Optional explicit scope; when given it must be exactly the retained set. */
  sessionIds?: string[];
  expectedKeyHashes?: Record<string, string>;
  now?: Date;
};

export type ExceptionalOwnerRecovery = {
  operation: RewrapOperationSummary | null;
  successorOwnerIdentityId: string;
  retiredManagerIdentityId: string;
  retainedSessionIds: string[];
  /** True when no retained sessions existed and the successor was promoted directly. */
  directCompletion: boolean;
};

/**
 * Prepare exceptional owner recovery for the designated owner (spec 7.2).
 * The caller is the owner account (account sign-in is separate from the lost
 * cryptographic passphrase); the operator supplies wraps derived offline
 * with the master key through the staged rewrap surface. Scope is exactly
 * the retained sessions: an explicit list that omits retained sessions or
 * names expired/unknown ones is rejected, so expired data is never restored
 * and no retained session is left wrapped only for the retired identity.
 * With zero retained sessions there is nothing to rewrap, so the old
 * identity is retired and the successor promoted directly (idempotently).
 */
export async function prepareExceptionalOwnerRecovery(
  database: IdentityDatabase,
  actorUid: string,
  input: ExceptionalOwnerRecoveryInput,
): Promise<ExceptionalOwnerRecovery> {
  await requireMasterRecoveryAgreement(database, actorUid);
  const oldIdentity = await getCurrentIdentityForUser(database, actorUid);
  if (!oldIdentity || !oldIdentity.isOwner) {
    throw new IdentityServiceError('The designated owner has no current owner identity to recover', 409);
  }
  const successor = await getIdentityById(database, input.successorOwnerIdentityId);
  if (!successor || successor.status !== 'pending' || successor.firebaseUid !== actorUid) {
    throw new IdentityServiceError('Successor owner identity is not the pending successor for this owner', 400);
  }
  if (input.remainingManagerIdentityIds.some(id =>
    typeof id !== 'string' || !id || id === successor.managerIdentityId || id === oldIdentity.managerIdentityId)) {
    throw new IdentityServiceError('Remaining managers must exclude the successor and the retiring owner identity', 400);
  }
  const retained = await listRetainedSessions(database, input.now ?? new Date());
  const retainedIds = retained.map(session => session.id);
  if (input.sessionIds !== undefined) {
    const requested = input.sessionIds;
    const valid = Array.isArray(requested) &&
      requested.every(id => typeof id === 'string' && id.length > 0) &&
      new Set(requested).size === requested.length &&
      requested.length === retainedIds.length &&
      requested.every(id => retainedIds.includes(id));
    if (!valid) {
      throw new IdentityServiceError('Session scope must be exactly the retained sessions; expired sessions are not restored and unknown sessions are rejected', 400);
    }
  }
  if (!retainedIds.length) {
    await database.query(RETIRE_IDENTITY_SQL, [oldIdentity.managerIdentityId]);
    const promoted = await database.query(PROMOTE_SUCCESSOR_SQL, [successor.managerIdentityId]);
    if (!promoted.rowCount) {
      const nowCurrent = await getIdentityById(database, successor.managerIdentityId);
      if (!nowCurrent || nowCurrent.status !== 'current') {
        throw new IdentityServiceError('Successor owner identity is not pending', 409);
      }
    }
    await writeSecurityEvent(database, {
      actorUid, target: oldIdentity.managerIdentityId,
      action: MASTER_RECOVERY_ACTION, outcome: 'started',
    });
    await writeSecurityEvent(database, {
      actorUid, target: oldIdentity.managerIdentityId,
      action: MASTER_RECOVERY_ACTION, outcome: 'committed',
    });
    return {
      operation: null,
      successorOwnerIdentityId: successor.managerIdentityId,
      retiredManagerIdentityId: oldIdentity.managerIdentityId,
      retainedSessionIds: [],
      directCompletion: true,
    };
  }
  const operation = await prepareRewrapOperation(database, actorUid, {
    kind: 'recovery',
    targetManagerIdentityIds: [successor.managerIdentityId, ...input.remainingManagerIdentityIds],
    sessionIds: retainedIds,
    retireManagerIdentityId: oldIdentity.managerIdentityId,
    successorOwnerIdentityId: successor.managerIdentityId,
    expectedKeyHashes: input.expectedKeyHashes,
  });
  await writeSecurityEvent(database, {
    actorUid, target: oldIdentity.managerIdentityId,
    action: MASTER_RECOVERY_ACTION, outcome: 'started', operationId: operation.id,
  });
  return {
    operation,
    successorOwnerIdentityId: successor.managerIdentityId,
    retiredManagerIdentityId: oldIdentity.managerIdentityId,
    retainedSessionIds: retainedIds,
    directCompletion: false,
  };
}

export async function isCompanyTombstoned(
  database: IdentityDatabase,
  companyKey: string = SINGLE_COMPANY_KEY,
): Promise<boolean> {
  const result = await database.query('SELECT company_key FROM company_tombstones WHERE company_key = $1', [companyKey]);
  return result.rows.length > 0;
}

export type CompanyDeletionResult = {
  companyKey: string;
  deletedSessions: number;
  destroyedIdentityMaterial: number;
};

/**
 * Company deletion, the teardown counterpart for the single-company
 * deployment (spec 7.3). Server-side only (operator procedure, like manager
 * provisioning): destroys the server-held recovery material, deletes live
 * session data, deactivates every account, writes the tombstone, and audits
 * `company.deleted` as significant. The physical master key lives offline
 * with the operator, so the operator must attest its destruction with
 * `masterMaterialDestroyed: true` in the same coordinated procedure; without
 * that attestation nothing is deleted and deleted data could otherwise stay
 * recoverable through the master key. Provider backups may still hold copies
 * (spec 9.2); the tombstone is what makes restore-time purge remove them
 * before availability (see `enforceCompanyTombstone`, #35/#73).
 */
export async function deleteCompany(
  pool: IdentityPool,
  actorUid: string,
  input: { masterMaterialDestroyed: boolean; now?: Date; companyKey?: string },
): Promise<CompanyDeletionResult> {
  if (input.masterMaterialDestroyed !== true) {
    throw new IdentityServiceError('Company deletion requires attested destruction of the offline master recovery material', 400);
  }
  const companyKey = input.companyKey ?? SINGLE_COMPANY_KEY;
  const now = (input.now ?? new Date()).toISOString();
  const client = await pool.connect();
  try {
    for (const sql of OWNER_RECOVERY_SCHEMA_SQL) await client.query(sql);
    await client.query('BEGIN');
    if (!(await isDesignatedOwner(client, actorUid))) {
      throw new IdentityServiceError('Only the designated owner may delete the company', 403);
    }
    await client.query(
      `INSERT INTO company_tombstones (company_key,deleted_at,master_material_destroyed_at,deleted_by)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (company_key) DO UPDATE SET deleted_at = EXCLUDED.deleted_at,
         master_material_destroyed_at = EXCLUDED.master_material_destroyed_at, deleted_by = EXCLUDED.deleted_by`,
      [companyKey, now, now, actorUid],
    );
    const deletedSessions = await client.query('DELETE FROM sessions');
    const destroyed = await client.query(DESTROY_IDENTITY_MATERIAL_SQL);
    await client.query('UPDATE app_users SET active = FALSE, updated_at = NOW() WHERE active = TRUE');
    await writeSecurityEvent(client, {
      actorUid, target: companyKey, action: COMPANY_DELETED_ACTION, outcome: 'committed',
    });
    await client.query('COMMIT');
    return {
      companyKey,
      deletedSessions: deletedSessions.rowCount ?? 0,
      destroyedIdentityMaterial: destroyed.rowCount ?? 0,
    };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* Nothing to roll back after a failed BEGIN. */ }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Restore-time tombstone enforcement (#35/#73): when the company is
 * tombstoned, delete any live session data a provider restore reintroduced
 * and destroy any identity material it brought back, before the restored
 * database returns to normal availability. No-op without a tombstone.
 * Security events and the tombstone itself are retained for audit.
 */
export async function enforceCompanyTombstone(
  database: IdentityDatabase,
  companyKey: string = SINGLE_COMPANY_KEY,
): Promise<CompanyDeletionResult & { tombstoned: boolean }> {
  if (!(await isCompanyTombstoned(database, companyKey))) {
    return { tombstoned: false, companyKey, deletedSessions: 0, destroyedIdentityMaterial: 0 };
  }
  const deletedSessions = await database.query('DELETE FROM sessions');
  const destroyed = await database.query(DESTROY_IDENTITY_MATERIAL_SQL);
  return {
    tombstoned: true,
    companyKey,
    deletedSessions: deletedSessions.rowCount ?? 0,
    destroyedIdentityMaterial: destroyed.rowCount ?? 0,
  };
}
