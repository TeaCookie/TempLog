import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { Pool } from 'pg';
import type { RequestHandler } from 'express';

/**
 * Encrypted layout store (issue #28): manager-only, append-only versions
 * of opaque fixed-size envelopes. Layout plaintext (doors, housings,
 * row mappings, effective dates) is encrypted in the manager browser
 * with the session envelope (see src/readings/layout-store.ts), so the
 * server stores only ciphertext, IV and per-manager key wraps and
 * validates them structurally, exactly like session snapshots. Every
 * route requires the manager role; recorder tokens get 403 and layout
 * blobs are never sent to recorders.
 *
 * - GET  /            -> { layouts: [{id, layoutVersion, envelope, createdAt, updatedAt}] }
 *                        ?managerIdentityId=<id> returns only that
 *                        manager's wrap for v2 rows (session-list parity).
 * - POST / {envelope} -> 201 {ack:'layout-saved', id, layoutVersion, layout}
 *                        Invalid envelopes get 400 'invalid-layout-envelope'.
 * The server assigns the monotonic `layoutVersion` storage sequence;
 * effective dating lives inside the encrypted plaintext. Layouts are
 * configuration, not readings: they are not swept by the 90-day session
 * retention, because deleting a version would orphan the door history
 * of sessions that are still retained.
 */

const CIPHERTEXT_LENGTH = 87_403; // base64url for 64 KiB padded plaintext plus the 16-byte GCM tag
const WRAPPED_KEY_LENGTH = 342; // base64url for a 2048-bit RSA-OAEP wrapped AES-256 key
const LAYOUT_COLUMNS = 'id,layout_version,created_by_uid,wrapped_key,iv,ciphertext,envelope_version,key_wraps,created_at,updated_at';

type SessionKeyWrap = { managerIdentityId: string; keyId: string; wrappedKey: string };
type LayoutEnvelopeInput = {
  version?: unknown; wrappedKey?: unknown; iv?: unknown; ciphertext?: unknown; wraps?: unknown;
};
type ValidEnvelope =
  | { version: 1; wrappedKey: string; iv: string; ciphertext: string }
  | { version: 2; iv: string; ciphertext: string; wraps: SessionKeyWrap[] };
type LayoutRow = {
  id: string; layout_version: number | string; created_by_uid: string;
  wrapped_key: string | null; iv: string | null; ciphertext: string | null;
  envelope_version?: number | null; key_wraps?: SessionKeyWrap[] | string | null;
  created_at: Date | string; updated_at: Date | string;
};

function validIvAndCiphertext(value: LayoutEnvelopeInput): boolean {
  return typeof value.iv === 'string' && value.iv.length === 16 && /^[A-Za-z0-9_-]+$/.test(value.iv) &&
    typeof value.ciphertext === 'string' && value.ciphertext.length === CIPHERTEXT_LENGTH && /^[A-Za-z0-9_-]+$/.test(value.ciphertext);
}

function validEnvelope(value: LayoutEnvelopeInput | undefined): value is ValidEnvelope {
  if (!value || !validIvAndCiphertext(value)) return false;
  if (value.version === 1) {
    return typeof value.wrappedKey === 'string' && value.wrappedKey.length === WRAPPED_KEY_LENGTH && /^[A-Za-z0-9_-]+$/.test(value.wrappedKey);
  }
  if (value.version !== 2 || !Array.isArray(value.wraps) || !value.wraps.length || value.wraps.length > 100) return false;
  const identities = new Set<string>();
  const keyIds = new Set<string>();
  for (const wrap of value.wraps as Array<Partial<SessionKeyWrap>>) {
    if (!wrap || typeof wrap !== 'object') return false;
    if (typeof wrap.managerIdentityId !== 'string' || !wrap.managerIdentityId || wrap.managerIdentityId.length > 128) return false;
    if (typeof wrap.keyId !== 'string' || !/^[A-Fa-f0-9]{64}$/.test(wrap.keyId)) return false;
    if (typeof wrap.wrappedKey !== 'string' || wrap.wrappedKey.length !== WRAPPED_KEY_LENGTH || !/^[A-Za-z0-9_-]+$/.test(wrap.wrappedKey)) return false;
    if (identities.has(wrap.managerIdentityId) || keyIds.has(wrap.keyId.toUpperCase())) return false;
    identities.add(wrap.managerIdentityId);
    keyIds.add(wrap.keyId.toUpperCase());
  }
  return true;
}

function parseStoredWraps(row: LayoutRow): SessionKeyWrap[] {
  if (!row.key_wraps) return [];
  const parsed = typeof row.key_wraps === 'string' ? JSON.parse(row.key_wraps) as SessionKeyWrap[] : row.key_wraps;
  return Array.isArray(parsed) ? parsed : [];
}

function storedEnvelope(row: LayoutRow, managerIdentityId?: string) {
  const wraps = parseStoredWraps(row);
  if (row.envelope_version === 2 || wraps.length > 0) {
    return {
      version: 2 as const,
      iv: row.iv,
      ciphertext: row.ciphertext,
      wraps: managerIdentityId ? wraps.filter(wrap => wrap.managerIdentityId === managerIdentityId) : wraps,
    };
  }
  return { version: 1 as const, wrappedKey: row.wrapped_key, iv: row.iv, ciphertext: row.ciphertext };
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function layoutJson(row: LayoutRow, managerIdentityId?: string) {
  return {
    id: row.id,
    layoutVersion: Number(row.layout_version),
    envelope: storedEnvelope(row, managerIdentityId),
    createdAt: isoOrNull(row.created_at),
    updatedAt: isoOrNull(row.updated_at),
  };
}

export function createLayoutsRouter(pool: Pool, requireManager: RequestHandler): Router {
  const router = Router();
  let schemaReady: Promise<unknown> | undefined;
  const ensureSchema: RequestHandler = async (_request, response, next) => {
    schemaReady ??= (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS encrypted_layouts (
          id UUID PRIMARY KEY,
          layout_version BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
          created_by_uid TEXT NOT NULL,
          wrapped_key TEXT,
          iv TEXT,
          ciphertext TEXT,
          envelope_version INTEGER NOT NULL DEFAULT 1,
          key_wraps JSONB,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query('ALTER TABLE encrypted_layouts ADD COLUMN IF NOT EXISTS envelope_version INTEGER NOT NULL DEFAULT 1');
      await pool.query('ALTER TABLE encrypted_layouts ADD COLUMN IF NOT EXISTS key_wraps JSONB');
    })();
    try {
      await schemaReady;
      next();
    } catch {
      schemaReady = undefined;
      response.status(503).json({ error: 'Layout storage is unavailable' });
    }
  };
  router.use(requireManager, ensureSchema);

  router.get('/', async (request, response) => {
    const wrapFilter = typeof request.query.managerIdentityId === 'string' && request.query.managerIdentityId
      ? request.query.managerIdentityId : undefined;
    try {
      const result = await pool.query<LayoutRow>(`
        SELECT ${LAYOUT_COLUMNS} FROM encrypted_layouts ORDER BY layout_version ASC
      `);
      response.set('Cache-Control', 'no-store').json({
        layouts: result.rows.map(row => layoutJson(row, wrapFilter)),
      });
    } catch { response.status(503).json({ error: 'Could not load encrypted layouts' }); }
  });

  router.post('/', async (request, response) => {
    const body = request.body as { envelope?: LayoutEnvelopeInput } | undefined;
    if (!validEnvelope(body?.envelope)) {
      response.status(400).json({
        error: 'A valid fixed-size encrypted layout envelope is required',
        code: 'invalid-layout-envelope',
      });
      return;
    }
    const envelope = body.envelope;
    const wraps = envelope.version === 2
      ? envelope.wraps.map(wrap => ({
          managerIdentityId: wrap.managerIdentityId,
          keyId: wrap.keyId.toUpperCase(),
          wrappedKey: wrap.wrappedKey,
        }))
      : null;
    try {
      const result = await pool.query<LayoutRow>(`
        INSERT INTO encrypted_layouts (id,created_by_uid,wrapped_key,iv,ciphertext,envelope_version,key_wraps)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        RETURNING ${LAYOUT_COLUMNS}
      `, [
        randomUUID(),
        request.authUser!.uid,
        envelope.version === 1 ? envelope.wrappedKey : null,
        envelope.iv,
        envelope.ciphertext,
        envelope.version,
        wraps ? JSON.stringify(wraps) : null,
      ]);
      const row = result.rows[0];
      if (!row) throw new Error('Layout insert returned no row');
      const layout = layoutJson(row);
      response.status(201).set('Cache-Control', 'no-store').json({
        ack: 'layout-saved' as const,
        id: layout.id,
        layoutVersion: layout.layoutVersion,
        layout,
      });
    } catch { response.status(503).json({ error: 'Could not save the encrypted layout' }); }
  });

  return router;
}
