import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { Pool } from 'pg';
import type { RequestHandler } from 'express';

export function createReadingsRouter(pool: Pool, requireAdmin: RequestHandler): Router {
  const router = Router();
  let schemaReady: Promise<unknown> | undefined;

  const ensureSchema: RequestHandler = async (_request, response, next) => {
    schemaReady ??= pool.query(`
      CREATE TABLE IF NOT EXISTS readings (
        id UUID PRIMARY KEY,
        ciphertext TEXT NOT NULL,
        uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    try {
      await schemaReady;
      next();
    } catch {
      schemaReady = undefined;
      response.status(503).json({ error: 'Reading storage is unavailable' });
    }
  };

  router.post('/', ensureSchema, async (request, response) => {
    const ciphertext = (request.body as { ciphertext?: unknown } | undefined)?.ciphertext;
    if (typeof ciphertext !== 'string' || ciphertext.length < 100 || ciphertext.length > 4096 ||
      !/^[A-Za-z0-9_-]+$/.test(ciphertext)) {
      response.status(400).json({ error: 'An encrypted reading is required' });
      return;
    }

    const id = randomUUID();
    try {
      await pool.query('INSERT INTO readings (id, ciphertext) VALUES ($1, $2)', [id, ciphertext]);
      response.status(201).json({ id, saved: true });
    } catch {
      response.status(503).json({ error: 'Could not save the encrypted reading' });
    }
  });

  router.get('/', requireAdmin, ensureSchema, async (_request, response) => {
    try {
      const result = await pool.query<{ id: string; ciphertext: string }>(
        'SELECT id, ciphertext FROM readings ORDER BY uploaded_at DESC, id DESC',
      );
      response.json({ readings: result.rows });
    } catch {
      response.status(503).json({ error: 'Could not load encrypted readings' });
    }
  });

  return router;
}
