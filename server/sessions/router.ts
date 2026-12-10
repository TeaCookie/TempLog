import { Router } from 'express';
import type { Pool } from 'pg';
import type { RequestHandler } from 'express';

const CIPHERTEXT_LENGTH = 87_403; // base64url for 64 KiB padded plaintext plus the 16-byte GCM tag
const WRAPPED_KEY_LENGTH = 342; // base64url for a 2048-bit RSA-OAEP wrapped AES-256 key

type SessionEnvelope = { version?: unknown; wrappedKey?: unknown; iv?: unknown; ciphertext?: unknown };

function validEnvelope(value: SessionEnvelope | undefined): value is {
  version: 1; wrappedKey: string; iv: string; ciphertext: string;
} {
  return value?.version === 1 &&
    typeof value.wrappedKey === 'string' && value.wrappedKey.length === WRAPPED_KEY_LENGTH && /^[A-Za-z0-9_-]+$/.test(value.wrappedKey) &&
    typeof value.iv === 'string' && value.iv.length === 16 && /^[A-Za-z0-9_-]+$/.test(value.iv) &&
    typeof value.ciphertext === 'string' && value.ciphertext.length === CIPHERTEXT_LENGTH && /^[A-Za-z0-9_-]+$/.test(value.ciphertext);
}

function validHourSlot(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString() === value &&
    date.getUTCMinutes() === 0 && date.getUTCSeconds() === 0 && date.getUTCMilliseconds() === 0;
}

function validDeviceId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export function createSessionsRouter(pool: Pool, requireManager: RequestHandler, requireRecorder: RequestHandler): Router {
  const router = Router();
  let schemaReady: Promise<unknown> | undefined;
  const ensureSchema: RequestHandler = async (_request, response, next) => {
    schemaReady ??= pool.query(`
      CREATE TABLE IF NOT EXISTS sessions (
        id UUID PRIMARY KEY,
        account_uid TEXT NOT NULL,
        device_id UUID NOT NULL,
        hour_slot TIMESTAMPTZ NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('draft', 'final')),
        wrapped_key TEXT NOT NULL,
        iv TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `).then(async () => {
      await pool.query('CREATE INDEX IF NOT EXISTS sessions_hour_slot_idx ON sessions (hour_slot DESC)');
      await pool.query('CREATE INDEX IF NOT EXISTS sessions_uploaded_at_idx ON sessions (uploaded_at)');
    });
    try {
      await schemaReady;
      next();
    } catch { schemaReady = undefined; response.status(503).json({ error: 'Session storage is unavailable' }); }
  };

  router.use(ensureSchema);
  const enforceRetention: RequestHandler = async (_request, response, next) => {
    try {
      await pool.query("DELETE FROM sessions WHERE uploaded_at < NOW() - INTERVAL '90 days'");
      next();
    } catch {
      response.status(503).json({ error: 'Session retention cleanup is unavailable' });
    }
  };


  router.get('/mine', requireRecorder, enforceRetention, async (request, response) => {
    const deviceId = request.query.deviceId;
    if (!validDeviceId(deviceId)) {
      response.status(400).json({ error: 'A valid device ID is required' });
      return;
    }
    try {
      const result = await pool.query<{ id: string; hour_slot: Date; status: 'draft' | 'final' }>(
        'SELECT id, hour_slot, status FROM sessions WHERE account_uid=$1 AND device_id=$2 ORDER BY hour_slot DESC',
        [request.authUser!.uid, deviceId],
      );
      response.set('Cache-Control', 'no-store').json({
        sessions: result.rows.map(row => ({ id: row.id, hourSlot: row.hour_slot, status: row.status })),
      });
    } catch { response.status(503).json({ error: 'Could not load this phone’s sessions' }); }
  });

  router.put('/:id/draft', requireRecorder, enforceRetention, async (request, response) => {
    const id = request.params.id;
    const body = request.body as { deviceId?: unknown; hourSlot?: unknown; envelope?: SessionEnvelope } | undefined;
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) ||
      !validDeviceId(body?.deviceId) || !validHourSlot(body?.hourSlot) || !validEnvelope(body?.envelope)) {
      response.status(400).json({ error: 'A valid session ID, device, hour slot, and fixed-size encrypted session are required' });
      return;
    }
    try {
      const result = await pool.query<{ id: string; status: string; uploaded_at: Date; updated_at: Date }>(`
        INSERT INTO sessions (id, account_uid, device_id, hour_slot, status, wrapped_key, iv, ciphertext)
        VALUES ($1,$2,$3,$4,'draft',$5,$6,$7)
        ON CONFLICT (id) DO UPDATE SET
          wrapped_key=EXCLUDED.wrapped_key, iv=EXCLUDED.iv, ciphertext=EXCLUDED.ciphertext,
          updated_at=NOW()
        WHERE sessions.account_uid=EXCLUDED.account_uid
          AND sessions.device_id=EXCLUDED.device_id
          AND sessions.status='draft'
        RETURNING id,status,uploaded_at,updated_at
      `, [id, request.authUser!.uid, body.deviceId, body.hourSlot, body.envelope.wrappedKey, body.envelope.iv, body.envelope.ciphertext]);
      if (!result.rowCount) { response.status(409).json({ error: 'This session cannot be changed' }); return; }
      response.status(200).json({ session: result.rows[0] });
    } catch { response.status(503).json({ error: 'Could not save the encrypted session draft' }); }
  });

  router.post('/:id/finalize', requireRecorder, enforceRetention, async (request, response) => {
    const id = request.params.id;
    const body = request.body as { deviceId?: unknown; envelope?: SessionEnvelope } | undefined;
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) ||
      !validDeviceId(body?.deviceId) || !validEnvelope(body?.envelope)) {
      response.status(400).json({ error: 'A fixed-size encrypted session is required' });
      return;
    }
    try {
      const result = await pool.query<{ id: string; status: string; uploaded_at: Date; updated_at: Date }>(`
        UPDATE sessions SET status='final', wrapped_key=$4, iv=$5, ciphertext=$6, updated_at=NOW()
        WHERE id=$1 AND account_uid=$2 AND device_id=$3 AND status='draft'
        RETURNING id,status,uploaded_at,updated_at
      `, [id, request.authUser!.uid, body.deviceId, body.envelope.wrappedKey, body.envelope.iv, body.envelope.ciphertext]);
      if (!result.rowCount) { response.status(409).json({ error: 'An active draft session was not found' }); return; }
      response.json({ session: result.rows[0] });
    } catch { response.status(503).json({ error: 'Could not finalize the encrypted session' }); }
  });

  router.get('/', requireManager, enforceRetention, async (_request, response) => {
    try {
      const result = await pool.query<{
        id: string; account_uid: string; device_id: string; hour_slot: Date; status: 'draft' | 'final';
        wrapped_key: string; iv: string; ciphertext: string; uploaded_at: Date; updated_at: Date;
      }>(`
        SELECT id,account_uid,device_id,hour_slot,status,wrapped_key,iv,ciphertext,uploaded_at,updated_at
        FROM sessions ORDER BY hour_slot DESC, uploaded_at DESC, id DESC
      `);
      response.set('Cache-Control', 'no-store').json({
        sessions: result.rows.map(row => ({
          id: row.id, accountId: row.account_uid, deviceId: row.device_id,
          hourSlot: row.hour_slot, status: row.status,
          envelope: { version: 1, wrappedKey: row.wrapped_key, iv: row.iv, ciphertext: row.ciphertext },
          uploadedAt: row.uploaded_at, updatedAt: row.updated_at,
        })),
      });
    } catch { response.status(503).json({ error: 'Could not load encrypted sessions' }); }
  });

  return router;
}
