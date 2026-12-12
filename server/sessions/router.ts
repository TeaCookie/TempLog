import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { Pool } from 'pg';
import type { RequestHandler } from 'express';

const CIPHERTEXT_LENGTH = 87_403; // base64url for 64 KiB padded plaintext plus the 16-byte GCM tag
const WRAPPED_KEY_LENGTH = 342; // base64url for a 2048-bit RSA-OAEP wrapped AES-256 key
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SESSION_COLUMNS = 'id,device_id,hour_slot,recording_status,sync_status,snapshot_version,finalized_at,wrapped_key,iv,ciphertext,envelope_version,key_wraps,uploaded_at,updated_at';

/**
 * Envelope storage (issue #69): v1 rows keep the single legacy wrap in
 * `wrapped_key`; v2 rows store wraps opaquely in the `key_wraps` JSONB column as
 * `[{managerIdentityId, keyId, wrappedKey}]` with `envelope_version = 2`. The
 * server never inspects wrapped keys beyond structural validation.
 */
type SessionKeyWrap = { managerIdentityId: string; keyId: string; wrappedKey: string };
type SessionEnvelope = {
  version?: unknown; wrappedKey?: unknown; iv?: unknown; ciphertext?: unknown; wraps?: unknown;
};
type ValidEnvelope =
  | { version: 1; wrappedKey: string; iv: string; ciphertext: string }
  | { version: 2; iv: string; ciphertext: string; wraps: SessionKeyWrap[] };
type RecordingStatus = 'draft' | 'finalized';
type SyncStatus = 'pending' | 'complete';
type SessionRow = {
  id: string; account_uid: string; device_id: string; hour_slot: Date | string;
  recording_status: RecordingStatus; sync_status: SyncStatus; snapshot_version: number;
  finalized_at: Date | string | null; wrapped_key: string | null; iv: string | null; ciphertext: string | null;
  envelope_version?: number | null; key_wraps?: SessionKeyWrap[] | string | null;
  uploaded_at: Date | string; updated_at: Date | string;
};

function validIvAndCiphertext(value: SessionEnvelope): boolean {
  return typeof value.iv === 'string' && value.iv.length === 16 && /^[A-Za-z0-9_-]+$/.test(value.iv) &&
    typeof value.ciphertext === 'string' && value.ciphertext.length === CIPHERTEXT_LENGTH && /^[A-Za-z0-9_-]+$/.test(value.ciphertext);
}

function validEnvelope(value: SessionEnvelope | undefined): value is ValidEnvelope {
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

function normalizedWraps(envelope: ValidEnvelope): SessionKeyWrap[] | null {
  if (envelope.version !== 2) return null;
  return envelope.wraps.map(wrap => ({
    managerIdentityId: wrap.managerIdentityId,
    keyId: wrap.keyId.toUpperCase(),
    wrappedKey: wrap.wrappedKey,
  }));
}

function parseStoredWraps(row: SessionRow): SessionKeyWrap[] {
  if (!row.key_wraps) return [];
  const parsed = typeof row.key_wraps === 'string' ? JSON.parse(row.key_wraps) as SessionKeyWrap[] : row.key_wraps;
  return Array.isArray(parsed) ? parsed : [];
}

function storedEnvelope(row: SessionRow, managerIdentityId?: string) {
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

function validDeviceId(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function validSnapshotVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function hourSlotStart(date: Date): Date {
  const slot = new Date(date);
  slot.setUTCMinutes(0, 0, 0);
  return slot;
}

function sessionJson(row: SessionRow) {
  const hourSlot = new Date(row.hour_slot);
  const deadline = new Date(hourSlot.getTime() + 2 * 60 * 60 * 1000);
  return {
    id: row.id,
    deviceId: row.device_id,
    hourSlot: hourSlot.toISOString(),
    deadline: deadline.toISOString(),
    recordingStatus: row.recording_status,
    syncStatus: row.sync_status,
    snapshotVersion: row.snapshot_version,
    finalizedAt: row.finalized_at ? new Date(row.finalized_at).toISOString() : null,
    uploadedAt: new Date(row.uploaded_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export function createSessionsRouter(pool: Pool, requireManager: RequestHandler, requireRecorder: RequestHandler, now: () => Date = () => new Date()): Router {
  const router = Router();
  let schemaReady: Promise<unknown> | undefined;
  const ensureSchema: RequestHandler = async (_request, response, next) => {
    schemaReady ??= (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS sessions (
          id UUID PRIMARY KEY,
          account_uid TEXT NOT NULL,
          device_id UUID NOT NULL,
          hour_slot TIMESTAMPTZ NOT NULL,
          status TEXT,
          recording_status TEXT NOT NULL DEFAULT 'draft' CHECK (recording_status IN ('draft', 'finalized')),
          sync_status TEXT NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending', 'complete')),
          snapshot_version INTEGER NOT NULL DEFAULT 0,
          finalized_at TIMESTAMPTZ,
          finalization_reason TEXT CHECK (finalization_reason IN ('finish', 'deadline')),
          wrapped_key TEXT,
          iv TEXT,
          ciphertext TEXT,
          uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query("ALTER TABLE sessions ADD COLUMN IF NOT EXISTS recording_status TEXT NOT NULL DEFAULT 'draft' CHECK (recording_status IN ('draft', 'finalized'))");
      await pool.query("ALTER TABLE sessions ADD COLUMN IF NOT EXISTS sync_status TEXT NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending', 'complete'))");
      await pool.query('ALTER TABLE sessions ADD COLUMN IF NOT EXISTS snapshot_version INTEGER NOT NULL DEFAULT 0');
      await pool.query('ALTER TABLE sessions ADD COLUMN IF NOT EXISTS finalized_at TIMESTAMPTZ');
      await pool.query("ALTER TABLE sessions ADD COLUMN IF NOT EXISTS finalization_reason TEXT CHECK (finalization_reason IN ('finish', 'deadline'))");
      await pool.query(`
        DO $$
        BEGIN
          IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'sessions' AND column_name = 'status') THEN
            UPDATE sessions SET recording_status = 'finalized', sync_status = 'complete',
              finalized_at = COALESCE(finalized_at, updated_at), finalization_reason = COALESCE(finalization_reason, 'finish')
            WHERE status = 'final' AND finalized_at IS NULL;
            ALTER TABLE sessions DROP COLUMN status;
          END IF;
        END $$
      `);
      await pool.query('ALTER TABLE sessions ADD COLUMN IF NOT EXISTS envelope_version INTEGER NOT NULL DEFAULT 1');
      await pool.query('ALTER TABLE sessions ADD COLUMN IF NOT EXISTS key_wraps JSONB');
      await pool.query('ALTER TABLE sessions ALTER COLUMN wrapped_key DROP NOT NULL');
      await pool.query('ALTER TABLE sessions ALTER COLUMN iv DROP NOT NULL');
      await pool.query('ALTER TABLE sessions ALTER COLUMN ciphertext DROP NOT NULL');
      // Keep one row per recorder and hour slot before adding the unique index: finalized rows win, then latest update.
      await pool.query(`
        DELETE FROM sessions s WHERE EXISTS (
          SELECT 1 FROM sessions t
          WHERE t.account_uid = s.account_uid AND t.hour_slot = s.hour_slot AND t.id <> s.id
            AND ((t.recording_status = 'finalized' AND s.recording_status <> 'finalized')
              OR (t.recording_status = s.recording_status AND (t.updated_at > s.updated_at OR (t.updated_at = s.updated_at AND t.id < s.id))))
        )
      `);
      await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS sessions_recorder_hour_slot_uidx ON sessions (account_uid, hour_slot)');
      await pool.query('CREATE INDEX IF NOT EXISTS sessions_hour_slot_idx ON sessions (hour_slot DESC)');
      await pool.query('CREATE INDEX IF NOT EXISTS sessions_uploaded_at_idx ON sessions (uploaded_at)');
    })();
    try {
      await schemaReady;
      next();
    } catch { schemaReady = undefined; response.status(503).json({ error: 'Session storage is unavailable' }); }
  };

  router.use(ensureSchema);
  const enforceRetention: RequestHandler = async (_request, response, next) => {
    try {
      await pool.query("DELETE FROM sessions WHERE hour_slot < NOW() - INTERVAL '90 days'");
      next();
    } catch {
      response.status(503).json({ error: 'Session retention cleanup is unavailable' });
    }
  };

  router.post('/', requireRecorder, enforceRetention, async (request, response) => {
    const body = request.body as { deviceId?: unknown; previousHour?: unknown } | undefined;
    if (!validDeviceId(body?.deviceId) || (body?.previousHour !== undefined && typeof body.previousHour !== 'boolean')) {
      response.status(400).json({ error: 'A valid device ID is required' });
      return;
    }
    const slot = hourSlotStart(now());
    if (body.previousHour) slot.setUTCHours(slot.getUTCHours() - 1);
    const hourSlot = slot.toISOString();
    const accountUid = request.authUser!.uid;
    try {
      const inserted = await pool.query<SessionRow>(`
        INSERT INTO sessions (id, account_uid, device_id, hour_slot)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (account_uid, hour_slot) DO NOTHING
        RETURNING ${SESSION_COLUMNS}
      `, [randomUUID(), accountUid, body.deviceId, hourSlot]);
      if (inserted.rowCount) {
        response.status(201).set('Cache-Control', 'no-store').json({ session: sessionJson(inserted.rows[0]), resumed: false });
        return;
      }
      const existing = await pool.query<SessionRow>(
        `SELECT ${SESSION_COLUMNS},account_uid FROM sessions WHERE account_uid = $1 AND hour_slot = $2`,
        [accountUid, hourSlot],
      );
      const row = existing.rows[0];
      if (!row) { response.status(409).json({ error: 'This hour slot changed. Start the session again.' }); return; }
      const session = sessionJson(row);
      if (row.recording_status === 'finalized') {
        response.status(409).json({ error: 'This hour slot has already been finalized.', code: 'slot-finalized', session });
        return;
      }
      if (row.device_id !== body.deviceId) {
        response.status(409).json({ error: 'This hour slot is already in progress on another device.', code: 'slot-in-progress', session });
        return;
      }
      response.status(200).set('Cache-Control', 'no-store').json({ session, resumed: true });
    } catch { response.status(503).json({ error: 'Could not start the session' }); }
  });

  router.get('/:id/state', requireRecorder, enforceRetention, async (request, response) => {
    const id = request.params.id;
    if (typeof id !== 'string' || !UUID_PATTERN.test(id)) {
      response.status(404).json({ error: 'Session not found' });
      return;
    }
    try {
      const result = await pool.query<SessionRow>(`SELECT ${SESSION_COLUMNS},account_uid FROM sessions WHERE id = $1`, [id]);
      const row = result.rows[0];
      if (!row || row.account_uid !== request.authUser!.uid) {
        response.status(404).json({ error: 'Session not found' });
        return;
      }
      if (row.device_id !== request.query.deviceId) {
        response.status(403).json({ error: 'This session belongs to another device' });
        return;
      }
      response.set('Cache-Control', 'no-store').json({ session: sessionJson(row) });
    } catch { response.status(503).json({ error: 'Could not load the session state' }); }
  });

  async function loadSessionForWrite(id: string, accountUid: string, deviceId: string): Promise<{ row: SessionRow } | { error: string; status: 404 | 403 }> {
    const result = await pool.query<SessionRow>(`SELECT ${SESSION_COLUMNS},account_uid FROM sessions WHERE id = $1`, [id]);
    const row = result.rows[0];
    if (!row || row.account_uid !== accountUid) return { error: 'Session not found', status: 404 as const };
    if (row.device_id !== deviceId) return { error: 'This session belongs to another device', status: 403 as const };
    return { row };
  }

  function versionConflict(row: SessionRow, snapshotVersion: number, ciphertext: string) {
    if (row.sync_status === 'complete' && !(snapshotVersion === row.snapshot_version && ciphertext === row.ciphertext)) {
      return { error: 'This finalized session is complete and cannot be changed', code: 'session-complete', currentVersion: row.snapshot_version };
    }
    if (snapshotVersion < row.snapshot_version) {
      return { error: 'This snapshot is older than the stored session', code: 'stale-snapshot', currentVersion: row.snapshot_version };
    }
    if (snapshotVersion === row.snapshot_version && ciphertext !== row.ciphertext) {
      return { error: 'A different snapshot already uses this version', code: 'snapshot-version-conflict', currentVersion: row.snapshot_version };
    }
    return undefined;
  }

  router.put('/:id/draft', requireRecorder, enforceRetention, async (request, response) => {
    const id = request.params.id;
    const body = request.body as { deviceId?: unknown; snapshotVersion?: unknown; envelope?: SessionEnvelope } | undefined;
    const snapshotVersion = body?.snapshotVersion;
    const deviceId = body?.deviceId;
    if (typeof id !== 'string' || !UUID_PATTERN.test(id) ||
      !validDeviceId(deviceId) || !validSnapshotVersion(snapshotVersion) || !validEnvelope(body?.envelope)) {
      response.status(400).json({ error: 'A valid device, snapshot version, and fixed-size encrypted session are required' });
      return;
    }
    try {
      const loaded = await loadSessionForWrite(id, request.authUser!.uid, deviceId);
      if ('error' in loaded) { response.status(loaded.status).json({ error: loaded.error }); return; }
      const conflict = versionConflict(loaded.row, snapshotVersion, body.envelope.ciphertext);
      if (conflict) { response.status(409).json(conflict); return; }
      if (snapshotVersion === loaded.row.snapshot_version) {
        response.set('Cache-Control', 'no-store').json({
          snapshotVersion, recordingStatus: loaded.row.recording_status, syncStatus: loaded.row.sync_status,
          draftAck: true, finalizationAck: loaded.row.recording_status === 'finalized', syncCompleteAck: loaded.row.sync_status === 'complete',
        });
        return;
      }
      const storedWraps = normalizedWraps(body.envelope);
      const result = await pool.query<SessionRow>(`
        UPDATE sessions SET wrapped_key = $3, iv = $4, ciphertext = $5, snapshot_version = $6,
          sync_status = 'pending', envelope_version = $8, key_wraps = $9, updated_at = NOW()
        WHERE id = $1 AND account_uid = $2 AND device_id = $7 AND snapshot_version < $6 AND sync_status <> 'complete'
        RETURNING ${SESSION_COLUMNS}
      `, [id, request.authUser!.uid, body.envelope.version === 1 ? body.envelope.wrappedKey : null, body.envelope.iv, body.envelope.ciphertext, snapshotVersion, deviceId, body.envelope.version, storedWraps ? JSON.stringify(storedWraps) : null]);
      if (!result.rowCount) {
        response.status(409).json({ error: 'This snapshot conflicts with the stored session', code: 'snapshot-version-conflict' });
        return;
      }
      response.set('Cache-Control', 'no-store').json({
        snapshotVersion, recordingStatus: result.rows[0].recording_status, syncStatus: 'pending',
        draftAck: true, finalizationAck: result.rows[0].recording_status === 'finalized', syncCompleteAck: false,
      });
    } catch { response.status(503).json({ error: 'Could not save the encrypted session draft' }); }
  });

  router.post('/:id/finalize', requireRecorder, enforceRetention, async (request, response) => {
    const id = request.params.id;
    const body = request.body as { deviceId?: unknown; snapshotVersion?: unknown; envelope?: SessionEnvelope } | undefined;
    const snapshotVersion = body?.snapshotVersion;
    const deviceId = body?.deviceId;
    if (typeof id !== 'string' || !UUID_PATTERN.test(id) ||
      !validDeviceId(deviceId) || !validSnapshotVersion(snapshotVersion) || !validEnvelope(body?.envelope)) {
      response.status(400).json({ error: 'A valid device, snapshot version, and fixed-size encrypted session are required' });
      return;
    }
    try {
      const loaded = await loadSessionForWrite(id, request.authUser!.uid, deviceId);
      if ('error' in loaded) { response.status(loaded.status).json({ error: loaded.error }); return; }
      const conflict = versionConflict(loaded.row, snapshotVersion, body.envelope.ciphertext);
      if (conflict) { response.status(409).json(conflict); return; }
      const storedWraps = normalizedWraps(body.envelope);
      const result = await pool.query<SessionRow>(`
        UPDATE sessions SET wrapped_key = $3, iv = $4, ciphertext = $5, snapshot_version = $6,
          recording_status = 'finalized', finalization_reason = COALESCE(finalization_reason, 'finish'),
          finalized_at = COALESCE(finalized_at, NOW()), sync_status = 'complete', envelope_version = $8, key_wraps = $9, updated_at = NOW()
        WHERE id = $1 AND account_uid = $2 AND device_id = $7 AND sync_status <> 'complete'
          AND (snapshot_version < $6 OR (snapshot_version = $6 AND ciphertext = $5))
        RETURNING ${SESSION_COLUMNS}
      `, [id, request.authUser!.uid, body.envelope.version === 1 ? body.envelope.wrappedKey : null, body.envelope.iv, body.envelope.ciphertext, snapshotVersion, deviceId, body.envelope.version, storedWraps ? JSON.stringify(storedWraps) : null]);
      if (!result.rowCount) {
        if (loaded.row.sync_status === 'complete') {
          response.set('Cache-Control', 'no-store').json({
            snapshotVersion: loaded.row.snapshot_version, recordingStatus: 'finalized', syncStatus: 'complete',
            draftAck: true, finalizationAck: true, syncCompleteAck: true,
          });
          return;
        }
        response.status(409).json({ error: 'This snapshot conflicts with the stored session', code: 'snapshot-version-conflict' });
        return;
      }
      response.set('Cache-Control', 'no-store').json({
        snapshotVersion, recordingStatus: 'finalized' as const, syncStatus: 'complete' as const,
        draftAck: true, finalizationAck: true, syncCompleteAck: true,
      });
    } catch { response.status(503).json({ error: 'Could not finalize the encrypted session' }); }
  });

  router.get('/', requireManager, enforceRetention, async (request, response) => {
    // With ?managerIdentityId=<id> the server returns only that manager's wrap
    // for v2 rows (the unlocking manager's wrap); without it, all opaque wraps
    // are returned. Version 1 rows always return their single legacy wrap.
    const wrapFilter = typeof request.query.managerIdentityId === 'string' && request.query.managerIdentityId
      ? request.query.managerIdentityId : undefined;
    try {
      const result = await pool.query<SessionRow>(`
        SELECT id,account_uid,device_id,hour_slot,recording_status,sync_status,snapshot_version,finalized_at,wrapped_key,iv,ciphertext,envelope_version,key_wraps,uploaded_at,updated_at
        FROM sessions WHERE ciphertext IS NOT NULL ORDER BY hour_slot DESC, uploaded_at DESC, id DESC
      `);
      response.set('Cache-Control', 'no-store').json({
        sessions: result.rows.map(row => ({
          ...sessionJson(row),
          accountId: row.account_uid,
          envelope: storedEnvelope(row, wrapFilter),
        })),
      });
    } catch { response.status(503).json({ error: 'Could not load encrypted sessions' }); }
  });

  return router;
}
