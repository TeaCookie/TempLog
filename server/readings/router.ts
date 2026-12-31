import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { Pool } from 'pg';
import type { RequestHandler } from 'express';
import {
  IdentityServiceError,
  MANAGER_IDENTITY_SCHEMA_SQL,
  applyDirectoryAdmission,
  authorizeEnvelopeFetch,
  commitRewrapOperation,
  computeKeyId,
  createManagerIdentity,
  getCurrentIdentityForUser,
  getLatestKeyResetForUser,
  getRewrapOperation,
  isValidKeyEnvelope,
  listAwaitingRewrapResets,
  listCurrentManagerIdentities,
  listRewrapOperationsForIdentity,
  listStagedWrapsForManager,
  prepareRewrapOperation,
  recordRewrapVerification,
  setExpectedKeyHashes,
  updateEnvelopesAfterRecovery,
  updatePassphraseEnvelope,
  updateRecoveryEnvelope,
  uploadRewrapWraps,
  type ManagerIdentityRecord,
} from '../manager-identities.js';
import { OWNER_RECOVERY_SCHEMA_SQL } from '../owner-recovery.js';
import {
  canonicalManagerDirectory,
  parseManagerDirectory,
  verifyManagerDirectorySignature,
} from '../owner-directory.js';

/**
 * Canonical identity-record APIs (issue #69; issue #74 stacks unlock timeout
 * and recovery rotation on these records):
 * - GET  /public-key            -> { managers: [{managerIdentityId, publicKeyPem, keyId, isOwner}] }
 * - GET  /manager-identity      -> { identity: <caller's own record> | null }
 * - PUT  /manager-identity      -> create the caller's own identity (409 if one exists)
 * - PUT  /manager-identity/passphrase  -> replace caller's passphrase envelope
 * - PUT  /manager-identity/recovery    -> replace caller's recovery envelope
 * - PUT  /manager-identity/recovery-rotation -> atomically replace passphrase +
 *   recovery envelopes after a successful personal recovery (issue #74);
 *   body {passphraseEnvelope, recoveryEnvelope}; the used recovery key is
 *   invalidated and the replacement audited (`recovery.key-rotated`)
 * - POST /rewrap/operations, PUT .../wraps, PUT .../key-hashes,
 *   GET  .../wraps?managerIdentityId=..., POST .../verify, POST .../commit
 * The legacy /admin-key* routes remain as aliases of the per-manager routes and
 * no longer read the singleton `admin_key_vault` table, which is migrated once
 * into the owner identity record during schema setup when possible.
 *
 * Issue #74: GET /manager-identity is the private-key envelope fetch. It is
 * throttled and audited per account (`key-envelope.fetch`, routine 90-day
 * class for issue #71) via `authorizeEnvelopeFetch`; over-limit fetches get
 * 429 with `Retry-After`. This throttles online fetching as an anomaly
 * signal only; it cannot stop offline guessing against a stolen envelope.
 */

function identityJson(identity: ManagerIdentityRecord) {
  return {
    managerIdentityId: identity.managerIdentityId,
    firebaseUid: identity.firebaseUid,
    publicKeyPem: identity.publicKeyPem,
    keyId: identity.keyId,
    isOwner: identity.isOwner,
    admitted: identity.admitted,
    status: identity.status,
    ...identity.passphraseEnvelope,
    recoveryEncryptedPrivateKey: identity.recoveryEnvelope?.encryptedPrivateKey ?? null,
    recoverySalt: identity.recoveryEnvelope?.salt ?? null,
    recoveryIv: identity.recoveryEnvelope?.iv ?? null,
    recoveryKdfIterations: identity.recoveryEnvelope?.kdfIterations ?? null,
    createdAt: identity.createdAt,
    retiredAt: identity.retiredAt,
  };
}

function publicManagerJson(identity: ManagerIdentityRecord) {
  return {
    managerIdentityId: identity.managerIdentityId,
    publicKeyPem: identity.publicKeyPem,
    keyId: identity.keyId,
    isOwner: identity.isOwner,
  };
}

function handleServiceError(error: unknown, response: { status(code: number): { json(body: unknown): unknown }; }, fallback: string): void {
  if (error instanceof IdentityServiceError) {
    response.status(error.status).json({ error: error.message });
    return;
  }
  response.status(503).json({ error: fallback });
}

export type EnvelopeFetchRecorder = (
  actor: { uid: string; email: string },
  outcome: 'success' | 'failure',
) => Promise<void>;

export function createReadingsRouter(
  pool: Pool,
  requireManager: RequestHandler,
  requireUser: RequestHandler,
  recordEnvelopeFetch?: EnvelopeFetchRecorder,
  options: { now?: () => Date; envelopeFetchLimit?: number; envelopeFetchWindowMs?: number } = {},
): Router {
  const router = Router();
  let schemaReady: Promise<unknown> | undefined;
  const ensureSchema: RequestHandler = async (_request, response, next) => {
    schemaReady ??= (async () => {
      for (const sql of MANAGER_IDENTITY_SCHEMA_SQL) await pool.query(sql);
      for (const sql of OWNER_RECOVERY_SCHEMA_SQL) await pool.query(sql);
      await pool.query(`CREATE TABLE IF NOT EXISTS owner_signing_keys (
        firebase_uid TEXT PRIMARY KEY, public_key_pem TEXT NOT NULL, key_id TEXT NOT NULL,
        encrypted_private_key TEXT NOT NULL, salt TEXT NOT NULL, iv TEXT NOT NULL,
        kdf_iterations INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
      await pool.query(`CREATE TABLE IF NOT EXISTS manager_directories (
        id UUID PRIMARY KEY, version INTEGER NOT NULL UNIQUE, directory TEXT NOT NULL,
        signature TEXT NOT NULL, signing_key_id TEXT NOT NULL, created_by TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
      await pool.query('ALTER TABLE app_users ADD COLUMN IF NOT EXISTS is_owner BOOLEAN NOT NULL DEFAULT FALSE');
      // Issue #203 admission backfill (idempotent, safe to re-run each
      // startup): a current identity is admitted iff it is the designated
      // owner's or is listed in the latest published directory. On the
      // pre-#203 production set this admits owner + main manager and
      // leaves the spectator unadmitted.
      await pool.query(`UPDATE manager_identities mi SET admitted = (
        mi.is_owner = TRUE
        OR EXISTS (SELECT 1 FROM app_users a WHERE a.firebase_uid = mi.firebase_uid AND a.is_owner = TRUE AND a.role = 'manager' AND a.active = TRUE)
        OR EXISTS (SELECT 1 FROM manager_directories d
          WHERE d.version = (SELECT COALESCE(MAX(version), 0) FROM manager_directories)
            AND d.directory::jsonb @> jsonb_build_object('managers', jsonb_build_array(jsonb_build_object('managerIdentityId', mi.id::text))))
      ), updated_at = NOW() WHERE mi.status = 'current'`);
      // One-time migration of the retired singleton vault into the designated
      // owner's identity record. The vault table itself is left in place but is
      // never read by request handlers again.
      const vault = await pool.query<{
        public_key_pem: string; encrypted_private_key: string; salt: string; iv: string; kdf_iterations: number;
        recovery_encrypted_private_key: string | null; recovery_salt: string | null;
        recovery_iv: string | null; recovery_kdf_iterations: number | null;
      }>('SELECT public_key_pem, encrypted_private_key, salt, iv, kdf_iterations, recovery_encrypted_private_key, recovery_salt, recovery_iv, recovery_kdf_iterations FROM admin_key_vault WHERE id = 1')
        .catch(() => ({ rows: [], rowCount: 0 } as { rows: never[]; rowCount: number }));
      const vaultRow = vault.rows[0];
      if (vaultRow) {
        const owners = await pool.query<{ firebase_uid: string }>(
          "SELECT firebase_uid FROM app_users WHERE is_owner = TRUE AND active = TRUE AND role = 'manager'",
        );
        const ownerUid = owners.rowCount === 1 ? owners.rows[0].firebase_uid : undefined;
        if (ownerUid && !(await getCurrentIdentityForUser(pool, ownerUid))) {
          const recovery = vaultRow.recovery_encrypted_private_key ? {
            encryptedPrivateKey: vaultRow.recovery_encrypted_private_key,
            salt: vaultRow.recovery_salt ?? '',
            iv: vaultRow.recovery_iv ?? '',
            kdfIterations: vaultRow.recovery_kdf_iterations ?? 0,
          } : null;
          const passphraseValid = isValidKeyEnvelope({
            encryptedPrivateKey: vaultRow.encrypted_private_key, salt: vaultRow.salt,
            iv: vaultRow.iv, kdfIterations: vaultRow.kdf_iterations,
          });
          const recoveryValid = !recovery || isValidKeyEnvelope(recovery);
          if (passphraseValid && recoveryValid) {
            await pool.query(
              `INSERT INTO manager_identities (id,firebase_uid,public_key_pem,key_id,is_owner,status,encrypted_private_key,salt,iv,kdf_iterations,recovery_encrypted_private_key,recovery_salt,recovery_iv,recovery_kdf_iterations,admitted)
               VALUES ($1,$2,$3,$4,TRUE,'current',$5,$6,$7,$8,$9,$10,$11,$12,TRUE)
               ON CONFLICT (firebase_uid) WHERE status = 'current' DO NOTHING`,
              [
                randomUUID(), ownerUid, vaultRow.public_key_pem, computeKeyId(vaultRow.public_key_pem),
                vaultRow.encrypted_private_key, vaultRow.salt, vaultRow.iv, vaultRow.kdf_iterations,
                recovery?.encryptedPrivateKey ?? null, recovery?.salt ?? null, recovery?.iv ?? null, recovery?.kdfIterations ?? null,
              ],
            );
          }
        }
      }
    })();
    try { await schemaReady; next(); }
    catch { schemaReady = undefined; response.status(503).json({ error: 'Reading storage is unavailable' }); }
  };

  // Identities eligible to be offered to recorders: current status AND an
  // active manager account (#138 key stacking) AND admitted (#203).
  // Leftover identities from deleted/fake accounts and revoked managers
  // drop out here even while their identity row still says 'current', and
  // a freshly created identity stays invisible until a signed-directory
  // publish admits it. The owner identity is always admitted, so the
  // pre-v1 offered set after owner setup is exactly {owner}.
  const offerableManagers = async (): Promise<ManagerIdentityRecord[]> => {
    return (await fullSetManagers()).filter(manager => manager.admitted);
  };

  // Owner-view full set (#203): every current identity of an active
  // manager account, admitted or not. Used to build signed directories
  // and rewrap target lists; never served to recorders/non-owners.
  const fullSetManagers = async (): Promise<ManagerIdentityRecord[]> => {
    const activeManagers = await pool.query("SELECT firebase_uid FROM app_users WHERE role = 'manager' AND active = TRUE");
    const activeUids = new Set(activeManagers.rows.map(row => String(row.firebase_uid)));
    return (await listCurrentManagerIdentities(pool)).filter(manager => activeUids.has(manager.firebaseUid));
  };

  router.get('/public-key', requireUser, ensureSchema, async (_request, response) => {
    try {
      const managers = await offerableManagers();
      if (!managers.length) {
        response.status(503).set('Cache-Control', 'no-store').json({ error: 'No manager has set up an encryption key yet' });
        return;
      }
      response.set('Cache-Control', 'no-store').json({ managers: managers.map(publicManagerJson) });
    } catch { response.status(503).json({ error: 'Could not load the encryption public keys' }); }
  });

  // Owner-only full-set listing (#203): current identities of active
  // managers including unadmitted ones, each flagged with `admitted`.
  // The owner uses this opposite view to build signed directories (the
  // publish is the admission decision) and rewrap target lists (e.g. a
  // reset manager's new, still-unadmitted identity). Non-owners — main
  // manager and recorders alike — get 403 and keep the admitted-only
  // listing above.
  router.get('/public-key/all', requireUser, ensureSchema, async (request, response) => {
    if (!request.authUser?.isOwner) {
      response.status(403).json({ error: 'Only the designated owner can list all manager identities' });
      return;
    }
    try {
      const managers = await fullSetManagers();
      response.set('Cache-Control', 'no-store').json({
        managers: managers.map(manager => ({ ...publicManagerJson(manager), admitted: manager.admitted })),
      });
    } catch { response.status(503).json({ error: 'Could not load the manager identities' }); }
  });

  // Owner signing key + signed manager directory (#138): recorders pin
  // the owner's signing fingerprint once (out-of-band/QR), then verify
  // every published directory against it instead of gathering each
  // manager's fingerprint. The private signing key never leaves the
  // owner's browser unencrypted; the server stores only its passphrase
  // envelope (own-record fetch, owner-only) and the public key.
  router.put('/owner-signing-key', requireUser, ensureSchema, async (request, response) => {
    if (!request.authUser?.isOwner) { response.status(403).json({ error: 'Only the designated owner can create the owner signing key' }); return; }
    const body = request.body as { publicKeyPem?: unknown; keyId?: unknown; encryptedPrivateKey?: unknown; salt?: unknown; iv?: unknown; kdfIterations?: unknown } | undefined;
    if (typeof body?.publicKeyPem !== 'string' || typeof body.keyId !== 'string') {
      response.status(400).json({ error: 'An RSA public key and its fingerprint are required' }); return;
    }
    let keyId: string;
    try { keyId = computeKeyId(body.publicKeyPem); }
    catch { response.status(400).json({ error: 'Signing key must be a valid RSA-2048 public key' }); return; }
    if (body.keyId !== keyId) { response.status(400).json({ error: 'Signing key fingerprint does not match the public key' }); return; }
    const envelope = { encryptedPrivateKey: body.encryptedPrivateKey, salt: body.salt, iv: body.iv, kdfIterations: body.kdfIterations };
    if (!isValidKeyEnvelope(envelope)) { response.status(400).json({ error: 'Signing key protection envelope is invalid' }); return; }
    try {
      const inserted = await pool.query(
        `INSERT INTO owner_signing_keys (firebase_uid, public_key_pem, key_id, encrypted_private_key, salt, iv, kdf_iterations)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (firebase_uid) DO NOTHING RETURNING firebase_uid`,
        [request.authUser.uid, body.publicKeyPem, keyId, envelope.encryptedPrivateKey, envelope.salt, envelope.iv, envelope.kdfIterations],
      );
      if (!inserted.rowCount) { response.status(409).json({ error: 'An owner signing key already exists' }); return; }
      response.status(201).json({ keyId });
    } catch { response.status(503).json({ error: 'Could not store the owner signing key' }); }
  });

  router.get('/owner-signing-key', requireUser, ensureSchema, async (_request, response) => {
    try {
      const result = await pool.query<{ public_key_pem: string; key_id: string }>(
        `SELECT s.public_key_pem, s.key_id FROM owner_signing_keys s
         JOIN app_users a ON a.firebase_uid = s.firebase_uid
         WHERE a.is_owner = TRUE AND a.active = TRUE LIMIT 1`,
      );
      const row = result.rows[0];
      if (!row) { response.status(404).json({ error: 'No owner signing key has been created yet' }); return; }
      response.set('Cache-Control', 'no-store').json({ publicKeyPem: row.public_key_pem, keyId: row.key_id });
    } catch { response.status(503).json({ error: 'Could not load the owner signing key' }); }
  });

  router.get('/owner-signing-key/own', requireUser, ensureSchema, async (request, response) => {
    if (!request.authUser?.isOwner) { response.status(403).json({ error: 'Only the designated owner can access the owner signing key' }); return; }
    try {
      const result = await pool.query<{ public_key_pem: string; key_id: string; encrypted_private_key: string; salt: string; iv: string; kdf_iterations: number }>(
        'SELECT public_key_pem, key_id, encrypted_private_key, salt, iv, kdf_iterations FROM owner_signing_keys WHERE firebase_uid = $1',
        [request.authUser.uid],
      );
      const row = result.rows[0];
      if (!row) { response.status(404).json({ error: 'No owner signing key has been created yet' }); return; }
      response.set('Cache-Control', 'no-store').json({
        publicKeyPem: row.public_key_pem, keyId: row.key_id,
        encryptedPrivateKey: row.encrypted_private_key, salt: row.salt, iv: row.iv, kdfIterations: row.kdf_iterations,
      });
    } catch { response.status(503).json({ error: 'Could not load the owner signing key' }); }
  });

  router.get('/manager-directory', requireUser, ensureSchema, async (_request, response) => {
    try {
      const result = await pool.query<{ version: number; directory: string; signature: string; signing_key_id: string; signing_public_key_pem: string }>(
        `SELECT d.version, d.directory, d.signature, d.signing_key_id, s.public_key_pem AS signing_public_key_pem
         FROM manager_directories d JOIN owner_signing_keys s ON s.key_id = d.signing_key_id
         ORDER BY d.version DESC LIMIT 1`,
      );
      const row = result.rows[0];
      if (!row) { response.status(404).json({ error: 'No manager directory has been published yet' }); return; }
      response.set('Cache-Control', 'no-store').json({
        version: Number(row.version), directory: row.directory, signature: row.signature,
        signingKeyId: row.signing_key_id, signingPublicKeyPem: row.signing_public_key_pem,
      });
    } catch { response.status(503).json({ error: 'Could not load the manager directory' }); }
  });

  router.put('/manager-directory', requireUser, ensureSchema, async (request, response) => {
    if (!request.authUser?.isOwner) { response.status(403).json({ error: 'Only the designated owner can publish the manager directory' }); return; }
    const body = request.body as { version?: unknown; directory?: unknown; signature?: unknown } | undefined;
    if (typeof body?.directory !== 'string' || typeof body.signature !== 'string' || typeof body.version !== 'number') {
      response.status(400).json({ error: 'A directory version, canonical directory text, and signature are required' }); return;
    }
    const parsed = parseManagerDirectory(body.directory);
    if (!parsed || parsed.version !== body.version) { response.status(400).json({ error: 'Manager directory is invalid' }); return; }
    const canonical = canonicalManagerDirectory(parsed.version, parsed.managers);
    if (canonical !== body.directory) { response.status(400).json({ error: 'Manager directory must be in canonical form' }); return; }
    const listedIds = parsed.managers.map(manager => manager.managerIdentityId);
    if (new Set(listedIds).size !== listedIds.length) {
      response.status(400).json({ error: 'Manager directory lists a manager more than once' }); return;
    }
    try {
      const signing = await pool.query<{ public_key_pem: string; key_id: string }>(
        'SELECT public_key_pem, key_id FROM owner_signing_keys WHERE firebase_uid = $1', [request.authUser.uid],
      );
      const signingRow = signing.rows[0];
      if (!signingRow) { response.status(400).json({ error: 'Create the owner signing key before publishing the directory' }); return; }
      if (!verifyManagerDirectorySignature(signingRow.public_key_pem, canonical, body.signature)) {
        response.status(400).json({ error: 'Manager directory signature is invalid' }); return;
      }
      // Admission validation (#203): the directory may list any subset of
      // the full current-of-active set — every entry must be a current
      // identity of an active manager account with a matching keyId. It
      // no longer has to equal the offered (admitted) set, and it must
      // include the publishing owner's own identity (owner invariant:
      // the owner can never be published out of the admitted set).
      const fullSet = await fullSetManagers();
      const byIdentityId = new Map(fullSet.map(manager => [manager.managerIdentityId, manager]));
      for (const entry of parsed.managers) {
        const identity = byIdentityId.get(entry.managerIdentityId);
        if (!identity || identity.keyId !== entry.keyId) {
          response.status(400).json({ error: 'Manager directory entry does not match a current identity of an active manager' }); return;
        }
      }
      const ownerIdentity = await getCurrentIdentityForUser(pool, request.authUser.uid);
      if (!ownerIdentity || !listedIds.includes(ownerIdentity.managerIdentityId)) {
        response.status(400).json({ error: 'Manager directory must include the publishing owner' }); return;
      }
      const latest = await pool.query<{ v: number | string }>('SELECT COALESCE(MAX(version), 0) AS v FROM manager_directories');
      if (parsed.version !== Number(latest.rows[0]?.v ?? 0) + 1) {
        response.status(409).json({ error: 'Manager directory version must be the next version' }); return;
      }
      // Publish = admission, atomically: insert the directory row, flip
      // `admitted` to exactly the listed set (owner invariant aside),
      // and audit each flip in the same transaction.
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          'INSERT INTO manager_directories (id, version, directory, signature, signing_key_id, created_by) VALUES ($1,$2,$3,$4,$5,$6)',
          [randomUUID(), parsed.version, canonical, body.signature, signingRow.key_id, request.authUser.uid],
        );
        await applyDirectoryAdmission(client, request.authUser.uid, listedIds);
        await client.query('COMMIT');
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch { /* Nothing to roll back after a failed BEGIN. */ }
        throw error;
      } finally {
        client.release();
      }
      response.status(201).json({ version: parsed.version });
    } catch { response.status(503).json({ error: 'Could not publish the manager directory' }); }
  });


  const getOwnIdentity: RequestHandler = async (request, response) => {
    const recordFetch = async (outcome: 'success' | 'failure') => {
      if (!recordEnvelopeFetch || !request.authUser) return;
      try { await recordEnvelopeFetch(request.authUser, outcome); }
      catch { console.error('Failed to record envelope.fetch security event'); }
    };
    try {
      // Envelope fetch: throttle + audit per account before returning any
      // envelope material (issue #74, spec 12.1). Fails closed if the audit
      // store is unavailable, rather than serving envelopes unaudited.
      const decision = await authorizeEnvelopeFetch(pool, request.authUser!.uid, {
        now: (options.now ?? (() => new Date()))(),
        limit: options.envelopeFetchLimit,
        windowMs: options.envelopeFetchWindowMs,
      });
      if (!decision.allowed) {
        response.status(429)
          .set('Cache-Control', 'no-store')
          .set('Retry-After', String(decision.retryAfterSeconds))
          .json({ error: 'Too many key-envelope fetches. Wait and try again.', retryAfterSeconds: decision.retryAfterSeconds });
        return;
      }
      const identity = await getCurrentIdentityForUser(pool, request.authUser!.uid);
      response.set('Cache-Control', 'no-store').json({ identity: identity ? identityJson(identity) : null });
      await recordFetch('success');
    } catch { await recordFetch('failure'); response.status(503).json({ error: 'Could not load the manager identity' }); }
  };
  router.get('/manager-identity', requireManager, ensureSchema, getOwnIdentity);
  router.get('/admin-key', requireManager, ensureSchema, getOwnIdentity);

  const createOwnIdentity: RequestHandler = async (request, response) => {
    const body = request.body as {
      publicKeyPem?: unknown; encryptedPrivateKey?: unknown; salt?: unknown; iv?: unknown;
      kdfIterations?: unknown; recoveryEncryptedPrivateKey?: unknown; recoverySalt?: unknown;
      recoveryIv?: unknown; recoveryKdfIterations?: unknown;
    } | undefined;
    try {
      const identity = await createManagerIdentity(pool, request.authUser!.uid, {
        publicKeyPem: body?.publicKeyPem,
        passphraseEnvelope: {
          encryptedPrivateKey: body?.encryptedPrivateKey, salt: body?.salt,
          iv: body?.iv, kdfIterations: body?.kdfIterations,
        },
        recoveryEnvelope: {
          encryptedPrivateKey: body?.recoveryEncryptedPrivateKey, salt: body?.recoverySalt,
          iv: body?.recoveryIv, kdfIterations: body?.recoveryKdfIterations,
        },
      });
      response.status(201).set('Cache-Control', 'no-store').json({ identity: identityJson(identity) });
    } catch (error) { handleServiceError(error, response, 'Could not save the manager identity'); }
  };
  router.put('/manager-identity', requireManager, ensureSchema, createOwnIdentity);
  router.put('/admin-key', requireManager, ensureSchema, createOwnIdentity);

  const updatePassphrase: RequestHandler = async (request, response) => {
    try {
      await updatePassphraseEnvelope(pool, request.authUser!.uid, request.body);
      response.set('Cache-Control', 'no-store').json({ saved: true });
    } catch (error) { handleServiceError(error, response, 'Could not update the manager passphrase'); }
  };
  router.put('/manager-identity/passphrase', requireManager, ensureSchema, updatePassphrase);
  router.put('/admin-key/passphrase', requireManager, ensureSchema, updatePassphrase);

  const updateRecovery: RequestHandler = async (request, response) => {
    try {
      await updateRecoveryEnvelope(pool, request.authUser!.uid, request.body);
      response.set('Cache-Control', 'no-store').json({ saved: true });
    } catch (error) { handleServiceError(error, response, 'Could not save the recovery key'); }
  };
  router.put('/manager-identity/recovery', requireManager, ensureSchema, updateRecovery);
  router.put('/admin-key/recovery', requireManager, ensureSchema, updateRecovery);

  const rotateAfterRecovery: RequestHandler = async (request, response) => {
    try {
      const body = request.body as { passphraseEnvelope?: unknown; recoveryEnvelope?: unknown } | undefined;
      await updateEnvelopesAfterRecovery(pool, request.authUser!.uid, {
        passphraseEnvelope: body?.passphraseEnvelope,
        recoveryEnvelope: body?.recoveryEnvelope,
      });
      response.set('Cache-Control', 'no-store').json({ saved: true, rotated: true });
    } catch (error) { handleServiceError(error, response, 'Could not rotate the recovery key'); }
  };
  router.put('/manager-identity/recovery-rotation', requireManager, ensureSchema, rotateAfterRecovery);
  router.put('/admin-key/recovery-rotation', requireManager, ensureSchema, rotateAfterRecovery);

  // Manager key-reset status (issue #144): the recovered manager reads
  // their own latest reset at unlock (pending-rewrap notice); the reset
  // itself is requested from POST /api/accounts/:uid/reset-key.
  router.get('/manager-identity/reset-status', requireManager, ensureSchema, async (request, response) => {
    try {
      const reset = await getLatestKeyResetForUser(pool, request.authUser!.uid);
      response.set('Cache-Control', 'no-store').json({
        reset: reset ? {
          id: reset.id, firebaseUid: reset.firebaseUid,
          displacedManagerIdentityId: reset.displacedManagerIdentityId,
          status: reset.status, requestedBy: reset.requestedBy,
          rewrapOperationId: reset.rewrapOperationId,
          createdAt: reset.createdAt, completedAt: reset.completedAt,
        } : null,
      });
    } catch { response.status(503).json({ error: 'Could not load the key reset status' }); }
  });

  // Resets awaiting the owner's recovery rewrap (issue #144): owner-only
  // discovery for the automatic background rewrap at owner unlock.
  router.get('/rewrap/reset-rewraps', requireManager, ensureSchema, async (request, response) => {
    if (!request.authUser?.isOwner) {
      response.status(403).json({ error: 'Only the designated owner can run a recovery rewrap' });
      return;
    }
    try {
      const resets = await listAwaitingRewrapResets(pool);
      response.set('Cache-Control', 'no-store').json({
        resets: resets.map(reset => ({
          id: reset.id, firebaseUid: reset.firebaseUid,
          newManagerIdentityId: reset.newManagerIdentityId,
          displacedManagerIdentityId: reset.displacedManagerIdentityId,
          status: reset.status,
        })),
      });
    } catch { response.status(503).json({ error: 'Could not load pending key resets' }); }
  });

  // Pending-rewrap discovery (issue #144): operations targeting one
  // identity, for the target manager's unlock-time verification and the
  // owner's automatic resume. A manager lists only their own identity;
  // the designated owner may list any (to resume what they initiated).
  router.get('/rewrap/operations', requireManager, ensureSchema, async (request, response) => {
    try {
      const managerIdentityId = request.query.managerIdentityId;
      if (typeof managerIdentityId !== 'string' || !managerIdentityId) {
        response.status(400).json({ error: 'A managerIdentityId query parameter is required' });
        return;
      }
      if (!request.authUser?.isOwner) {
        const ownIdentity = await getCurrentIdentityForUser(pool, request.authUser!.uid);
        if (!ownIdentity || ownIdentity.managerIdentityId !== managerIdentityId) {
          response.status(403).json({ error: 'A manager may list only their own pending rewraps' });
          return;
        }
      }
      const operations = await listRewrapOperationsForIdentity(pool, managerIdentityId);
      response.set('Cache-Control', 'no-store').json({ operations });
    } catch (error) { handleServiceError(error, response, 'Could not list rewrap operations'); }
  });

  router.post('/rewrap/operations', requireManager, ensureSchema, async (request, response) => {
    try {
      const body = request.body as {
        kind?: unknown; targetManagerIdentityIds?: unknown; sessionIds?: unknown;
        retireManagerIdentityId?: unknown; expectedKeyHashes?: unknown;
      } | undefined;
      const operation = await prepareRewrapOperation(pool, request.authUser!.uid, {
        kind: body?.kind,
        targetManagerIdentityIds: body?.targetManagerIdentityIds,
        sessionIds: body?.sessionIds,
        retireManagerIdentityId: body?.retireManagerIdentityId,
        expectedKeyHashes: body?.expectedKeyHashes,
      });
      response.status(201).set('Cache-Control', 'no-store').json({ operation });
    } catch (error) { handleServiceError(error, response, 'Could not prepare the rewrap operation'); }
  });

  router.get('/rewrap/operations/:id', requireManager, ensureSchema, async (request, response) => {
    try {
      const operation = await getRewrapOperation(pool, String(request.params.id));
      response.set('Cache-Control', 'no-store').json({ operation });
    } catch (error) { handleServiceError(error, response, 'Could not load the rewrap operation'); }
  });

  router.put('/rewrap/operations/:id/wraps', requireManager, ensureSchema, async (request, response) => {
    try {
      const body = request.body as { wraps?: unknown } | undefined;
      const operation = await uploadRewrapWraps(pool, request.authUser!.uid, String(request.params.id), body?.wraps);
      response.set('Cache-Control', 'no-store').json({ operation });
    } catch (error) { handleServiceError(error, response, 'Could not upload staged wraps'); }
  });

  router.get('/rewrap/operations/:id/wraps', requireManager, ensureSchema, async (request, response) => {
    try {
      const managerIdentityId = request.query.managerIdentityId;
      if (typeof managerIdentityId !== 'string' || !managerIdentityId) {
        response.status(400).json({ error: 'A managerIdentityId query parameter is required' });
        return;
      }
      const ownIdentity = await getCurrentIdentityForUser(pool, request.authUser!.uid);
      if (!ownIdentity || ownIdentity.managerIdentityId !== managerIdentityId) {
        response.status(403).json({ error: 'A manager may fetch only their own staged wraps' });
        return;
      }
      const wraps = await listStagedWrapsForManager(pool, String(request.params.id), managerIdentityId);
      response.set('Cache-Control', 'no-store').json({ wraps });
    } catch (error) { handleServiceError(error, response, 'Could not load staged wraps'); }
  });

  router.put('/rewrap/operations/:id/key-hashes', requireManager, ensureSchema, async (request, response) => {
    try {
      const body = request.body as { expectedKeyHashes?: unknown } | undefined;
      const operation = await setExpectedKeyHashes(pool, request.authUser!.uid, String(request.params.id), body?.expectedKeyHashes);
      response.set('Cache-Control', 'no-store').json({ operation });
    } catch (error) { handleServiceError(error, response, 'Could not record session key hashes'); }
  });

  router.post('/rewrap/operations/:id/verify', requireManager, ensureSchema, async (request, response) => {
    try {
      const body = request.body as { sessionId?: unknown; managerIdentityId?: unknown; keyHash?: unknown } | undefined;
      const operation = await recordRewrapVerification(pool, request.authUser!.uid, String(request.params.id), {
        sessionId: body?.sessionId, managerIdentityId: body?.managerIdentityId, keyHash: body?.keyHash,
      });
      response.set('Cache-Control', 'no-store').json({ operation });
    } catch (error) { handleServiceError(error, response, 'Could not record verification'); }
  });

  router.post('/rewrap/operations/:id/commit', requireManager, ensureSchema, async (request, response) => {
    try {
      const result = await commitRewrapOperation(pool, request.authUser!.uid, String(request.params.id));
      response.set('Cache-Control', 'no-store').json({ operation: result.operation, alreadyCommitted: result.alreadyCommitted });
    } catch (error) { handleServiceError(error, response, 'Could not commit the rewrap operation'); }
  });

  return router;
}
