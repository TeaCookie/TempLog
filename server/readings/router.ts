import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { Pool } from 'pg';
import type { RequestHandler } from 'express';
import {
  IdentityServiceError,
  MANAGER_IDENTITY_SCHEMA_SQL,
  authorizeEnvelopeFetch,
  commitRewrapOperation,
  computeKeyId,
  createManagerIdentity,
  createSuccessorOwnerIdentity,
  getCurrentIdentityForUser,
  getRewrapOperation,
  isValidKeyEnvelope,
  listCurrentManagerIdentities,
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
 *
 * Issue #70: PUT /manager-identity/successor creates the pending successor
 * owner identity for exceptional recovery, and POST /rewrap/operations with
 * kind `recovery` + successorOwnerIdentityId prepares that rewrap (the
 * retained-session scope and agreement gate live in owner-recovery.ts; the
 * operator's offline master key never reaches this server).
 */

function identityJson(identity: ManagerIdentityRecord) {
  return {
    managerIdentityId: identity.managerIdentityId,
    firebaseUid: identity.firebaseUid,
    publicKeyPem: identity.publicKeyPem,
    keyId: identity.keyId,
    isOwner: identity.isOwner,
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
      await pool.query('ALTER TABLE app_users ADD COLUMN IF NOT EXISTS is_owner BOOLEAN NOT NULL DEFAULT FALSE');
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
              `INSERT INTO manager_identities (id,firebase_uid,public_key_pem,key_id,is_owner,status,encrypted_private_key,salt,iv,kdf_iterations,recovery_encrypted_private_key,recovery_salt,recovery_iv,recovery_kdf_iterations)
               VALUES ($1,$2,$3,$4,TRUE,'current',$5,$6,$7,$8,$9,$10,$11,$12)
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

  router.get('/public-key', requireUser, ensureSchema, async (_request, response) => {
    try {
      const managers = await listCurrentManagerIdentities(pool);
      if (!managers.length) {
        response.status(503).set('Cache-Control', 'no-store').json({ error: 'No manager has set up an encryption key yet' });
        return;
      }
      response.set('Cache-Control', 'no-store').json({ managers: managers.map(publicManagerJson) });
    } catch { response.status(503).json({ error: 'Could not load the encryption public keys' }); }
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

  type IdentityBody = {
    publicKeyPem?: unknown; encryptedPrivateKey?: unknown; salt?: unknown; iv?: unknown;
    kdfIterations?: unknown; recoveryEncryptedPrivateKey?: unknown; recoverySalt?: unknown;
    recoveryIv?: unknown; recoveryKdfIterations?: unknown;
  } | undefined;
  const identityInputFromBody = (body: IdentityBody) => ({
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
  const createOwnIdentity: RequestHandler = async (request, response) => {
    const body = request.body as IdentityBody;
    try {
      const identity = await createManagerIdentity(pool, request.authUser!.uid, identityInputFromBody(body));
      response.status(201).set('Cache-Control', 'no-store').json({ identity: identityJson(identity) });
    } catch (error) { handleServiceError(error, response, 'Could not save the manager identity'); }
  };
  router.put('/manager-identity', requireManager, ensureSchema, createOwnIdentity);
  router.put('/admin-key', requireManager, ensureSchema, createOwnIdentity);

  const createOwnSuccessor: RequestHandler = async (request, response) => {
    const body = request.body as IdentityBody;
    try {
      const identity = await createSuccessorOwnerIdentity(pool, request.authUser!.uid, identityInputFromBody(body));
      response.status(201).set('Cache-Control', 'no-store').json({ identity: identityJson(identity) });
    } catch (error) { handleServiceError(error, response, 'Could not save the successor owner identity'); }
  };
  router.put('/manager-identity/successor', requireManager, ensureSchema, createOwnSuccessor);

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

  router.post('/rewrap/operations', requireManager, ensureSchema, async (request, response) => {
    try {
      const body = request.body as {
        kind?: unknown; targetManagerIdentityIds?: unknown; sessionIds?: unknown;
        retireManagerIdentityId?: unknown; successorOwnerIdentityId?: unknown; expectedKeyHashes?: unknown;
      } | undefined;
      const operation = await prepareRewrapOperation(pool, request.authUser!.uid, {
        kind: body?.kind,
        targetManagerIdentityIds: body?.targetManagerIdentityIds,
        sessionIds: body?.sessionIds,
        retireManagerIdentityId: body?.retireManagerIdentityId,
        successorOwnerIdentityId: body?.successorOwnerIdentityId,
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
