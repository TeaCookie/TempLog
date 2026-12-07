import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { Pool } from 'pg';
import type { RequestHandler } from 'express';

const KEY_VAULT_KDF_ITERATIONS = 600_000;

type KeyEnvelopeBody = {
  encryptedPrivateKey?: unknown;
  salt?: unknown;
  iv?: unknown;
  kdfIterations?: unknown;
};

function isValidEnvelope(value: KeyEnvelopeBody | undefined): value is {
  encryptedPrivateKey: string; salt: string; iv: string; kdfIterations: number;
} {
  return typeof value?.encryptedPrivateKey === 'string' &&
    /^[A-Za-z0-9_-]{100,4096}$/.test(value.encryptedPrivateKey) &&
    typeof value.salt === 'string' && /^[A-Za-z0-9_-]{22}$/.test(value.salt) &&
    typeof value.iv === 'string' && /^[A-Za-z0-9_-]{16}$/.test(value.iv) &&
    value.kdfIterations === KEY_VAULT_KDF_ITERATIONS;
}

export function createReadingsRouter(
  pool: Pool,
  requireManager: RequestHandler,
  requireRecorder: RequestHandler,
  requireUser: RequestHandler,
): Router {
  const router = Router();
  let schemaReady: Promise<unknown> | undefined;
  const ensureSchema: RequestHandler = async (_request, response, next) => {
    schemaReady ??= (async () => {
      await pool.query(`CREATE TABLE IF NOT EXISTS readings (
        id UUID PRIMARY KEY, ciphertext TEXT NOT NULL, uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS admin_key_vault (
        id SMALLINT PRIMARY KEY CHECK (id = 1),
        public_key_pem TEXT NOT NULL,
        encrypted_private_key TEXT NOT NULL,
        salt TEXT NOT NULL,
        iv TEXT NOT NULL,
        kdf_iterations INTEGER NOT NULL CHECK (kdf_iterations = ${KEY_VAULT_KDF_ITERATIONS}),
        recovery_encrypted_private_key TEXT,
        recovery_salt TEXT,
        recovery_iv TEXT,
        recovery_kdf_iterations INTEGER,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await pool.query('ALTER TABLE admin_key_vault ADD COLUMN IF NOT EXISTS recovery_encrypted_private_key TEXT');
      await pool.query('ALTER TABLE admin_key_vault ADD COLUMN IF NOT EXISTS recovery_salt TEXT');
      await pool.query('ALTER TABLE admin_key_vault ADD COLUMN IF NOT EXISTS recovery_iv TEXT');
      await pool.query('ALTER TABLE admin_key_vault ADD COLUMN IF NOT EXISTS recovery_kdf_iterations INTEGER');
    })();
    try { await schemaReady; next(); }
    catch { schemaReady = undefined; response.status(503).json({ error: 'Reading storage is unavailable' }); }
  };

  router.get('/public-key', requireUser, ensureSchema, async (_request, response) => {
    try {
      const result = await pool.query<{ public_key_pem: string }>(
        'SELECT public_key_pem FROM admin_key_vault WHERE id = 1',
      );
      if (!result.rowCount) {
        response.status(503).set('Cache-Control', 'no-store').json({ error: 'The manager has not set up the encryption key yet' });
        return;
      }
      response.set('Cache-Control', 'no-store').json({ publicKeyPem: result.rows[0].public_key_pem });
    } catch { response.status(503).json({ error: 'Could not load the encryption public key' }); }
  });

  router.get('/admin-key', requireManager, ensureSchema, async (_request, response) => {
    try {
      const result = await pool.query<{
        public_key_pem: string; encrypted_private_key: string; salt: string; iv: string; kdf_iterations: number;
        recovery_encrypted_private_key: string | null; recovery_salt: string | null;
        recovery_iv: string | null; recovery_kdf_iterations: number | null;
      }>('SELECT public_key_pem, encrypted_private_key, salt, iv, kdf_iterations, recovery_encrypted_private_key, recovery_salt, recovery_iv, recovery_kdf_iterations FROM admin_key_vault WHERE id = 1');
      const row = result.rows[0];
      response.set('Cache-Control', 'no-store').json({
        key: row ? {
          publicKeyPem: row.public_key_pem,
          encryptedPrivateKey: row.encrypted_private_key,
          salt: row.salt,
          iv: row.iv,
          kdfIterations: row.kdf_iterations,
          recoveryEncryptedPrivateKey: row.recovery_encrypted_private_key,
          recoverySalt: row.recovery_salt,
          recoveryIv: row.recovery_iv,
          recoveryKdfIterations: row.recovery_kdf_iterations,
        } : null,
      });
    } catch { response.status(503).json({ error: 'Could not load the admin key vault' }); }
  });

  router.put('/admin-key', requireManager, ensureSchema, async (request, response) => {
    const body = request.body as {
      publicKeyPem?: unknown; encryptedPrivateKey?: unknown; salt?: unknown; iv?: unknown;
      kdfIterations?: unknown; recoveryEncryptedPrivateKey?: unknown; recoverySalt?: unknown;
      recoveryIv?: unknown; recoveryKdfIterations?: unknown;
    } | undefined;
    const passphraseEnvelope = {
      encryptedPrivateKey: body?.encryptedPrivateKey,
      salt: body?.salt,
      iv: body?.iv,
      kdfIterations: body?.kdfIterations,
    };
    const recoveryEnvelope = {
      encryptedPrivateKey: body?.recoveryEncryptedPrivateKey,
      salt: body?.recoverySalt,
      iv: body?.recoveryIv,
      kdfIterations: body?.recoveryKdfIterations,
    };
    if (typeof body?.publicKeyPem !== 'string' ||
      !/^-----BEGIN PUBLIC KEY-----[\\s\\S]+-----END PUBLIC KEY-----\\s*$/.test(body.publicKeyPem) ||
      body.publicKeyPem.length > 2048 ||
      !isValidEnvelope(passphraseEnvelope) || !isValidEnvelope(recoveryEnvelope)) {
      response.status(400).json({ error: 'A valid passphrase-protected key and recovery envelope are required' });
      return;
    }
    try {
      const result = await pool.query(
        `INSERT INTO admin_key_vault (
          id, public_key_pem, encrypted_private_key, salt, iv, kdf_iterations,
          recovery_encrypted_private_key, recovery_salt, recovery_iv, recovery_kdf_iterations
        ) VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (id) DO NOTHING RETURNING id`,
        [body.publicKeyPem, body.encryptedPrivateKey, body.salt, body.iv, body.kdfIterations,
          body.recoveryEncryptedPrivateKey, body.recoverySalt, body.recoveryIv, body.recoveryKdfIterations],
      );
      if (!result.rowCount) {
        response.status(409).json({ error: 'The admin encryption key has already been set up' });
        return;
      }
      response.status(201).set('Cache-Control', 'no-store').json({ saved: true });
    } catch { response.status(503).json({ error: 'Could not save the admin key vault' }); }
  });

  router.put('/admin-key/recovery', requireManager, ensureSchema, async (request, response) => {
    const body = request.body as KeyEnvelopeBody | undefined;
    if (!isValidEnvelope(body)) {
      response.status(400).json({ error: 'A valid recovery key envelope is required' });
      return;
    }
    try {
      const result = await pool.query(
        `UPDATE admin_key_vault SET recovery_encrypted_private_key=$1, recovery_salt=$2,
          recovery_iv=$3, recovery_kdf_iterations=$4 WHERE id=1 RETURNING id`,
        [body.encryptedPrivateKey, body.salt, body.iv, body.kdfIterations],
      );
      if (!result.rowCount) { response.status(404).json({ error: 'The admin encryption key has not been set up' }); return; }
      response.set('Cache-Control', 'no-store').json({ saved: true });
    } catch { response.status(503).json({ error: 'Could not save the recovery key' }); }
  });

  router.put('/admin-key/passphrase', requireManager, ensureSchema, async (request, response) => {
    const body = request.body as KeyEnvelopeBody | undefined;
    if (!isValidEnvelope(body)) {
      response.status(400).json({ error: 'A valid passphrase-protected key envelope is required' });
      return;
    }
    try {
      const result = await pool.query(
        `UPDATE admin_key_vault SET encrypted_private_key=$1, salt=$2, iv=$3, kdf_iterations=$4
          WHERE id=1 RETURNING id`,
        [body.encryptedPrivateKey, body.salt, body.iv, body.kdfIterations],
      );
      if (!result.rowCount) { response.status(404).json({ error: 'The admin encryption key has not been set up' }); return; }
      response.set('Cache-Control', 'no-store').json({ saved: true });
    } catch { response.status(503).json({ error: 'Could not update the admin passphrase' }); }
  });

  router.post('/', requireRecorder, ensureSchema, async (request, response) => {
    const ciphertext = (request.body as { ciphertext?: unknown } | undefined)?.ciphertext;
    if (typeof ciphertext !== 'string' || ciphertext.length < 100 || ciphertext.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(ciphertext)) {
      response.status(400).json({ error: 'An encrypted reading is required' }); return;
    }
    try {
      const id = randomUUID();
      await pool.query('INSERT INTO readings (id,ciphertext) VALUES ($1,$2)', [id,ciphertext]);
      response.status(201).json({ id,saved:true });
    } catch { response.status(503).json({ error: 'Could not save the encrypted reading' }); }
  });

  router.get('/', requireManager, ensureSchema, async (_request, response) => {
    try {
      const result = await pool.query<{ id: string; ciphertext: string }>(
        'SELECT id,ciphertext FROM readings ORDER BY uploaded_at DESC,id DESC',
      );
      response.json({ readings: result.rows });
    } catch { response.status(503).json({ error: 'Could not load encrypted readings' }); }
  });
  return router;
}
