import { createHash, createPublicKey, randomUUID } from 'node:crypto';

/**
 * Per-manager cryptographic identities and the atomic rewrapping operation (issue #69).
 *
 * This module is the identity-record API surface that issue #74 (unlock timeout and
 * recovery rotation) stacks on. Records are keyed by a server-generated
 * `managerIdentityId` (UUID) bound to the manager's account `firebaseUid`; one account
 * has at most one `current` identity at a time, and rotation retires the old record
 * instead of mutating it in place.
 *
 * Storage choices (documented for integrators):
 * - Authoritative session wraps live in the `sessions.key_wraps` JSONB column as
 *   `[{managerIdentityId, keyId, wrappedKey}]` (envelope_version 2). Version 1 rows keep
 *   `wrapped_key` and no JSONB wraps. The server treats wraps as opaque strings.
 * - Rewrap staging lives in normalized tables (`rewrap_operations`,
 *   `rewrap_staged_wraps`, `rewrap_verifications`) keyed by operation ID, because
 *   staging must be partial, resumable, and invisible until commit.
 * - Significant security events use the minimal `security_events` table
 *   (actor, target, action, outcome, timestamp; never secrets). Issue #71 may unify
 *   this into a broader audit/security-event mechanism later.
 *
 * Issue #74 adds on this surface: `authorizeEnvelopeFetch` throttles and audits
 * private-key envelope fetches per account (routine `key-envelope.fetch` events,
 * the anomaly signal for spec 12.1), and `updateEnvelopesAfterRecovery` rotates
 * the recovery envelope atomically after a successful personal recovery. The
 * action names here are the seam for issue #71: routine actions (for example
 * `key-envelope.fetch`) expire after 90 days, while significant actions (`rewrap.*`,
 * `manager.*`, `recovery.key-rotated`, `owner.master-recovery`, `owner.recovery`) are kept
 * indefinitely. Throttling cannot stop offline guessing against a stolen
 * envelope and is never claimed to; PBKDF2 stays at 600,000 iterations.
 */

export const KEY_KDF_ITERATIONS = 600_000;

export type KeyEnvelope = {
  encryptedPrivateKey: string;
  salt: string;
  iv: string;
  kdfIterations: number;
};

export type ManagerIdentityRecord = {
  managerIdentityId: string;
  firebaseUid: string;
  publicKeyPem: string;
  /** Compact uppercase SHA-256 fingerprint of the public key (the envelope v2 keyId). */
  keyId: string;
  isOwner: boolean;
  // 'pending' is the exceptional-recovery successor identity (issue #70): created
  // by the offline operator seam, invisible as current until a verified commit
  // promotes it and retires the old owner identity in the same transaction.
  // 'displaced' is the dead identity of a manager whose key the owner reset
  // (issue #144): dropped from the current set at request time so directory
  // republication and recorder encryption stop offering it immediately,
  // while retained sessions keep their old wraps until the recovery rewrap.
  status: 'current' | 'retired' | 'pending' | 'displaced';
  // Issue #203: recorder-visible admission. Only admitted current identities
  // are offered to recorders (and must match the owner-signed directory).
  // Identity creation alone never admits a non-owner manager; the owner's
  // signed-directory publish is the admission point. The designated owner's
  // identity is always admitted, so genesis (pre-v1) offers exactly {owner}.
  admitted: boolean;
  passphraseEnvelope: KeyEnvelope;
  recoveryEnvelope: KeyEnvelope | null;
  // Offline master-recovery envelope protecting this private key under the
  // per-company master recovery key (issue #70). Ciphertext only; the master
  // key itself is never stored in the database or server configuration.
  masterRecoveryEnvelope: KeyEnvelope | null;
  createdAt: string;
  retiredAt: string | null;
};

export type RewrapKind = 'onboarding' | 'removal' | 'recovery' | 'migration' | 'reset-key';
export type RewrapState = 'prepared' | 'wraps-uploaded' | 'verified' | 'committed';

export type RewrapOperation = {
  id: string;
  kind: RewrapKind;
  state: RewrapState;
  initiatedBy: string;
  targetManagerIdentityIds: string[];
  sessionIds: string[];
  retireManagerIdentityId: string | null;
  sessionKeyHashes: Record<string, string>;
  createdAt: string;
  committedAt: string | null;
};

export type RewrapOperationSummary = RewrapOperation & {
  missingWraps: number;
  missingVerifications: number;
};

export type SecurityEventRecord = {
  id: string;
  actorUid: string;
  target: string;
  action: string;
  outcome: string;
  operationId: string | null;
  createdAt: string;
};

type QueryResult = { rows: Array<Record<string, unknown>>; rowCount: number | null };
export type IdentityDatabase = { query(sql: string, values?: unknown[]): Promise<QueryResult> };
export type IdentityPoolClient = IdentityDatabase & { release(): void };
export type IdentityPool = { connect(): Promise<IdentityPoolClient> };

export class IdentityServiceError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_ID_PATTERN = /^[A-F0-9]{64}$/;
const IDENTITY_COLUMNS = 'id,firebase_uid,public_key_pem,key_id,is_owner,status,admitted,encrypted_private_key,salt,iv,kdf_iterations,recovery_encrypted_private_key,recovery_salt,recovery_iv,recovery_kdf_iterations,master_recovery_encrypted_private_key,master_recovery_salt,master_recovery_iv,master_recovery_kdf_iterations,created_at,retired_at';
const OPERATION_COLUMNS = 'id,kind,state,initiated_by,target_manager_identity_ids,session_ids,retire_manager_identity_id,session_key_hashes,created_at,committed_at';
const RESET_COLUMNS = 'id,firebase_uid,displaced_manager_identity_id,status,requested_by,rewrap_operation_id,created_at,updated_at,completed_at';

/** DDL owned by this module; the readings router runs it during schema setup. */
export const MANAGER_IDENTITY_SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS manager_identities (
    id UUID PRIMARY KEY,
    firebase_uid TEXT NOT NULL,
    public_key_pem TEXT NOT NULL,
    key_id TEXT NOT NULL,
    is_owner BOOLEAN NOT NULL DEFAULT FALSE,
    status TEXT NOT NULL DEFAULT 'current' CHECK (status IN ('current', 'retired', 'pending', 'displaced')),
    admitted BOOLEAN NOT NULL DEFAULT FALSE,
    encrypted_private_key TEXT NOT NULL,
    salt TEXT NOT NULL,
    iv TEXT NOT NULL,
    kdf_iterations INTEGER NOT NULL CHECK (kdf_iterations = ${KEY_KDF_ITERATIONS}),
    recovery_encrypted_private_key TEXT,
    recovery_salt TEXT,
    recovery_iv TEXT,
    recovery_kdf_iterations INTEGER,
    master_recovery_encrypted_private_key TEXT,
    master_recovery_salt TEXT,
    master_recovery_iv TEXT,
    master_recovery_kdf_iterations INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    retired_at TIMESTAMPTZ
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS manager_identities_current_uidx ON manager_identities (firebase_uid) WHERE status = \'current\'',
  'CREATE UNIQUE INDEX IF NOT EXISTS manager_identities_key_id_uidx ON manager_identities (key_id) WHERE status = \'current\'',
  `CREATE TABLE IF NOT EXISTS rewrap_operations (
    id UUID PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('onboarding', 'removal', 'recovery', 'migration', 'reset-key')),
    state TEXT NOT NULL DEFAULT 'prepared' CHECK (state IN ('prepared', 'wraps-uploaded', 'verified', 'committed')),
    initiated_by TEXT NOT NULL,
    target_manager_identity_ids JSONB NOT NULL,
    session_ids JSONB NOT NULL,
    retire_manager_identity_id TEXT,
    session_key_hashes JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    committed_at TIMESTAMPTZ
  )`,
  `CREATE TABLE IF NOT EXISTS rewrap_staged_wraps (
    operation_id UUID NOT NULL REFERENCES rewrap_operations(id) ON DELETE CASCADE,
    session_id UUID NOT NULL,
    manager_identity_id TEXT NOT NULL,
    key_id TEXT NOT NULL,
    wrapped_key TEXT NOT NULL,
    PRIMARY KEY (operation_id, session_id, manager_identity_id)
  )`,
  `CREATE TABLE IF NOT EXISTS rewrap_verifications (
    operation_id UUID NOT NULL REFERENCES rewrap_operations(id) ON DELETE CASCADE,
    session_id UUID NOT NULL,
    manager_identity_id TEXT NOT NULL,
    key_hash TEXT NOT NULL,
    verified_by TEXT NOT NULL,
    PRIMARY KEY (operation_id, session_id, manager_identity_id)
  )`,
  `CREATE TABLE IF NOT EXISTS security_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_uid TEXT,
    actor_email TEXT,
    target_uid TEXT,
    target_id TEXT,
    target TEXT,
    action TEXT NOT NULL,
    outcome TEXT NOT NULL,
    event_class TEXT,
    operation_id UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  // Converge databases created by either the #71 classified-events schema
  // (BIGSERIAL id, outcome/event_class checks) or this module's earlier
  // shape; see ensureSecurityEventSchema in security-events.ts.
  'ALTER TABLE security_events ADD COLUMN IF NOT EXISTS actor_email TEXT',
  'ALTER TABLE security_events ADD COLUMN IF NOT EXISTS target_uid TEXT',
  'ALTER TABLE security_events ADD COLUMN IF NOT EXISTS target_id TEXT',
  'ALTER TABLE security_events ADD COLUMN IF NOT EXISTS target TEXT',
  'ALTER TABLE security_events ADD COLUMN IF NOT EXISTS event_class TEXT',
  'ALTER TABLE security_events ADD COLUMN IF NOT EXISTS operation_id UUID',
  'ALTER TABLE security_events ALTER COLUMN actor_uid DROP NOT NULL',
  'ALTER TABLE security_events ALTER COLUMN target DROP NOT NULL',
  'ALTER TABLE security_events ALTER COLUMN event_class DROP NOT NULL',
  'ALTER TABLE security_events DROP CONSTRAINT IF EXISTS security_events_outcome_check',
  'ALTER TABLE security_events DROP CONSTRAINT IF EXISTS security_events_event_class_check',
  // Issue #70: master-recovery envelope columns and the 'pending' successor status.
  'ALTER TABLE manager_identities ADD COLUMN IF NOT EXISTS admitted BOOLEAN NOT NULL DEFAULT FALSE',
  'ALTER TABLE manager_identities ADD COLUMN IF NOT EXISTS master_recovery_encrypted_private_key TEXT',
  'ALTER TABLE manager_identities ADD COLUMN IF NOT EXISTS master_recovery_salt TEXT',
  'ALTER TABLE manager_identities ADD COLUMN IF NOT EXISTS master_recovery_iv TEXT',
  'ALTER TABLE manager_identities ADD COLUMN IF NOT EXISTS master_recovery_kdf_iterations INTEGER',
  'ALTER TABLE manager_identities DROP CONSTRAINT IF EXISTS manager_identities_status_check',
  "ALTER TABLE manager_identities ADD CONSTRAINT manager_identities_status_check CHECK (status IN ('current', 'retired', 'pending', 'displaced'))",
  // Issue #144: manager key-reset state machine and the 'reset-key' rewrap kind.
  `CREATE TABLE IF NOT EXISTS manager_key_resets (
    id UUID PRIMARY KEY,
    firebase_uid TEXT NOT NULL,
    displaced_manager_identity_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('awaiting-new-identity', 'awaiting-rewrap', 'completed')),
    requested_by TEXT NOT NULL,
    rewrap_operation_id UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ
  )`,
  "CREATE UNIQUE INDEX IF NOT EXISTS manager_key_resets_active_uidx ON manager_key_resets (firebase_uid) WHERE status IN ('awaiting-new-identity', 'awaiting-rewrap')",
  'ALTER TABLE rewrap_operations DROP CONSTRAINT IF EXISTS rewrap_operations_kind_check',
  "ALTER TABLE rewrap_operations ADD CONSTRAINT rewrap_operations_kind_check CHECK (kind IN ('onboarding', 'removal', 'recovery', 'migration', 'reset-key'))",
];

export function isValidKeyEnvelope(value: unknown): value is KeyEnvelope {
  if (!value || typeof value !== 'object') return false;
  const envelope = value as Partial<KeyEnvelope>;
  return typeof envelope.encryptedPrivateKey === 'string' &&
    /^[A-Za-z0-9_-]{100,4096}$/.test(envelope.encryptedPrivateKey) &&
    typeof envelope.salt === 'string' && /^[A-Za-z0-9_-]{22}$/.test(envelope.salt) &&
    typeof envelope.iv === 'string' && /^[A-Za-z0-9_-]{16}$/.test(envelope.iv) &&
    envelope.kdfIterations === KEY_KDF_ITERATIONS;
}

export function normalizeKeyId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/[^A-Fa-f0-9]/g, '').toUpperCase();
  return KEY_ID_PATTERN.test(normalized) ? normalized : null;
}

/** SHA-256 fingerprint of a manager public key (DER SPKI), compact uppercase hex. */
export function computeKeyId(publicKeyPem: string): string {
  let keyObject: ReturnType<typeof createPublicKey>;
  try { keyObject = createPublicKey(publicKeyPem); }
  catch { throw new IdentityServiceError('A valid RSA public key is required', 400); }
  const details = keyObject.asymmetricKeyDetails;
  if (keyObject.asymmetricKeyType !== 'rsa' || details?.modulusLength !== 2048) {
    throw new IdentityServiceError('Manager public keys must be RSA-2048', 400);
  }
  const der = keyObject.export({ format: 'der', type: 'spki' });
  return createHash('sha256').update(der).digest('hex').toUpperCase();
}

function parseJsonField<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') {
    try { return JSON.parse(value) as T; } catch { return fallback; }
  }
  return value as T;
}

function identityRecordFromRow(row: Record<string, unknown>): ManagerIdentityRecord {
  const recoveryEncrypted = row.recovery_encrypted_private_key;
  const masterEncrypted = row.master_recovery_encrypted_private_key;
  return {
    managerIdentityId: String(row.id),
    firebaseUid: String(row.firebase_uid),
    publicKeyPem: String(row.public_key_pem),
    keyId: String(row.key_id),
    isOwner: row.is_owner === true,
    status: row.status === 'retired' ? 'retired' : row.status === 'pending' ? 'pending' : row.status === 'displaced' ? 'displaced' : 'current',
    // Rows predating the admitted column (or built by test fakes) fall back
    // to the owner invariant: an owner-flagged identity is admitted.
    admitted: row.admitted === undefined ? row.is_owner === true : row.admitted === true,
    passphraseEnvelope: {
      encryptedPrivateKey: String(row.encrypted_private_key ?? ''),
      salt: String(row.salt ?? ''),
      iv: String(row.iv ?? ''),
      kdfIterations: Number(row.kdf_iterations),
    },
    recoveryEnvelope: typeof recoveryEncrypted === 'string' && recoveryEncrypted ? {
      encryptedPrivateKey: recoveryEncrypted,
      salt: String(row.recovery_salt ?? ''),
      iv: String(row.recovery_iv ?? ''),
      kdfIterations: Number(row.recovery_kdf_iterations),
    } : null,
    masterRecoveryEnvelope: typeof masterEncrypted === 'string' && masterEncrypted ? {
      encryptedPrivateKey: masterEncrypted,
      salt: String(row.master_recovery_salt ?? ''),
      iv: String(row.master_recovery_iv ?? ''),
      kdfIterations: Number(row.master_recovery_kdf_iterations),
    } : null,
    createdAt: row.created_at ? new Date(String(row.created_at)).toISOString() : '',
    retiredAt: row.retired_at ? new Date(String(row.retired_at)).toISOString() : null,
  };
}

function operationFromRow(row: Record<string, unknown>): RewrapOperation {
  return {
    id: String(row.id),
    kind: row.kind as RewrapKind,
    state: row.state as RewrapState,
    initiatedBy: String(row.initiated_by),
    targetManagerIdentityIds: parseJsonField<string[]>(row.target_manager_identity_ids, []),
    sessionIds: parseJsonField<string[]>(row.session_ids, []),
    retireManagerIdentityId: row.retire_manager_identity_id ? String(row.retire_manager_identity_id) : null,
    sessionKeyHashes: parseJsonField<Record<string, string>>(row.session_key_hashes, {}),
    createdAt: row.created_at ? new Date(String(row.created_at)).toISOString() : '',
    committedAt: row.committed_at ? new Date(String(row.committed_at)).toISOString() : null,
  };
}

export type ManagerKeyResetStatus = 'awaiting-new-identity' | 'awaiting-rewrap' | 'completed';

export type ManagerKeyResetRecord = {
  id: string;
  firebaseUid: string;
  displacedManagerIdentityId: string;
  status: ManagerKeyResetStatus;
  requestedBy: string;
  rewrapOperationId: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

function resetRecordFromRow(row: Record<string, unknown>): ManagerKeyResetRecord {
  return {
    id: String(row.id),
    firebaseUid: String(row.firebase_uid),
    displacedManagerIdentityId: String(row.displaced_manager_identity_id),
    status: row.status === 'completed' ? 'completed' : row.status === 'awaiting-rewrap' ? 'awaiting-rewrap' : 'awaiting-new-identity',
    requestedBy: String(row.requested_by),
    rewrapOperationId: row.rewrap_operation_id ? String(row.rewrap_operation_id) : null,
    createdAt: row.created_at ? new Date(String(row.created_at)).toISOString() : '',
    updatedAt: row.updated_at ? new Date(String(row.updated_at)).toISOString() : '',
    completedAt: row.completed_at ? new Date(String(row.completed_at)).toISOString() : null,
  };
}

/**
 * Retention class for events written by this module, mirroring the taxonomy
 * in security-events.ts (routine = 90-day purge, significant = indefinite).
 * Envelope fetches are the routine anomaly signal (spec 12.1); recovery
 * rotation and rewrapping are significant. Unknown actions default to
 * significant so a new action is never silently purged.
 */
export function securityEventClassForAction(action: string): 'routine' | 'significant' {
  if (action === ENVELOPE_FETCH_ACTION || action === 'envelope.fetch') return 'routine';
  return 'significant';
}

export async function writeSecurityEvent(
  database: IdentityDatabase,
  event: { actorUid: string; target: string; action: string; outcome: string; operationId?: string | null },
): Promise<string> {
  // No explicit id: the unified schema defaults it (gen_random_uuid() on
  // new databases, the BIGSERIAL sequence on pre-unification ones).
  // event_class is appended last so existing writers/readers keep their
  // value positions; it makes routine envelope-fetch rows purgeable after
  // 90 days and significant rows (e.g. recovery.key-rotated) classed in
  // GET /security-events instead of NULL.
  const result = await database.query(
    'INSERT INTO security_events (actor_uid,target,action,outcome,operation_id,event_class) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id::text AS id',
    [event.actorUid, event.target, event.action, event.outcome, event.operationId ?? null, securityEventClassForAction(event.action)],
  );
  return String(result.rows[0]?.id ?? '');
}

/** The designated owner is the active manager flagged `is_owner` on `app_users` at provisioning. */
export async function isDesignatedOwner(database: IdentityDatabase, uid: string): Promise<boolean> {
  const result = await database.query(
    "SELECT is_owner FROM app_users WHERE firebase_uid = $1 AND role = 'manager' AND active = TRUE",
    [uid],
  );
  return result.rows[0]?.is_owner === true;
}

export async function getCurrentIdentityForUser(database: IdentityDatabase, uid: string): Promise<ManagerIdentityRecord | null> {
  const result = await database.query(
    `SELECT ${IDENTITY_COLUMNS} FROM manager_identities WHERE firebase_uid = $1 AND status = 'current' ORDER BY created_at DESC LIMIT 1`,
    [uid],
  );
  return result.rows[0] ? identityRecordFromRow(result.rows[0]) : null;
}

export async function getIdentityById(database: IdentityDatabase, managerIdentityId: string): Promise<ManagerIdentityRecord | null> {
  const result = await database.query(
    `SELECT ${IDENTITY_COLUMNS} FROM manager_identities WHERE id = $1`,
    [managerIdentityId],
  );
  return result.rows[0] ? identityRecordFromRow(result.rows[0]) : null;
}

export async function listCurrentManagerIdentities(database: IdentityDatabase): Promise<ManagerIdentityRecord[]> {
  const result = await database.query(
    `SELECT ${IDENTITY_COLUMNS} FROM manager_identities WHERE status = 'current' ORDER BY created_at ASC`,
  );
  return result.rows.map(identityRecordFromRow);
}

/** Every current identity row for one account (normally zero or one; more means legacy data needs manual reconciliation). */
export async function listCurrentIdentitiesForUser(database: IdentityDatabase, uid: string): Promise<ManagerIdentityRecord[]> {
  const result = await database.query(
    `SELECT ${IDENTITY_COLUMNS} FROM manager_identities WHERE firebase_uid = $1 AND status = 'current' ORDER BY created_at ASC`,
    [uid],
  );
  return result.rows.map(identityRecordFromRow);
}

/**
 * Apply directory-publish admission (issue #203): every listed current
 * identity becomes admitted and every other current identity becomes
 * unadmitted, except that an owner-flagged identity can never be
 * unadmitted (the owner invariant). Each actual flip is audited as a
 * significant `manager.admission` security event. Run inside the publish
 * transaction by the readings router so the directory row, the admission
 * flips, and their audit events commit atomically.
 */
export async function applyDirectoryAdmission(
  database: IdentityDatabase,
  actorUid: string,
  admittedIdentityIds: string[],
): Promise<{ admitted: string[]; unadmitted: string[] }> {
  const listed = new Set(admittedIdentityIds);
  const admitted: string[] = [];
  const unadmitted: string[] = [];
  for (const identity of await listCurrentManagerIdentities(database)) {
    const desired = identity.isOwner || listed.has(identity.managerIdentityId);
    if (desired === identity.admitted) continue;
    const updated = await database.query(
      "UPDATE manager_identities SET admitted = $1, updated_at = NOW() WHERE id = $2 AND status = 'current' RETURNING id",
      [desired, identity.managerIdentityId],
    );
    if (!updated.rowCount) continue;
    (desired ? admitted : unadmitted).push(identity.managerIdentityId);
    await writeSecurityEvent(database, {
      actorUid,
      target: identity.firebaseUid,
      action: 'manager.admission',
      outcome: desired ? 'admitted' : 'unadmitted',
    });
  }
  return { admitted, unadmitted };
}

/**
 * Reconcile a legacy manager identity with a later provider-provisioned owner
 * designation (issue #123). Identities created before the account was flagged
 * `is_owner` in `app_users` carry a stale `is_owner = FALSE` on the identity
 * row, so `GET /api/readings/public-key` would not show the designated owner.
 * This fixes that flag in place on the existing current identity: it never
 * creates a duplicate identity, never touches session payloads or wraps, and
 * refuses to guess when more than one current identity exists for the account
 * (retiring extras requires the verified rewrap process, not a flag flip).
 */
export async function reconcileLegacyOwnerIdentity(
  database: IdentityDatabase,
  uid: string,
  actorUid: string,
): Promise<{ identity: ManagerIdentityRecord | null; flagFixed: boolean; needsIdentity: boolean }> {
  if (!(await isDesignatedOwner(database, uid))) {
    throw new IdentityServiceError('Only the designated owner account can be reconciled as owner', 403);
  }
  const currents = await listCurrentIdentitiesForUser(database, uid);
  if (currents.length > 1) {
    throw new IdentityServiceError('Multiple current manager identities exist for this account; reconcile them through a verified rewrap before bootstrap', 409);
  }
  const identity = currents[0] ?? null;
  if (!identity) return { identity: null, flagFixed: false, needsIdentity: true };
  let flagFixed = false;
  if (!identity.isOwner || !identity.admitted) {
    // Owner invariant (#203): the designated owner's identity is always
    // admitted, including when reconciled after the fact.
    await database.query(
      "UPDATE manager_identities SET is_owner = TRUE, admitted = TRUE, updated_at = NOW() WHERE id = $1 AND status = 'current'",
      [identity.managerIdentityId],
    );
    flagFixed = !identity.isOwner;
  }
  await writeSecurityEvent(database, {
    actorUid, target: uid, action: 'owner.bootstrapped', outcome: 'reconciled',
  });
  const refreshed = await getIdentityById(database, identity.managerIdentityId);
  return { identity: refreshed ?? identity, flagFixed, needsIdentity: false };
}

export async function createManagerIdentity(
  database: IdentityDatabase,
  uid: string,
  input: { publicKeyPem: unknown; passphraseEnvelope: unknown; recoveryEnvelope?: unknown; masterEnvelope?: unknown },
): Promise<ManagerIdentityRecord> {
  if (typeof input.publicKeyPem !== 'string' ||
    !/^-----BEGIN PUBLIC KEY-----[\s\S]+-----END PUBLIC KEY-----\s*$/.test(input.publicKeyPem) ||
    input.publicKeyPem.length > 2048 ||
    !isValidKeyEnvelope(input.passphraseEnvelope) ||
    (input.recoveryEnvelope !== undefined && input.recoveryEnvelope !== null && !isValidKeyEnvelope(input.recoveryEnvelope)) ||
    (input.masterEnvelope !== undefined && input.masterEnvelope !== null && !isValidKeyEnvelope(input.masterEnvelope))) {
    throw new IdentityServiceError('A valid public key, passphrase envelope, and recovery envelope are required', 400);
  }
  const keyId = computeKeyId(input.publicKeyPem);
  const existing = await getCurrentIdentityForUser(database, uid);
  if (existing) throw new IdentityServiceError('This manager already has a cryptographic identity', 409);
  const isOwner = await isDesignatedOwner(database, uid);
  const recovery = isValidKeyEnvelope(input.recoveryEnvelope) ? input.recoveryEnvelope : null;
  const master = isValidKeyEnvelope(input.masterEnvelope) ? input.masterEnvelope : null;
  const result = await database.query(
    `INSERT INTO manager_identities (id,firebase_uid,public_key_pem,key_id,is_owner,status,encrypted_private_key,salt,iv,kdf_iterations,recovery_encrypted_private_key,recovery_salt,recovery_iv,recovery_kdf_iterations,master_recovery_encrypted_private_key,master_recovery_salt,master_recovery_iv,master_recovery_kdf_iterations,admitted)
     VALUES ($1,$2,$3,$4,$5,'current',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING ${IDENTITY_COLUMNS}`,
    [
      randomUUID(), uid, input.publicKeyPem, keyId, isOwner,
      input.passphraseEnvelope.encryptedPrivateKey, input.passphraseEnvelope.salt, input.passphraseEnvelope.iv, input.passphraseEnvelope.kdfIterations,
      recovery?.encryptedPrivateKey ?? null, recovery?.salt ?? null, recovery?.iv ?? null, recovery?.kdfIterations ?? null,
      master?.encryptedPrivateKey ?? null, master?.salt ?? null, master?.iv ?? null, master?.kdfIterations ?? null,
      // #203: only the designated owner's identity starts admitted (the
      // genesis invariant); every later manager starts unadmitted and is
      // admitted by an owner-signed directory publish listing them.
      isOwner,
    ],
  );
  if (!result.rows[0]) throw new IdentityServiceError('Could not create the manager identity', 503);
  // Issue #144: a fresh identity created after an owner-requested key reset
  // moves that reset to awaiting the owner's recovery rewrap. Managers with
  // no pending reset are unaffected (the UPDATE simply matches no row).
  await database.query(
    "UPDATE manager_key_resets SET status = 'awaiting-rewrap', updated_at = NOW() WHERE firebase_uid = $1 AND status = 'awaiting-new-identity'",
    [uid],
  );
  return identityRecordFromRow(result.rows[0]);
}

/** Update only the caller's own passphrase envelope. Issue #74 builds unlock timeout on this record. */
export async function updatePassphraseEnvelope(database: IdentityDatabase, uid: string, envelope: unknown): Promise<void> {
  if (!isValidKeyEnvelope(envelope)) throw new IdentityServiceError('A valid passphrase-protected key envelope is required', 400);
  const result = await database.query(
    `UPDATE manager_identities SET encrypted_private_key = $1, salt = $2, iv = $3, kdf_iterations = $4, updated_at = NOW()
     WHERE firebase_uid = $5 AND status = 'current' RETURNING id`,
    [envelope.encryptedPrivateKey, envelope.salt, envelope.iv, envelope.kdfIterations, uid],
  );
  if (!result.rowCount) throw new IdentityServiceError('This manager has no current cryptographic identity', 404);
}

/** Update only the caller's own recovery envelope (manual replacement while unlocked). */
export async function updateRecoveryEnvelope(database: IdentityDatabase, uid: string, envelope: unknown): Promise<void> {
  if (!isValidKeyEnvelope(envelope)) throw new IdentityServiceError('A valid recovery key envelope is required', 400);
  const result = await database.query(
    `UPDATE manager_identities SET recovery_encrypted_private_key = $1, recovery_salt = $2, recovery_iv = $3, recovery_kdf_iterations = $4, updated_at = NOW()
     WHERE firebase_uid = $5 AND status = 'current' RETURNING id`,
    [envelope.encryptedPrivateKey, envelope.salt, envelope.iv, envelope.kdfIterations, uid],
  );
  if (!result.rowCount) throw new IdentityServiceError('This manager has no current cryptographic identity', 404);
  // Replacing the envelope invalidates the previous recovery key (significant, #71 seam).
  await writeSecurityEvent(database, { actorUid: uid, target: uid, action: 'recovery.key-rotated', outcome: 'replaced' });
}

/**
 * Atomically install the new passphrase envelope and the rotated recovery
 * envelope after a successful personal recovery (spec 7.1). The client has
 * already proved possession of the recovery key and re-protected the same
 * private key under the new passphrase and a freshly issued recovery key, so
 * the previously used recovery key stops working as soon as this single
 * UPDATE commits. Audited as a significant `recovery.key-rotated` event.
 */
export async function updateEnvelopesAfterRecovery(
  database: IdentityDatabase,
  uid: string,
  input: { passphraseEnvelope: unknown; recoveryEnvelope: unknown },
): Promise<void> {
  if (!isValidKeyEnvelope(input.passphraseEnvelope) || !isValidKeyEnvelope(input.recoveryEnvelope)) {
    throw new IdentityServiceError('Valid passphrase and replacement recovery envelopes are required', 400);
  }
  const result = await database.query(
    `UPDATE manager_identities SET encrypted_private_key = $1, salt = $2, iv = $3, kdf_iterations = $4,
       recovery_encrypted_private_key = $5, recovery_salt = $6, recovery_iv = $7, recovery_kdf_iterations = $8, updated_at = NOW()
     WHERE firebase_uid = $9 AND status = 'current' RETURNING id`,
    [
      input.passphraseEnvelope.encryptedPrivateKey, input.passphraseEnvelope.salt,
      input.passphraseEnvelope.iv, input.passphraseEnvelope.kdfIterations,
      input.recoveryEnvelope.encryptedPrivateKey, input.recoveryEnvelope.salt,
      input.recoveryEnvelope.iv, input.recoveryEnvelope.kdfIterations, uid,
    ],
  );
  if (!result.rowCount) throw new IdentityServiceError('This manager has no current cryptographic identity', 404);
  await writeSecurityEvent(database, { actorUid: uid, target: uid, action: 'recovery.key-rotated', outcome: 'rotated' });
}

export async function getLatestKeyResetForUser(
  database: IdentityDatabase,
  uid: string,
): Promise<ManagerKeyResetRecord | null> {
  const result = await database.query(
    `SELECT ${RESET_COLUMNS} FROM manager_key_resets WHERE firebase_uid = $1 ORDER BY created_at DESC LIMIT 1`,
    [uid],
  );
  return result.rows[0] ? resetRecordFromRow(result.rows[0]) : null;
}

export type AwaitingRewrapReset = ManagerKeyResetRecord & { newManagerIdentityId: string | null };

/** Resets whose manager has published a new identity and now await the owner's recovery rewrap. */
export async function listAwaitingRewrapResets(
  database: IdentityDatabase,
): Promise<AwaitingRewrapReset[]> {
  const result = await database.query(
    `SELECT ${RESET_COLUMNS} FROM manager_key_resets WHERE status = 'awaiting-rewrap' ORDER BY created_at ASC`,
  );
  const resets: AwaitingRewrapReset[] = [];
  for (const row of result.rows) {
    const reset = resetRecordFromRow(row);
    const current = await getCurrentIdentityForUser(database, reset.firebaseUid);
    resets.push({ ...reset, newManagerIdentityId: current?.managerIdentityId ?? null });
  }
  return resets;
}

/**
 * Owner-requested manager key reset (issue #144), for a manager who lost
 * both the crypto passphrase and the printed recovery key. The dead current
 * identity is displaced immediately (envelope material cleared, status
 * 'displaced') so the offerable set and the next signed directory exclude
 * it; the login account, password, and SMS enrollment are untouched. The
 * manager's next unlock finds no usable identity and runs the existing
 * create-passphrase setup for a fresh keypair; the owner's next unlock then
 * runs a 'reset-key' rewrap to that new identity, whose verified commit
 * completes the reset. Re-requesting while a reset is still pending is
 * idempotent and returns the existing record.
 */
export async function requestManagerKeyReset(
  database: IdentityDatabase,
  actorUid: string,
  targetUid: string,
): Promise<{ reset: ManagerKeyResetRecord; created: boolean }> {
  if (actorUid === targetUid) {
    throw new IdentityServiceError('You cannot reset your own cryptographic key', 403);
  }
  if (!(await isDesignatedOwner(database, actorUid))) {
    throw new IdentityServiceError('Only the designated owner can reset a manager key', 403);
  }
  const targetResult = await database.query(
    'SELECT firebase_uid, email, role, is_owner, active FROM app_users WHERE firebase_uid = $1',
    [targetUid],
  );
  const target = targetResult.rows[0];
  if (!target) throw new IdentityServiceError('Manager account not found', 404);
  if (target.role !== 'manager') {
    throw new IdentityServiceError('Reset key applies to manager accounts only', 400);
  }
  if (target.is_owner === true) {
    throw new IdentityServiceError('The designated owner account cannot be reset', 403);
  }
  const existing = await database.query(
    `SELECT ${RESET_COLUMNS} FROM manager_key_resets WHERE firebase_uid = $1 AND status IN ('awaiting-new-identity', 'awaiting-rewrap') ORDER BY created_at DESC LIMIT 1`,
    [targetUid],
  );
  if (existing.rows[0]) return { reset: resetRecordFromRow(existing.rows[0]), created: false };
  const current = await getCurrentIdentityForUser(database, targetUid);
  if (!current) {
    throw new IdentityServiceError('This manager has no current cryptographic identity to reset', 409);
  }
  const displaced = await database.query(
    `UPDATE manager_identities SET status = 'displaced', retired_at = NOW(),
       encrypted_private_key = '', salt = '', iv = '',
       recovery_encrypted_private_key = '', recovery_salt = '', recovery_iv = '',
       master_recovery_encrypted_private_key = '', master_recovery_salt = '', master_recovery_iv = '', updated_at = NOW()
     WHERE id = $1 AND status = 'current' RETURNING id`,
    [current.managerIdentityId],
  );
  if (!displaced.rowCount) {
    throw new IdentityServiceError('This manager has no current cryptographic identity to reset', 409);
  }
  const id = randomUUID();
  const inserted = await database.query(
    `INSERT INTO manager_key_resets (id, firebase_uid, displaced_manager_identity_id, status, requested_by)
     VALUES ($1,$2,$3,'awaiting-new-identity',$4) RETURNING ${RESET_COLUMNS}`,
    [id, targetUid, current.managerIdentityId, actorUid],
  );
  if (!inserted.rows[0]) throw new IdentityServiceError('Could not record the manager key reset', 503);
  const reset = resetRecordFromRow(inserted.rows[0]);
  await writeSecurityEvent(database, {
    actorUid, target: targetUid, action: 'manager.key-reset-requested', outcome: 'requested',
  });
  return { reset, created: true };
}

/**
 * Retire a manager account's current identity outright (issue #144 account
 * delete): status 'retired' with envelope material cleared, so the signed
 * directory and offerable set no longer include the deleted manager.
 * Retained sessions keep their existing wraps untouched.
 */
export async function retireManagerIdentityForUser(
  database: IdentityDatabase,
  uid: string,
): Promise<boolean> {
  const result = await database.query(
    `UPDATE manager_identities SET status = 'retired', retired_at = NOW(),
       encrypted_private_key = '', salt = '', iv = '',
       recovery_encrypted_private_key = '', recovery_salt = '', recovery_iv = '',
       master_recovery_encrypted_private_key = '', master_recovery_salt = '', master_recovery_iv = '', updated_at = NOW()
     WHERE firebase_uid = $1 AND status = 'current' RETURNING id`,
    [uid],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Routine envelope-fetch audit action (90-day retention class for issue #71). */
export const ENVELOPE_FETCH_ACTION = 'key-envelope.fetch';
export const ENVELOPE_FETCH_LIMIT = 10;
export const ENVELOPE_FETCH_WINDOW_MS = 60_000;

export type EnvelopeFetchDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

/**
 * Throttle and audit one private-key envelope fetch for an account (spec 12.1).
 * Fetches are counted from the audit log itself, so the limit holds across
 * server instances; every decision is recorded as a routine
 * `key-envelope.fetch` event (`allowed` / `throttled`, metadata only). This is
 * an anomaly signal for online fetching only: it cannot stop offline guessing
 * against a stolen envelope, and must not be described as doing so.
 */
export async function authorizeEnvelopeFetch(
  database: IdentityDatabase,
  uid: string,
  options: { now?: Date; limit?: number; windowMs?: number } = {},
): Promise<EnvelopeFetchDecision> {
  const now = options.now ?? new Date();
  const limit = options.limit ?? ENVELOPE_FETCH_LIMIT;
  const windowMs = options.windowMs ?? ENVELOPE_FETCH_WINDOW_MS;
  const windowStart = new Date(now.getTime() - windowMs);
  const result = await database.query(
    `SELECT COUNT(*)::int AS count, MIN(created_at) AS oldest FROM security_events
     WHERE actor_uid = $1 AND action = $2 AND outcome = 'allowed' AND created_at >= $3`,
    [uid, ENVELOPE_FETCH_ACTION, windowStart.toISOString()],
  );
  const count = Number(result.rows[0]?.count ?? 0);
  if (count >= limit) {
    await writeSecurityEvent(database, { actorUid: uid, target: uid, action: ENVELOPE_FETCH_ACTION, outcome: 'throttled' });
    const oldestRaw = result.rows[0]?.oldest;
    const oldestMs = oldestRaw ? new Date(String(oldestRaw)).getTime() : now.getTime();
    const retryAfterSeconds = Number.isFinite(oldestMs)
      ? Math.max(1, Math.ceil((oldestMs + windowMs - now.getTime()) / 1000))
      : Math.ceil(windowMs / 1000);
    return { allowed: false, retryAfterSeconds };
  }
  await writeSecurityEvent(database, { actorUid: uid, target: uid, action: ENVELOPE_FETCH_ACTION, outcome: 'allowed' });
  return { allowed: true };
}

async function getOperationRow(database: IdentityDatabase, operationId: string): Promise<RewrapOperation | null> {
  const result = await database.query(`SELECT ${OPERATION_COLUMNS} FROM rewrap_operations WHERE id = $1`, [operationId]);
  return result.rows[0] ? operationFromRow(result.rows[0]) : null;
}

type StagedWrapRow = { session_id: string; manager_identity_id: string; key_id: string; wrapped_key: string };
type VerificationRow = { session_id: string; manager_identity_id: string; key_hash: string };

async function fetchStagedWraps(database: IdentityDatabase, operationId: string): Promise<StagedWrapRow[]> {
  const result = await database.query(
    'SELECT session_id,manager_identity_id,key_id,wrapped_key FROM rewrap_staged_wraps WHERE operation_id = $1',
    [operationId],
  );
  return result.rows as unknown as StagedWrapRow[];
}

async function fetchVerifications(database: IdentityDatabase, operationId: string): Promise<VerificationRow[]> {
  const result = await database.query(
    'SELECT session_id,manager_identity_id,key_hash FROM rewrap_verifications WHERE operation_id = $1',
    [operationId],
  );
  return result.rows as unknown as VerificationRow[];
}

function coverage(operation: RewrapOperation, staged: StagedWrapRow[], verifications: VerificationRow[]) {
  const sessions = new Set(operation.sessionIds);
  const targets = new Set(operation.targetManagerIdentityIds);
  const validStaged = staged.filter(row => sessions.has(row.session_id) && targets.has(row.manager_identity_id));
  const validVerifications = verifications.filter(row => sessions.has(row.session_id) && targets.has(row.manager_identity_id));
  const total = operation.sessionIds.length * operation.targetManagerIdentityIds.length;
  return {
    missingWraps: Math.max(0, total - validStaged.length),
    missingVerifications: Math.max(0, total - validVerifications.length),
  };
}

export async function getRewrapOperation(database: IdentityDatabase, operationId: string): Promise<RewrapOperationSummary> {
  const operation = await getOperationRow(database, operationId);
  if (!operation) throw new IdentityServiceError('Rewrap operation not found', 404);
  const [staged, verifications] = await Promise.all([fetchStagedWraps(database, operationId), fetchVerifications(database, operationId)]);
  return { ...operation, ...coverage(operation, staged, verifications) };
}

/** Every rewrap operation targeting one manager identity, newest first (pending-rewrap discovery at unlock, issue #144). */
export async function listRewrapOperationsForIdentity(
  database: IdentityDatabase,
  managerIdentityId: string,
): Promise<RewrapOperationSummary[]> {
  const result = await database.query(
    `SELECT ${OPERATION_COLUMNS} FROM rewrap_operations ORDER BY created_at DESC`,
  );
  const matching = result.rows
    .map(row => operationFromRow(row))
    .filter(operation => operation.targetManagerIdentityIds.includes(managerIdentityId));
  const summaries: RewrapOperationSummary[] = [];
  for (const operation of matching) {
    summaries.push(await getRewrapOperation(database, operation.id));
  }
  return summaries;
}

async function requireInitiatingOwner(database: IdentityDatabase, actorUid: string, operation: RewrapOperation): Promise<void> {
  if (operation.initiatedBy !== actorUid) {
    throw new IdentityServiceError('Only the manager who initiated this rewrap operation may continue it', 403);
  }
  // Exceptional owner recovery (issue #70) is initiated by the offline operator
  // seam, not by the locked-out owner: the recorded operator actor continues
  // the operation, and the agreement/retained-scope gates live in
  // prepareOwnerRecoveryOperation. There is no HTTP route for this actor.
  if (operation.kind === 'recovery') return;
  if (!(await isDesignatedOwner(database, actorUid))) {
    throw new IdentityServiceError('Only the designated owner may initiate onboarding or rewrapping', 403);
  }
}

export function validateExpectedKeyHashes(value: unknown, sessionIds: string[]): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new IdentityServiceError('Expected session key hashes must be an object keyed by session ID', 400);
  }
  const allowed = new Set(sessionIds);
  const normalized: Record<string, string> = {};
  for (const [sessionId, hash] of Object.entries(value as Record<string, unknown>)) {
    if (!allowed.has(sessionId)) throw new IdentityServiceError('Session key hash references a session outside this operation', 400);
    const keyHash = normalizeKeyId(hash);
    if (!keyHash) throw new IdentityServiceError('Session key hashes must be SHA-256 hex digests', 400);
    normalized[sessionId] = keyHash;
  }
  return normalized;
}

/**
 * Prepare a rewrap operation. Owner-only on the server. For manager removal the
 * account is disabled immediately here, while the crypto identity stays current
 * (and old wraps stay authoritative) until verification and commit retire it.
 */
export async function prepareRewrapOperation(
  database: IdentityDatabase,
  actorUid: string,
  input: {
    kind: unknown;
    targetManagerIdentityIds: unknown;
    sessionIds: unknown;
    retireManagerIdentityId?: unknown;
    expectedKeyHashes?: unknown;
  },
): Promise<RewrapOperationSummary> {
  if (!(await isDesignatedOwner(database, actorUid))) {
    throw new IdentityServiceError('Only the designated owner may initiate onboarding or rewrapping', 403);
  }
  const kinds: RewrapKind[] = ['onboarding', 'removal', 'recovery', 'migration', 'reset-key'];
  if (typeof input.kind !== 'string' || !(kinds as string[]).includes(input.kind)) {
    throw new IdentityServiceError('A valid rewrap operation kind is required', 400);
  }
  if (!Array.isArray(input.targetManagerIdentityIds) || !input.targetManagerIdentityIds.length ||
    !input.targetManagerIdentityIds.every(value => typeof value === 'string' && value.length > 0) ||
    new Set(input.targetManagerIdentityIds).size !== input.targetManagerIdentityIds.length) {
    throw new IdentityServiceError('Target manager identities must be a non-empty unique list', 400);
  }
  if (!Array.isArray(input.sessionIds) || !input.sessionIds.length ||
    !input.sessionIds.every(value => typeof value === 'string' && UUID_PATTERN.test(value)) ||
    new Set(input.sessionIds).size !== input.sessionIds.length) {
    throw new IdentityServiceError('Session IDs must be a non-empty unique list of UUIDs', 400);
  }
  const targetManagerIdentityIds = input.targetManagerIdentityIds as string[];
  const sessionIds = input.sessionIds as string[];
  const retireManagerIdentityId = input.retireManagerIdentityId === undefined || input.retireManagerIdentityId === null
    ? null : input.retireManagerIdentityId;
  if (retireManagerIdentityId !== null && (typeof retireManagerIdentityId !== 'string' || targetManagerIdentityIds.includes(retireManagerIdentityId))) {
    throw new IdentityServiceError('The retiring identity must not be in the target set', 400);
  }
  if (input.kind === 'reset-key') {
    // Issue #144: the dead identity was already displaced when the reset
    // was requested, and the target set must include the recovered
    // manager's new identity (a reset awaiting its recovery rewrap).
    if (retireManagerIdentityId !== null) {
      throw new IdentityServiceError('A reset-key rewrap does not retire an identity at commit', 400);
    }
    const awaiting = await listAwaitingRewrapResets(database);
    const awaitingIdentityIds = new Set(
      awaiting.map(reset => reset.newManagerIdentityId).filter((id): id is string => id !== null),
    );
    if (!targetManagerIdentityIds.some(id => awaitingIdentityIds.has(id))) {
      throw new IdentityServiceError('No manager is awaiting a recovery rewrap for these targets', 400);
    }
  }
  const expectedKeyHashes = validateExpectedKeyHashes(input.expectedKeyHashes, sessionIds);
  const targets: ManagerIdentityRecord[] = [];
  for (const targetId of targetManagerIdentityIds) {
    const target = await getIdentityById(database, targetId);
    if (!target || target.status !== 'current') throw new IdentityServiceError(`Target manager identity is not current: ${targetId}`, 400);
    targets.push(target);
  }
  // Publish-before-rewrap gate (issue #203): an onboarding rewrap may only
  // target identities already admitted by a signed-directory publish.
  // Sessions recorded after admission encrypt to the joiner; this rewrap's
  // prepare-time snapshot covers everything recorded before, so no session
  // can fall between the two mechanisms. Other kinds are deliberately
  // ungated: recovery successors are still 'pending' (cannot be published
  // first), reset-key is gap-safe either order, and migration targets the
  // admitted set from the UI.
  if (input.kind === 'onboarding') {
    const unadmitted = targets.filter(target => !target.admitted);
    if (unadmitted.length) {
      throw new IdentityServiceError(
        `Onboarding rewrap targets are not admitted yet: ${unadmitted.map(target => target.managerIdentityId).join(', ')}. Publish a signed manager directory listing them first`,
        409,
      );
    }
  }
  let retireRecord: ManagerIdentityRecord | null = null;
  if (retireManagerIdentityId) {
    retireRecord = await getIdentityById(database, retireManagerIdentityId as string);
    if (!retireRecord || retireRecord.status !== 'current') throw new IdentityServiceError('Retiring manager identity is not current', 400);
  }
  const id = randomUUID();
  const result = await database.query(
    `INSERT INTO rewrap_operations (id,kind,state,initiated_by,target_manager_identity_ids,session_ids,retire_manager_identity_id,session_key_hashes)
     VALUES ($1,$2,'prepared',$3,$4,$5,$6,$7) RETURNING ${OPERATION_COLUMNS}`,
    [id, input.kind, actorUid, JSON.stringify(targetManagerIdentityIds), JSON.stringify(sessionIds), retireManagerIdentityId, JSON.stringify(expectedKeyHashes)],
  );
  const operation = operationFromRow(result.rows[0]);
  if (input.kind === 'removal' && retireRecord) {
    await database.query(
      "UPDATE app_users SET active = FALSE, updated_at = NOW() WHERE firebase_uid = $1 AND role = 'manager' AND active = TRUE",
      [retireRecord.firebaseUid],
    );
  }
  await writeSecurityEvent(database, {
    actorUid,
    target: retireManagerIdentityId ? String(retireManagerIdentityId) : targetManagerIdentityIds.join(','),
    action: input.kind === 'removal' ? 'manager.removal' : 'rewrap.started',
    outcome: 'prepared',
    operationId: id,
  });
  return { ...operation, missingWraps: sessionIds.length * targetManagerIdentityIds.length, missingVerifications: sessionIds.length * targetManagerIdentityIds.length };
}

export async function setExpectedKeyHashes(
  database: IdentityDatabase,
  actorUid: string,
  operationId: string,
  value: unknown,
): Promise<RewrapOperationSummary> {
  const operation = await getOperationRow(database, operationId);
  if (!operation) throw new IdentityServiceError('Rewrap operation not found', 404);
  await requireInitiatingOwner(database, actorUid, operation);
  if (operation.state === 'committed') throw new IdentityServiceError('Rewrap operation is already committed', 409);
  const incoming = validateExpectedKeyHashes(value, operation.sessionIds);
  const merged = { ...operation.sessionKeyHashes, ...incoming };
  await database.query(
    'UPDATE rewrap_operations SET session_key_hashes = $1, updated_at = NOW() WHERE id = $2',
    [JSON.stringify(merged), operationId],
  );
  return getRewrapOperation(database, operationId);
}

export type StagedWrapInput = { sessionId: unknown; managerIdentityId: unknown; keyId: unknown; wrappedKey: unknown };

/** Upload staged wraps idempotently; old authoritative wraps are untouched until commit. */
export async function uploadRewrapWraps(
  database: IdentityDatabase,
  actorUid: string,
  operationId: string,
  wraps: unknown,
): Promise<RewrapOperationSummary> {
  const operation = await getOperationRow(database, operationId);
  if (!operation) throw new IdentityServiceError('Rewrap operation not found', 404);
  await requireInitiatingOwner(database, actorUid, operation);
  if (operation.state !== 'prepared' && operation.state !== 'wraps-uploaded') {
    throw new IdentityServiceError(`Cannot upload wraps while the operation is ${operation.state}`, 409);
  }
  if (!Array.isArray(wraps) || !wraps.length || wraps.length > 500) {
    throw new IdentityServiceError('Wraps must be a non-empty batch', 400);
  }
  const targets = new Map<string, ManagerIdentityRecord>();
  for (const targetId of operation.targetManagerIdentityIds) {
    const target = await getIdentityById(database, targetId);
    if (target) targets.set(targetId, target);
  }
  const sessions = new Set(operation.sessionIds);
  for (const wrap of wraps as StagedWrapInput[]) {
    if (!wrap || typeof wrap !== 'object') throw new IdentityServiceError('Each staged wrap must be an object', 400);
    const sessionId = wrap.sessionId, managerIdentityId = wrap.managerIdentityId;
    if (typeof sessionId !== 'string' || !sessions.has(sessionId)) throw new IdentityServiceError('Staged wrap session is outside this operation', 400);
    if (typeof managerIdentityId !== 'string' || !targets.has(managerIdentityId)) throw new IdentityServiceError('Staged wrap manager is outside the target set', 400);
    const keyId = normalizeKeyId(wrap.keyId);
    if (!keyId || keyId !== targets.get(managerIdentityId)!.keyId) {
      throw new IdentityServiceError('Staged wrap key ID does not match the target manager public key', 400);
    }
    if (typeof wrap.wrappedKey !== 'string' || wrap.wrappedKey.length !== 342 || !/^[A-Za-z0-9_-]+$/.test(wrap.wrappedKey)) {
      throw new IdentityServiceError('Staged wrap wrappedKey must be a 2048-bit RSA-OAEP wrap', 400);
    }
    await database.query(
      `INSERT INTO rewrap_staged_wraps (operation_id,session_id,manager_identity_id,key_id,wrapped_key)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (operation_id,session_id,manager_identity_id) DO UPDATE SET key_id = EXCLUDED.key_id, wrapped_key = EXCLUDED.wrapped_key`,
      [operationId, sessionId, managerIdentityId, keyId, wrap.wrappedKey],
    );
  }
  const summary = await getRewrapOperation(database, operationId);
  if (summary.missingWraps === 0 && operation.state === 'prepared') {
    await database.query("UPDATE rewrap_operations SET state = 'wraps-uploaded', updated_at = NOW() WHERE id = $1", [operationId]);
    return getRewrapOperation(database, operationId);
  }
  return summary;
}

export async function listStagedWrapsForManager(
  database: IdentityDatabase,
  operationId: string,
  managerIdentityId: string,
): Promise<Array<{ sessionId: string; managerIdentityId: string; keyId: string; wrappedKey: string }>> {
  const operation = await getOperationRow(database, operationId);
  if (!operation) throw new IdentityServiceError('Rewrap operation not found', 404);
  const result = await database.query(
    'SELECT session_id,manager_identity_id,key_id,wrapped_key FROM rewrap_staged_wraps WHERE operation_id = $1 AND manager_identity_id = $2',
    [operationId, managerIdentityId],
  );
  return result.rows.map(row => ({
    sessionId: String(row.session_id),
    managerIdentityId: String(row.manager_identity_id),
    keyId: String(row.key_id),
    wrappedKey: String(row.wrapped_key),
  }));
}

/**
 * Record one target manager's verification of their own staged wrap. The manager
 * unwraps locally and submits the SHA-256 hash of the raw session key; the server
 * compares it with the hash recorded by the initiating owner. When the full target
 * set has verified every session, the operation advances to `verified`.
 */
export async function recordRewrapVerification(
  database: IdentityDatabase,
  actorUid: string,
  operationId: string,
  input: { sessionId: unknown; managerIdentityId: unknown; keyHash: unknown },
): Promise<RewrapOperationSummary> {
  const operation = await getOperationRow(database, operationId);
  if (!operation) throw new IdentityServiceError('Rewrap operation not found', 404);
  if (operation.state !== 'wraps-uploaded' && operation.state !== 'verified') {
    throw new IdentityServiceError('Wraps have not been fully uploaded for verification', 409);
  }
  if (typeof input.managerIdentityId !== 'string' || !operation.targetManagerIdentityIds.includes(input.managerIdentityId)) {
    throw new IdentityServiceError('Verifying manager is outside the target set', 400);
  }
  const identity = await getIdentityById(database, input.managerIdentityId);
  if (!identity || identity.firebaseUid !== actorUid) {
    throw new IdentityServiceError('A manager may verify only their own staged wraps', 403);
  }
  if (typeof input.sessionId !== 'string' || !operation.sessionIds.includes(input.sessionId)) {
    throw new IdentityServiceError('Verification session is outside this operation', 400);
  }
  const expected = operation.sessionKeyHashes[input.sessionId];
  if (!expected) throw new IdentityServiceError('Expected session key hashes have not been recorded for this session', 409);
  const keyHash = normalizeKeyId(input.keyHash);
  if (!keyHash || keyHash !== expected) {
    throw new IdentityServiceError('Verification hash does not match the expected session key hash', 400);
  }
  await database.query(
    `INSERT INTO rewrap_verifications (operation_id,session_id,manager_identity_id,key_hash,verified_by)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (operation_id,session_id,manager_identity_id) DO UPDATE SET key_hash = EXCLUDED.key_hash, verified_by = EXCLUDED.verified_by`,
    [operationId, input.sessionId, input.managerIdentityId, keyHash, actorUid],
  );
  const summary = await getRewrapOperation(database, operationId);
  if (summary.missingVerifications === 0 && operation.state === 'wraps-uploaded') {
    await database.query("UPDATE rewrap_operations SET state = 'verified', updated_at = NOW() WHERE id = $1", [operationId]);
    return getRewrapOperation(database, operationId);
  }
  return summary;
}

/**
 * Complete every awaiting-rewrap key reset whose manager's new identity is
 * in this operation's target set (issue #144). Runs inside the commit
 * transaction, so a crash rolls the completion back with the wrap swap;
 * the status guard keeps the audit event exactly-once per reset.
 */
async function completeKeyResetsForRewrap(
  database: IdentityDatabase,
  actorUid: string,
  operation: RewrapOperation,
): Promise<void> {
  const pending = await database.query(
    `SELECT ${RESET_COLUMNS} FROM manager_key_resets WHERE status = 'awaiting-rewrap' ORDER BY created_at ASC`,
  );
  const targets = new Set(operation.targetManagerIdentityIds);
  for (const row of pending.rows) {
    const reset = resetRecordFromRow(row);
    const current = await getCurrentIdentityForUser(database, reset.firebaseUid);
    if (!current || !targets.has(current.managerIdentityId)) continue;
    const updated = await database.query(
      "UPDATE manager_key_resets SET status = 'completed', rewrap_operation_id = $2, completed_at = NOW(), updated_at = NOW() WHERE id = $1 AND status = 'awaiting-rewrap' RETURNING id",
      [reset.id, operation.id],
    );
    if (updated.rowCount) {
      await writeSecurityEvent(database, {
        actorUid, target: reset.firebaseUid, action: 'manager.key-reset-completed', outcome: 'committed', operationId: operation.id,
      });
    }
  }
}

/**
 * Commit a verified rewrap in one transaction: swap staged wraps into
 * `sessions.key_wraps` (envelope_version 2, legacy wrap cleared), retire the
 * old identity material when requested, mark the operation committed, and
 * write the significant security event. A crash before COMMIT rolls back, so
 * old wraps stay authoritative and the operation can resume idempotently.
 * Committing an already-committed operation is a no-op success.
 */
export async function commitRewrapOperation(
  pool: IdentityPool,
  actorUid: string,
  operationId: string,
): Promise<{ operation: RewrapOperationSummary; alreadyCommitted: boolean }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const operationResult = await client.query(
      `SELECT ${OPERATION_COLUMNS} FROM rewrap_operations WHERE id = $1 FOR UPDATE`,
      [operationId],
    );
    if (!operationResult.rows[0]) throw new IdentityServiceError('Rewrap operation not found', 404);
    const operation = operationFromRow(operationResult.rows[0]);
    if (operation.state === 'committed') {
      await client.query('ROLLBACK');
      return { operation: { ...operation, missingWraps: 0, missingVerifications: 0 }, alreadyCommitted: true };
    }
    await requireInitiatingOwner(client, actorUid, operation);
    if (operation.state !== 'verified') {
      throw new IdentityServiceError('Rewrap operation must be verified before commit', 409);
    }
    const staged = await fetchStagedWraps(client, operationId);
    const verifications = await fetchVerifications(client, operationId);
    const currentCoverage = coverage(operation, staged, verifications);
    if (currentCoverage.missingWraps > 0) throw new IdentityServiceError('Staged wraps are incomplete', 409);
    if (currentCoverage.missingVerifications > 0) throw new IdentityServiceError('Verifications are incomplete', 409);
    for (const verification of verifications) {
      if (operation.sessionKeyHashes[verification.session_id] !== verification.key_hash.toUpperCase()) {
        throw new IdentityServiceError('A verification hash does not match the expected session key hash', 409);
      }
    }
    const wrapsBySession = new Map<string, Array<{ managerIdentityId: string; keyId: string; wrappedKey: string }>>();
    for (const row of staged) {
      const list = wrapsBySession.get(row.session_id) ?? [];
      list.push({ managerIdentityId: row.manager_identity_id, keyId: row.key_id, wrappedKey: row.wrapped_key });
      wrapsBySession.set(row.session_id, list);
    }
    for (const sessionId of operation.sessionIds) {
      const wraps = wrapsBySession.get(sessionId) ?? [];
      const updated = await client.query(
        'UPDATE sessions SET key_wraps = $2, envelope_version = 2, wrapped_key = NULL, updated_at = NOW() WHERE id = $1',
        [sessionId, JSON.stringify(wraps)],
      );
      if (!updated.rowCount) throw new IdentityServiceError(`Session not found during rewrap commit: ${sessionId}`, 409);
    }
    if (operation.retireManagerIdentityId) {
      await client.query(
        `UPDATE manager_identities SET status = 'retired', retired_at = NOW(),
           encrypted_private_key = '', salt = '', iv = '',
           recovery_encrypted_private_key = '', recovery_salt = '', recovery_iv = '',
           master_recovery_encrypted_private_key = '', master_recovery_salt = '', master_recovery_iv = '', updated_at = NOW()
         WHERE id = $1 AND status = 'current'`,
        [operation.retireManagerIdentityId],
      );
      // Exceptional recovery (issue #70): promote the pending successor owner
      // identity in the same transaction, only after every wrap above has been
      // swapped. Retiring first satisfies the one-current-per-account index.
      if (operation.kind === 'recovery') {
        const retiring = await getIdentityById(client, operation.retireManagerIdentityId);
        for (const targetId of operation.targetManagerIdentityIds) {
          const target = await getIdentityById(client, targetId);
          if (!target || target.status !== 'pending') continue;
          if (retiring && target.firebaseUid !== retiring.firebaseUid) continue;
          const promoted = await client.query(
            // #203 owner invariant: the promoted successor owner identity
            // is admitted at promotion.
            "UPDATE manager_identities SET status = 'current', admitted = TRUE, retired_at = NULL, updated_at = NOW() WHERE id = $1 AND status = 'pending' RETURNING id",
            [targetId],
          );
          if (!promoted.rowCount) throw new IdentityServiceError('Pending successor owner identity could not be promoted', 409);
        }
      }
    }
    if (operation.kind === 'reset-key') {
      await completeKeyResetsForRewrap(client, actorUid, operation);
    }
    await client.query(
      "UPDATE rewrap_operations SET state = 'committed', committed_at = NOW(), updated_at = NOW() WHERE id = $1",
      [operationId],
    );
    const target = operation.retireManagerIdentityId ?? operation.targetManagerIdentityIds.join(',');
    await writeSecurityEvent(client, { actorUid, target, action: 'rewrap.committed', outcome: 'committed', operationId });
    if (operation.kind === 'removal' && operation.retireManagerIdentityId) {
      await writeSecurityEvent(client, { actorUid, target: operation.retireManagerIdentityId, action: 'manager.removal', outcome: 'identity-retired', operationId });
    } else if (operation.kind === 'onboarding') {
      await writeSecurityEvent(client, { actorUid, target, action: 'manager.onboarding', outcome: 'committed', operationId });
    } else if (operation.kind === 'recovery') {
      await writeSecurityEvent(client, { actorUid, target, action: 'owner.master-recovery', outcome: 'committed', operationId });
      // Taxonomy action (security-events.ts, significant/indefinite) for #70.
      await writeSecurityEvent(client, { actorUid, target, action: 'owner.recovery', outcome: 'committed', operationId });
    }
    await client.query('COMMIT');
    return {
      operation: { ...operation, state: 'committed', missingWraps: 0, missingVerifications: 0 },
      alreadyCommitted: false,
    };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* Nothing to roll back after a failed BEGIN. */ }
    throw error;
  } finally {
    client.release();
  }
}


