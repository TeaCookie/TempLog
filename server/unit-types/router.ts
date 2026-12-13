import { Router } from 'express';
import type { Pool } from 'pg';
import type { RequestHandler } from 'express';

/**
 * Encrypted unit-types configuration storage (issue #29).
 *
 * The admin defines private unit types with per-field temperature limits
 * and assigns each door (by permanent doorId, #28 layouts) a type. That
 * configuration is encrypted in the admin browser with the padded session
 * envelope and stored here as ONE opaque blob in a singleton row:
 *
 * - GET /api/unit-types-config -> { envelope, revision, updatedAt } (manager only)
 * - PUT /api/unit-types-config { envelope, expectedRevision } -> { revision, updatedAt }
 *
 * The server never receives type names, limits, door assignments, or
 * reading values: PUT accepts only the fixed-size v2 envelope plus the
 * expected revision, validates the envelope structurally (same fixed
 * sizes as session envelopes), and rejects anything else — including
 * plaintext configuration shapes — with 400. Recorders have no route
 * here at all (403), matching "only the admin can fetch" for sessions.
 * Revision is an optimistic-concurrency counter so two admin devices
 * editing from the same base cannot silently overwrite each other (409).
 */

const CIPHERTEXT_LENGTH = 87_403; // base64url for 64 KiB padded plaintext plus the 16-byte GCM tag
const WRAPPED_KEY_LENGTH = 342; // base64url for a 2048-bit RSA-OAEP wrapped AES-256 key

type SessionKeyWrap = { managerIdentityId: string; keyId: string; wrappedKey: string };
type StoredRow = {
  envelope: unknown;
  revision: number;
  updated_at: Date | string;
};

function isBase64Url(value: unknown, length: number): value is string {
  return typeof value === 'string' && value.length === length && /^[A-Za-z0-9_-]+$/.test(value);
}

/**
 * Structural validation only: the server cannot (and must not) inspect
 * the encrypted payload. Anything that is not a well-formed v2 envelope
 * is rejected, so plaintext types/limits can never be stored by mistake.
 */
function validConfigEnvelope(value: unknown): value is { version: 2; iv: string; ciphertext: string; wraps: SessionKeyWrap[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const envelope = value as Record<string, unknown>;
  const keys = Object.keys(envelope).sort();
  if (keys.length !== 4 || keys[0] !== 'ciphertext' || keys[1] !== 'iv' || keys[2] !== 'version' || keys[3] !== 'wraps') return false;
  if (envelope.version !== 2) return false;
  if (!isBase64Url(envelope.iv, 16) || !isBase64Url(envelope.ciphertext, CIPHERTEXT_LENGTH)) return false;
  if (!Array.isArray(envelope.wraps) || !envelope.wraps.length || envelope.wraps.length > 100) return false;
  const identities = new Set<string>();
  const keyIds = new Set<string>();
  for (const wrap of envelope.wraps as Array<Partial<SessionKeyWrap>>) {
    if (!wrap || typeof wrap !== 'object') return false;
    if (typeof wrap.managerIdentityId !== 'string' || !wrap.managerIdentityId || wrap.managerIdentityId.length > 128) return false;
    if (typeof wrap.keyId !== 'string' || !/^[A-Fa-f0-9]{64}$/.test(wrap.keyId)) return false;
    if (!isBase64Url(wrap.wrappedKey, WRAPPED_KEY_LENGTH)) return false;
    if (identities.has(wrap.managerIdentityId) || keyIds.has(wrap.keyId.toUpperCase())) return false;
    identities.add(wrap.managerIdentityId);
    keyIds.add(wrap.keyId.toUpperCase());
  }
  return true;
}

function validRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export function createUnitTypesRouter(pool: Pool, requireManager: RequestHandler): Router {
  const router = Router();
  let schemaReady: Promise<unknown> | undefined;
  const ensureSchema: RequestHandler = async (_request, response, next) => {
    schemaReady ??= (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS unit_types_config (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          envelope JSONB NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1,
          updated_by TEXT,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
    })();
    try {
      await schemaReady;
      next();
    } catch {
      schemaReady = undefined;
      response.status(503).json({ error: 'Unit types storage is unavailable' });
    }
  };

  router.get('/', requireManager, ensureSchema, async (_request, response) => {
    try {
      const result = await pool.query<StoredRow>(
        'SELECT envelope, revision, updated_at FROM unit_types_config WHERE id = 1',
      );
      const row = result.rows[0];
      if (!row) {
        response.set('Cache-Control', 'no-store').json({ envelope: null, revision: 0, updatedAt: null });
        return;
      }
      const envelope = typeof row.envelope === 'string' ? JSON.parse(row.envelope) as unknown : row.envelope;
      response.set('Cache-Control', 'no-store').json({
        envelope,
        revision: row.revision,
        updatedAt: new Date(row.updated_at).toISOString(),
      });
    } catch { response.status(503).json({ error: 'Could not load the encrypted unit types configuration' }); }
  });

  router.put('/', requireManager, ensureSchema, async (request, response) => {
    const body = request.body as Record<string, unknown> | undefined;
    // Accept exactly {envelope, expectedRevision}. Any other field (for
    // example a plaintext types/limits/doorTypes shape) is rejected so
    // private configuration can never reach the server unencrypted.
    const keys = body && typeof body === 'object' ? Object.keys(body).sort() : [];
    if (keys.length !== 2 || keys[0] !== 'envelope' || keys[1] !== 'expectedRevision' ||
      !validConfigEnvelope(body?.envelope) || !validRevision(body?.expectedRevision)) {
      response.status(400).json({ error: 'Expected one encrypted unit types configuration envelope and its expected revision' });
      return;
    }
    const envelope = body.envelope;
    const expectedRevision = body.expectedRevision;
    try {
      const existing = await pool.query<{ revision: number }>(
        'SELECT revision FROM unit_types_config WHERE id = 1',
      );
      const currentRevision = existing.rows[0]?.revision ?? 0;
      if (expectedRevision !== currentRevision) {
        response.status(409).json({ error: 'The unit types configuration changed since it was loaded', currentRevision });
        return;
      }
      const saved = await pool.query<StoredRow>(`
        INSERT INTO unit_types_config (id, envelope, revision, updated_by, updated_at)
        VALUES (1, $1, $2, $3, NOW())
        ON CONFLICT (id) DO UPDATE SET envelope = EXCLUDED.envelope, revision = EXCLUDED.revision,
          updated_by = EXCLUDED.updated_by, updated_at = NOW()
        RETURNING envelope, revision, updated_at
      `, [JSON.stringify(envelope), currentRevision + 1, request.authUser?.uid ?? null]);
      const row = saved.rows[0];
      response.set('Cache-Control', 'no-store').json({
        revision: row.revision,
        updatedAt: new Date(row.updated_at).toISOString(),
      });
    } catch { response.status(503).json({ error: 'Could not save the encrypted unit types configuration' }); }
  });

  return router;
}
