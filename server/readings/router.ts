import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { Pool } from 'pg';
import type { RequestHandler } from 'express';

const KEY_VAULT_KDF_ITERATIONS = 600_000;

export function createReadingsRouter(
  pool: Pool,
  requireManager: RequestHandler,
  requireRecorder: RequestHandler,
  requireUser: RequestHandler,
): Router {
  const router = Router();
  let schemaReady: Promise<unknown> | undefined;
  const ensureSchema: RequestHandler = async (_request, response, next) => {
    schemaReady ??= Promise.all([
      pool.query(`CREATE TABLE IF NOT EXISTS readings (
        id UUID PRIMARY KEY, ciphertext TEXT NOT NULL, uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`),
      pool.query(`CREATE TABLE IF NOT EXISTS admin_key_vault (
        id SMALLINT PRIMARY KEY CHECK (id = 1),
        public_key_pem TEXT NOT NULL,
        encrypted_private_key TEXT NOT NULL,
        salt TEXT NOT NULL,
        iv TEXT NOT NULL,
        kdf_iterations INTEGER NOT NULL CHECK (kdf_iterations = ${KEY_VAULT_KDF_ITERATIONS}),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`),
    ]);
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
      }>('SELECT public_key_pem, encrypted_private_key, salt, iv, kdf_iterations FROM admin_key_vault WHERE id = 1');
      response.set('Cache-Control', 'no-store').json({
        key: result.rows[0] ? {
          publicKeyPem: result.rows[0].public_key_pem,
          encryptedPrivateKey: result.rows[0].encrypted_private_key,
          salt: result.rows[0].salt,
          iv: result.rows[0].iv,
          kdfIterations: result.rows[0].kdf_iterations,
        } : null,
      });
    } catch { response.status(503).json({ error: 'Could not load the admin key vault' }); }
  });

  router.put('/admin-key', requireManager, ensureSchema, async (request, response) => {
    const body = request.body as {
      publicKeyPem?: unknown; encryptedPrivateKey?: unknown; salt?: unknown; iv?: unknown; kdfIterations?: unknown;
    } | undefined;
    if (typeof body?.publicKeyPem !== 'string' ||
      !/^-----BEGIN PUBLIC KEY-----[\s\S]+-----END PUBLIC KEY-----\s*$/.test(body.publicKeyPem) ||
      body.publicKeyPem.length > 2048 ||
      typeof body.encryptedPrivateKey !== 'string' || !/^[A-Za-z0-9_-]{100,4096}$/.test(body.encryptedPrivateKey) ||
      typeof body.salt !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(body.salt) ||
      typeof body.iv !== 'string' || !/^[A-Za-z0-9_-]{16}$/.test(body.iv) ||
      body.kdfIterations !== KEY_VAULT_KDF_ITERATIONS) {
      response.status(400).json({ error: 'A valid passphrase-protected admin key is required' });
      return;
    }
    try {
      const result = await pool.query(
        `INSERT INTO admin_key_vault (id, public_key_pem, encrypted_private_key, salt, iv, kdf_iterations)
         VALUES (1, $1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING RETURNING id`,
        [body.publicKeyPem, body.encryptedPrivateKey, body.salt, body.iv, body.kdfIterations],
      );
      if (!result.rowCount) {
        response.status(409).json({ error: 'The admin encryption key has already been set up' });
        return;
      }
      response.status(201).set('Cache-Control', 'no-store').json({ saved: true });
    } catch { response.status(503).json({ error: 'Could not save the admin key vault' }); }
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
