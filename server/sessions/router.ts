import { randomUUID, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import type { Pool } from 'pg';
import type { RequestHandler } from 'express';

const CIPHERTEXT_LENGTH = 87_403; // base64url for 64 KiB padded plaintext plus the 16-byte GCM tag
const WRAPPED_KEY_LENGTH = 342; // base64url for a 2048-bit RSA-OAEP wrapped AES-256 key
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SESSION_COLUMNS = 'id,device_id,hour_slot,recording_status,sync_status,snapshot_version,finalized_at,finalization_reason,sync_completed_at,wrapped_key,iv,ciphertext,envelope_version,key_wraps,uploaded_at,updated_at';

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
type FinalizationReason = 'finish' | 'deadline';
type SessionRow = {
  id: string; account_uid: string; device_id: string | null; hour_slot: Date | string;
  recording_status: RecordingStatus; sync_status: SyncStatus; snapshot_version: number;
  finalized_at: Date | string | null; finalization_reason: FinalizationReason | null;
  sync_completed_at: Date | string | null;
  wrapped_key: string | null; iv: string | null; ciphertext: string | null;
  envelope_version?: number | null; key_wraps?: SessionKeyWrap[] | string | null;
  uploaded_at: Date | string; updated_at: Date | string;
};
type NormalizedSnapshot = {
  snapshotVersion: number; ciphertext: string; iv: string; wrappedKey: string | null;
  wraps: SessionKeyWrap[] | null; envelopeVersion: number | null;
};

function isFixedBase64Url(value: unknown, length: number): value is string {
  return typeof value === 'string' && value.length === length && /^[A-Za-z0-9_-]+$/.test(value);
}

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

// Frozen-contract snapshots are {snapshotVersion, ciphertext, iv}; the legacy
// shape nests the same fields in an envelope with wrappedKey. Wrapped-key
// columns are owned by issue #69: when no wrappedKey is supplied the stored
// value is preserved (COALESCE in SQL), never cleared here.
function parseSnapshot(body: { snapshotVersion?: unknown; ciphertext?: unknown; iv?: unknown; wrappedKey?: unknown; envelope?: SessionEnvelope } | undefined): NormalizedSnapshot | null {
  if (!validSnapshotVersion(body?.snapshotVersion)) return null;
  if (body.envelope !== undefined) {
    if (!validEnvelope(body.envelope)) return null;
    return {
      snapshotVersion: body.snapshotVersion, ciphertext: body.envelope.ciphertext, iv: body.envelope.iv,
      wrappedKey: body.envelope.version === 1 ? body.envelope.wrappedKey : null,
      wraps: normalizedWraps(body.envelope), envelopeVersion: body.envelope.version,
    };
  }
  if (!isFixedBase64Url(body.ciphertext, CIPHERTEXT_LENGTH) || !isFixedBase64Url(body.iv, 16)) return null;
  if (body.wrappedKey !== undefined && !isFixedBase64Url(body.wrappedKey, WRAPPED_KEY_LENGTH)) return null;
  return {
    snapshotVersion: body.snapshotVersion, ciphertext: body.ciphertext, iv: body.iv,
    wrappedKey: typeof body.wrappedKey === 'string' ? body.wrappedKey : null,
    wraps: null, envelopeVersion: typeof body.wrappedKey === 'string' ? 1 : null,
  };
}

function hasSnapshotFields(body: Record<string, unknown> | undefined): boolean {
  return !!body && ('snapshotVersion' in body || 'envelope' in body || 'ciphertext' in body);
}

// deviceId is optional on the frozen contract (the active recorder session
// plus account ownership is the binding); when supplied it must be a UUID and
// must match the originating device recorded at creation.
function optionalDeviceId(value: unknown): { ok: true; deviceId: string | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, deviceId: null };
  return validDeviceId(value) ? { ok: true, deviceId: value } : { ok: false };
}

function hourSlotStart(date: Date): Date {
  const slot = new Date(date);
  slot.setUTCMinutes(0, 0, 0);
  return slot;
}

function deadlineOf(row: SessionRow): Date | null {
  const slot = new Date(row.hour_slot);
  if (Number.isNaN(slot.getTime())) return null;
  return new Date(slot.getTime() + 2 * 60 * 60 * 1000);
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function sessionJson(row: SessionRow) {
  const hourSlot = new Date(row.hour_slot);
  const deadline = deadlineOf(row);
  const hourSlotIso = Number.isNaN(hourSlot.getTime()) ? null : hourSlot.toISOString();
  return {
    id: row.id,
    sessionId: row.id,
    deviceId: row.device_id,
    hourSlot: hourSlotIso,
    hourSlotUtc: hourSlotIso,
    deadline: deadline ? deadline.toISOString() : null,
    recordingStatus: row.recording_status,
    syncStatus: row.sync_status,
    snapshotVersion: row.snapshot_version,
    finalizedAt: isoOrNull(row.finalized_at),
    finalizationReason: row.finalization_reason,
    syncCompletedAt: isoOrNull(row.sync_completed_at),
    uploadedAt: isoOrNull(row.uploaded_at),
    updatedAt: isoOrNull(row.updated_at),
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
          device_id UUID,
          hour_slot TIMESTAMPTZ NOT NULL,
          status TEXT,
          recording_status TEXT NOT NULL DEFAULT 'draft' CHECK (recording_status IN ('draft', 'finalized')),
          sync_status TEXT NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending', 'complete')),
          snapshot_version INTEGER NOT NULL DEFAULT 0,
          finalized_at TIMESTAMPTZ,
          finalization_reason TEXT CHECK (finalization_reason IN ('finish', 'deadline')),
          sync_completed_at TIMESTAMPTZ,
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
      await pool.query('ALTER TABLE sessions ADD COLUMN IF NOT EXISTS sync_completed_at TIMESTAMPTZ');
      await pool.query('ALTER TABLE sessions ALTER COLUMN device_id DROP NOT NULL');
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
      await pool.query('UPDATE sessions SET sync_completed_at = finalized_at WHERE sync_status = \'complete\' AND sync_completed_at IS NULL');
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
      await pool.query('CREATE INDEX IF NOT EXISTS sessions_sweep_idx ON sessions (recording_status, hour_slot)');
      // Manager void annotations (#72, spec Sections 8.1-8.4). Void state is
      // stored unencrypted in this administrative layer against
      // (session, row, field): the one exception to keeping cell identifiers
      // off the server (spec Section 1). Rows cascade-delete with the session
      // so audit history lives exactly as long as the session exists.
      await pool.query(`
        CREATE TABLE IF NOT EXISTS cell_voids (
          session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          row_number INTEGER NOT NULL CHECK (row_number BETWEEN 1 AND 50),
          field TEXT NOT NULL CHECK (field IN ('temp', 'product')),
          voided BOOLEAN NOT NULL DEFAULT FALSE,
          updated_by TEXT,
          updated_by_email TEXT,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (session_id, row_number, field)
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS cell_void_audit (
          id UUID PRIMARY KEY,
          session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          row_number INTEGER NOT NULL CHECK (row_number BETWEEN 1 AND 50),
          field TEXT NOT NULL CHECK (field IN ('temp', 'product')),
          manager_uid TEXT NOT NULL,
          manager_email TEXT,
          previous_voided BOOLEAN NOT NULL,
          new_voided BOOLEAN NOT NULL,
          changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query('CREATE INDEX IF NOT EXISTS cell_void_audit_cell_idx ON cell_void_audit (session_id, row_number, field, changed_at)');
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

  // Lazy finalization on access: a draft past its deadline becomes finalized
  // (reason 'deadline') before the request is handled, so the sweep is not the
  // only path that closes the recording window. Uses the injected clock.
  async function lazyFinalize(row: SessionRow, nowDate: Date): Promise<SessionRow> {
    if (row.recording_status !== 'draft') return row;
    const deadline = deadlineOf(row);
    if (!deadline || deadline.getTime() > nowDate.getTime()) return row;
    try {
      const result = await pool.query<SessionRow>(`
        UPDATE sessions /* lazy-finalize */
        SET recording_status = 'finalized', finalization_reason = 'deadline', finalized_at = $2, updated_at = $2
        WHERE id = $1 AND recording_status = 'draft' AND (hour_slot + INTERVAL '2 hours') <= $2
        RETURNING ${SESSION_COLUMNS}
      `, [row.id, nowDate.toISOString()]);
      if (result.rows[0]) return result.rows[0];
      const fresh = await pool.query<SessionRow>(`SELECT ${SESSION_COLUMNS},account_uid FROM sessions WHERE id = $1`, [row.id]);
      return fresh.rows[0] ?? row;
    } catch { return row; }
  }

  async function loadSessionForWrite(id: string, accountUid: string, deviceId: string | null, nowDate: Date): Promise<{ row: SessionRow } | { error: string; status: 404 | 403 }> {
    const result = await pool.query<SessionRow>(`SELECT ${SESSION_COLUMNS},account_uid FROM sessions WHERE id = $1`, [id]);
    const loaded = result.rows[0];
    if (!loaded || loaded.account_uid !== accountUid) return { error: 'Session not found', status: 404 as const };
    if (deviceId && loaded.device_id && loaded.device_id !== deviceId) return { error: 'This session belongs to another device', status: 403 as const };
    return { row: await lazyFinalize(loaded, nowDate) };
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

  function draftAckBody(row: SessionRow) {
    return {
      ack: 'draft' as const,
      snapshotVersion: row.snapshot_version,
      recordingStatus: row.recording_status,
      syncStatus: row.sync_status,
      finalizedAt: isoOrNull(row.finalized_at),
      finalizationReason: row.finalization_reason,
      draftAck: true,
      finalizationAck: row.recording_status === 'finalized',
      syncCompleteAck: row.sync_status === 'complete',
    };
  }

  function finalizeAckBody(row: SessionRow) {
    return {
      ack: 'finalize' as const,
      finalizedAt: isoOrNull(row.finalized_at),
      finalizationReason: row.finalization_reason,
      snapshotVersion: row.snapshot_version,
      recordingStatus: 'finalized' as const,
      syncStatus: row.sync_status,
      draftAck: true,
      finalizationAck: true,
      syncCompleteAck: row.sync_status === 'complete',
    };
  }

  // Finalization sweep (Vercel Schedule invokes GET; see vercel.json
  // `schedules`, migrated from legacy `crons` which the Hobby plan limits to
  // once per day while Schedules allow every 15 minutes). Protected by the
  // CRON_SECRET bearer token; fails closed with 503 when unset. Idempotent:
  // only drafts past their deadline transition, so re-runs finalize zero rows.
  const handleSweep: RequestHandler = async (request, response) => {
    const secret = process.env.CRON_SECRET;
    if (!secret) {
      response.status(503).json({ error: 'Cron secret is not configured' });
      return;
    }
    const header = request.get('authorization') ?? '';
    const presented = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const matches = presented.length === secret.length &&
      timingSafeEqual(Buffer.from(presented), Buffer.from(secret));
    if (!matches) {
      response.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const nowDate = now();
    try {
      await pool.query("DELETE FROM sessions WHERE hour_slot < NOW() - INTERVAL '90 days'");
      const result = await pool.query<SessionRow>(`
        UPDATE sessions /* sweep */
        SET recording_status = 'finalized', finalization_reason = 'deadline', finalized_at = $1, updated_at = $1
        WHERE recording_status = 'draft' AND (hour_slot + INTERVAL '2 hours') <= $1
        RETURNING id
      `, [nowDate.toISOString()]);
      response.set('Cache-Control', 'no-store').json({
        ok: true, ack: 'sweep', finalizedCount: result.rows.length, sweptAt: nowDate.toISOString(),
      });
    } catch { response.status(503).json({ error: 'Finalization sweep failed' }); }
  };
  router.get('/sweep', handleSweep);
  router.post('/sweep', handleSweep);

  function createPayload(row: SessionRow, resumed: boolean) {
    const session = sessionJson(row);
    return {
      session,
      resumed,
      id: session.id,
      sessionId: session.sessionId,
      hourSlotUtc: session.hourSlotUtc,
      hourSlot: session.hourSlot,
      deadline: session.deadline,
      recordingStatus: session.recordingStatus,
      syncStatus: session.syncStatus,
      snapshotVersion: session.snapshotVersion,
      finalizedAt: session.finalizedAt,
      finalizationReason: session.finalizationReason,
    };
  }

  const handleCreate: RequestHandler = async (request, response) => {
    const body = (request.body ?? {}) as { deviceId?: unknown; previousHour?: unknown; hourSlotUtc?: unknown };
    if (body.previousHour !== undefined && typeof body.previousHour !== 'boolean') {
      response.status(400).json({ error: 'A valid device ID is required' });
      return;
    }
    const device = optionalDeviceId(body.deviceId);
    if (!device.ok) {
      response.status(400).json({ error: 'A valid device ID is required' });
      return;
    }
    const nowDate = now();
    const currentSlot = hourSlotStart(nowDate);
    const previousSlot = new Date(currentSlot.getTime() - 60 * 60 * 1000);
    let slot = currentSlot;
    if (body.hourSlotUtc !== undefined) {
      const parsed = typeof body.hourSlotUtc === 'string' ? new Date(body.hourSlotUtc) : new Date(Number.NaN);
      if (Number.isNaN(parsed.getTime()) || parsed.getUTCMinutes() !== 0 || parsed.getUTCSeconds() !== 0 || parsed.getUTCMilliseconds() !== 0 ||
        (parsed.getTime() !== currentSlot.getTime() && parsed.getTime() !== previousSlot.getTime())) {
        response.status(400).json({ error: 'Hour slot must be the current or previous hour in UTC', code: 'invalid-hour-slot' });
        return;
      }
      if (body.previousHour === true && parsed.getTime() === currentSlot.getTime()) {
        response.status(400).json({ error: 'Hour slot must be the current or previous hour in UTC', code: 'invalid-hour-slot' });
        return;
      }
      slot = parsed;
    } else if (body.previousHour) {
      slot = previousSlot;
    }
    const hourSlot = slot.toISOString();
    const accountUid = request.authUser!.uid;
    const respondExisting = async () => {
      const existing = await pool.query<SessionRow>(
        `SELECT ${SESSION_COLUMNS},account_uid FROM sessions WHERE account_uid = $1 AND hour_slot = $2`,
        [accountUid, hourSlot],
      );
      const found = existing.rows[0];
      if (!found) { response.status(409).json({ error: 'This hour slot changed. Start the session again.' }); return; }
      const row = await lazyFinalize(found, nowDate);
      if (row.recording_status === 'finalized') {
        response.status(409).json({ error: 'This hour slot has already been finalized.', code: 'slot-finalized', ...createPayload(row, false) });
        return;
      }
      if (device.deviceId && row.device_id && row.device_id !== device.deviceId) {
        response.status(409).json({ error: 'This hour slot is already in progress on another device.', code: 'slot-in-progress', ...createPayload(row, false) });
        return;
      }
      response.status(200).set('Cache-Control', 'no-store').json(createPayload(row, true));
    };
    try {
      const inserted = await pool.query<SessionRow>(`
        INSERT INTO sessions (id, account_uid, device_id, hour_slot)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (account_uid, hour_slot) DO NOTHING
        RETURNING ${SESSION_COLUMNS}
      `, [randomUUID(), accountUid, device.deviceId, hourSlot]);
      if (inserted.rowCount) {
        response.status(201).set('Cache-Control', 'no-store').json(createPayload(inserted.rows[0], false));
        return;
      }
      await respondExisting();
    } catch (error) {
      if ((error as { code?: string })?.code === '23505') {
        try { await respondExisting(); } catch { response.status(503).json({ error: 'Could not start the session' }); }
        return;
      }
      response.status(503).json({ error: 'Could not start the session' });
    }
  };
  router.post('/create', requireRecorder, enforceRetention, handleCreate);
  router.post('/', requireRecorder, enforceRetention, handleCreate);

  const handleState: RequestHandler = async (request, response) => {
    const id = request.params.id;
    if (typeof id !== 'string' || !UUID_PATTERN.test(id)) {
      response.status(404).json({ error: 'Session not found' });
      return;
    }
    const deviceParam = Array.isArray(request.query.deviceId) ? request.query.deviceId[0] : request.query.deviceId;
    try {
      const result = await pool.query<SessionRow>(`SELECT ${SESSION_COLUMNS},account_uid FROM sessions WHERE id = $1`, [id]);
      const loaded = result.rows[0];
      if (!loaded || loaded.account_uid !== request.authUser!.uid) {
        response.status(404).json({ error: 'Session not found' });
        return;
      }
      const row = await lazyFinalize(loaded, now());
      if (typeof deviceParam === 'string' && deviceParam && row.device_id && row.device_id !== deviceParam) {
        response.status(403).json({ error: 'This session belongs to another device' });
        return;
      }
      const session = sessionJson(row);
      response.set('Cache-Control', 'no-store').json({
        session,
        id: session.id,
        sessionId: session.sessionId,
        recordingStatus: session.recordingStatus,
        syncStatus: session.syncStatus,
        snapshotVersion: session.snapshotVersion,
        finalizedAt: session.finalizedAt,
        finalizationReason: session.finalizationReason,
        syncCompletedAt: session.syncCompletedAt,
        hourSlotUtc: session.hourSlotUtc,
        deadline: session.deadline,
      });
    } catch { response.status(503).json({ error: 'Could not load the session state' }); }
  };
  router.get('/:id/state', requireRecorder, enforceRetention, handleState);

  async function storeSnapshot(id: string, accountUid: string, snapshot: NormalizedSnapshot, nowDate: Date): Promise<SessionRow | undefined> {
    const result = await pool.query<SessionRow>(`
      UPDATE sessions /* draft */
      SET wrapped_key = CASE WHEN $8::int = 2 THEN NULL WHEN $3::text IS NOT NULL THEN $3::text ELSE wrapped_key END,
        envelope_version = CASE WHEN $8::int IS NOT NULL THEN $8::int ELSE envelope_version END,
        key_wraps = CASE WHEN $8::int = 2 THEN $9::jsonb WHEN $3::text IS NOT NULL THEN NULL ELSE key_wraps END,
        iv = $4, ciphertext = $5, snapshot_version = $6,
        sync_status = 'pending', sync_completed_at = NULL, updated_at = $7
      WHERE id = $1 AND account_uid = $2 AND snapshot_version < $6 AND sync_status <> 'complete'
      RETURNING ${SESSION_COLUMNS}
    `, [id, accountUid, snapshot.wrappedKey, snapshot.iv, snapshot.ciphertext, snapshot.snapshotVersion, nowDate.toISOString(), snapshot.envelopeVersion, snapshot.wraps ? JSON.stringify(snapshot.wraps) : null]);
    return result.rows[0];
  }

  const handleDraft: RequestHandler = async (request, response) => {
    const id = request.params.id;
    const body = request.body as { deviceId?: unknown; snapshotVersion?: unknown; ciphertext?: unknown; iv?: unknown; wrappedKey?: unknown; envelope?: SessionEnvelope } | undefined;
    const device = optionalDeviceId(body?.deviceId);
    const snapshot = parseSnapshot(body);
    if (typeof id !== 'string' || !UUID_PATTERN.test(id) || !device.ok || !snapshot) {
      response.status(400).json({ error: 'A valid device, snapshot version, and fixed-size encrypted session are required' });
      return;
    }
    const nowDate = now();
    try {
      const loaded = await loadSessionForWrite(id, request.authUser!.uid, device.deviceId, nowDate);
      if ('error' in loaded) { response.status(loaded.status).json({ error: loaded.error }); return; }
      const conflict = versionConflict(loaded.row, snapshot.snapshotVersion, snapshot.ciphertext);
      if (conflict) { response.status(409).json(conflict); return; }
      if (snapshot.snapshotVersion === loaded.row.snapshot_version) {
        response.set('Cache-Control', 'no-store').json(draftAckBody(loaded.row));
        return;
      }
      const updated = await storeSnapshot(id, request.authUser!.uid, snapshot, nowDate);
      if (!updated) {
        const fresh = await loadSessionForWrite(id, request.authUser!.uid, device.deviceId, nowDate);
        if (!('error' in fresh) && snapshot.snapshotVersion === fresh.row.snapshot_version && snapshot.ciphertext === fresh.row.ciphertext) {
          response.set('Cache-Control', 'no-store').json(draftAckBody(fresh.row));
          return;
        }
        response.status(409).json({ error: 'This snapshot conflicts with the stored session', code: 'snapshot-version-conflict', currentVersion: 'error' in fresh ? undefined : fresh.row.snapshot_version });
        return;
      }
      response.set('Cache-Control', 'no-store').json(draftAckBody(updated));
    } catch { response.status(503).json({ error: 'Could not save the encrypted session draft' }); }
  };
  router.put('/:id/draft', requireRecorder, enforceRetention, handleDraft);

  const handleFinalize: RequestHandler = async (request, response) => {
    const id = request.params.id;
    const body = (request.body ?? {}) as { deviceId?: unknown; snapshotVersion?: unknown; ciphertext?: unknown; iv?: unknown; wrappedKey?: unknown; envelope?: SessionEnvelope };
    const device = optionalDeviceId(body.deviceId);
    const withSnapshot = hasSnapshotFields(body);
    const snapshot = withSnapshot ? parseSnapshot(body) : null;
    if (typeof id !== 'string' || !UUID_PATTERN.test(id) || !device.ok || (withSnapshot && !snapshot)) {
      response.status(400).json({ error: 'A valid device, snapshot version, and fixed-size encrypted session are required' });
      return;
    }
    const nowDate = now();
    const accountUid = request.authUser!.uid;
    try {
      const loaded = await loadSessionForWrite(id, accountUid, device.deviceId, nowDate);
      if ('error' in loaded) { response.status(loaded.status).json({ error: loaded.error }); return; }
      let row = loaded.row;
      if (snapshot) {
        const conflict = versionConflict(row, snapshot.snapshotVersion, snapshot.ciphertext);
        if (conflict) { response.status(409).json(conflict); return; }
        if (snapshot.snapshotVersion > row.snapshot_version) {
          const stored = await storeSnapshot(id, accountUid, snapshot, nowDate);
          if (!stored) {
            response.status(409).json({ error: 'This snapshot conflicts with the stored session', code: 'snapshot-version-conflict', currentVersion: row.snapshot_version });
            return;
          }
          row = stored;
        }
      }
      if (row.recording_status === 'draft') {
        const result = await pool.query<SessionRow>(`
          UPDATE sessions /* finalize-only */
          SET recording_status = 'finalized', finalization_reason = COALESCE(finalization_reason, 'finish'),
            finalized_at = COALESCE(finalized_at, $3), updated_at = $3
          WHERE id = $1 AND account_uid = $2 AND recording_status = 'draft'
          RETURNING ${SESSION_COLUMNS}
        `, [id, accountUid, nowDate.toISOString()]);
        if (result.rows[0]) row = result.rows[0];
        else {
          const fresh = await loadSessionForWrite(id, accountUid, device.deviceId, nowDate);
          if ('error' in fresh) { response.status(fresh.status).json({ error: fresh.error }); return; }
          row = fresh.row;
        }
      }
      response.set('Cache-Control', 'no-store').json(finalizeAckBody(row));
    } catch { response.status(503).json({ error: 'Could not finalize the encrypted session' }); }
  };
  router.post('/:id/finalize', requireRecorder, enforceRetention, handleFinalize);

  const handleSyncComplete: RequestHandler = async (request, response) => {
    const id = request.params.id;
    const body = (request.body ?? {}) as { deviceId?: unknown };
    const device = optionalDeviceId(body.deviceId);
    if (typeof id !== 'string' || !UUID_PATTERN.test(id) || !device.ok) {
      response.status(400).json({ error: 'A valid session is required' });
      return;
    }
    const nowDate = now();
    const accountUid = request.authUser!.uid;
    try {
      const loaded = await loadSessionForWrite(id, accountUid, device.deviceId, nowDate);
      if ('error' in loaded) { response.status(loaded.status).json({ error: loaded.error }); return; }
      let row = loaded.row;
      if (row.recording_status !== 'finalized') {
        response.status(409).json({
          error: 'This session is not finalized yet', code: 'not-finalized',
          recordingStatus: row.recording_status, syncStatus: row.sync_status, snapshotVersion: row.snapshot_version,
        });
        return;
      }
      if (row.sync_status !== 'complete') {
        const result = await pool.query<SessionRow>(`
          UPDATE sessions /* sync-complete */
          SET sync_status = 'complete', sync_completed_at = $3, updated_at = $3
          WHERE id = $1 AND account_uid = $2 AND sync_status <> 'complete'
          RETURNING ${SESSION_COLUMNS}
        `, [id, accountUid, nowDate.toISOString()]);
        if (result.rows[0]) row = result.rows[0];
      }
      response.set('Cache-Control', 'no-store').json({
        ack: 'sync-complete' as const,
        snapshotVersion: row.snapshot_version,
        recordingStatus: row.recording_status,
        syncStatus: 'complete' as const,
        finalizedAt: isoOrNull(row.finalized_at),
        finalizationReason: row.finalization_reason,
        syncCompletedAt: isoOrNull(row.sync_completed_at) ?? nowDate.toISOString(),
        finalizationAck: true,
        syncCompleteAck: true,
      });
    } catch { response.status(503).json({ error: 'Could not confirm synchronization' }); }
  };
  router.post('/:id/sync-complete', requireRecorder, enforceRetention, handleSyncComplete);

  // #30 hook (manager revert replacement, minimal): a manager may replace a
  // sync-complete snapshot under a strictly bumped version. The replacement
  // reopens sync as pending so delayed recorder snapshots carrying older
  // versions are rejected as stale. Full revert/undo semantics belong to #30.
  const handleManagerReplacement: RequestHandler = async (request, response) => {
    const id = request.params.id;
    const body = request.body as { snapshotVersion?: unknown; ciphertext?: unknown; iv?: unknown; wrappedKey?: unknown; envelope?: SessionEnvelope } | undefined;
    const snapshot = parseSnapshot(body);
    if (typeof id !== 'string' || !UUID_PATTERN.test(id) || !snapshot) {
      response.status(400).json({ error: 'A valid snapshot version and fixed-size encrypted session are required' });
      return;
    }
    const nowDate = now();
    try {
      const result = await pool.query<SessionRow>(`SELECT ${SESSION_COLUMNS},account_uid FROM sessions WHERE id = $1`, [id]);
      const loaded = result.rows[0];
      if (!loaded) { response.status(404).json({ error: 'Session not found' }); return; }
      const row = await lazyFinalize(loaded, nowDate);
      if (snapshot.snapshotVersion <= row.snapshot_version) {
        response.status(409).json({ error: 'Manager replacement requires a higher snapshot version', code: 'snapshot-version-conflict', currentVersion: row.snapshot_version });
        return;
      }
      const updated = await pool.query<SessionRow>(`
        UPDATE sessions /* manager-replacement */
        SET wrapped_key = CASE WHEN $7::int = 2 THEN NULL WHEN $2::text IS NOT NULL THEN $2::text ELSE wrapped_key END,
          envelope_version = CASE WHEN $7::int IS NOT NULL THEN $7::int ELSE envelope_version END,
          key_wraps = CASE WHEN $7::int = 2 THEN $8::jsonb WHEN $2::text IS NOT NULL THEN NULL ELSE key_wraps END,
          iv = $3, ciphertext = $4, snapshot_version = $5,
          sync_status = 'pending', sync_completed_at = NULL, updated_at = $6
        WHERE id = $1 AND snapshot_version < $5
        RETURNING ${SESSION_COLUMNS}
      `, [id, snapshot.wrappedKey, snapshot.iv, snapshot.ciphertext, snapshot.snapshotVersion, nowDate.toISOString(), snapshot.envelopeVersion, snapshot.wraps ? JSON.stringify(snapshot.wraps) : null]);
      if (!updated.rows[0]) {
        response.status(409).json({ error: 'This snapshot conflicts with the stored session', code: 'snapshot-version-conflict', currentVersion: row.snapshot_version });
        return;
      }
      const stored = updated.rows[0];
      response.set('Cache-Control', 'no-store').json({
        ack: 'manager-replacement' as const,
        snapshotVersion: stored.snapshot_version,
        recordingStatus: stored.recording_status,
        syncStatus: stored.sync_status,
        finalizedAt: isoOrNull(stored.finalized_at),
        finalizationReason: stored.finalization_reason,
        managerReplacement: true,
      });
    } catch { response.status(503).json({ error: 'Could not save the manager replacement' }); }
  };
  router.put('/:id/manager-replacement', requireManager, enforceRetention, handleManagerReplacement);

  // Manager voiding (#72, spec Sections 8.1-8.4): reversible review
  // annotations stored unencrypted against (session, row, field), separate
  // from the encrypted blob. Managers cannot void while the session is a
  // draft; after server finalization any manager may void/restore any cell
  // at any time. Every accepted state change appends an audit row (manager
  // identity, timestamp, cell, previous/new state); audit rows cascade with
  // the session and are not security events. Concurrent edits are
  // server-authoritative last-write-wins: the write transaction locks the
  // session row, so previous-state reads and audit appends are serialized.
  type VoidRow = {
    session_id: string; row_number: number; field: string; voided: boolean;
    updated_by: string | null; updated_by_email: string | null; updated_at: Date | string;
  };
  type VoidAuditRow = {
    id: string; session_id: string; row_number: number; field: string;
    manager_uid: string; manager_email: string | null;
    previous_voided: boolean; new_voided: boolean; changed_at: Date | string;
  };
  type VoidQuery = (sql: string, values?: unknown[]) => Promise<{ rows: never[]; rowCount: number | null }>;

  function parseCellRef(rowParam: string | string[] | undefined, fieldParam: string | string[] | undefined):
    { row: number; field: 'temp' | 'product' } | null {
    const rowRaw = Array.isArray(rowParam) ? rowParam[0] : rowParam;
    const fieldRaw = Array.isArray(fieldParam) ? fieldParam[0] : fieldParam;
    if (typeof rowRaw !== 'string' || !/^\d+$/.test(rowRaw)) return null;
    const row = Number(rowRaw);
    if (!Number.isInteger(row) || row < 1 || row > 50) return null;
    if (fieldRaw !== 'temp' && fieldRaw !== 'product') return null;
    return { row, field: fieldRaw };
  }

  async function loadSessionForManager(id: string, nowDate: Date): Promise<{ row: SessionRow } | { error: string; status: 404 }> {
    const result = await pool.query<SessionRow>(`SELECT ${SESSION_COLUMNS},account_uid FROM sessions WHERE id = $1`, [id]);
    const loaded = result.rows[0];
    if (!loaded) return { error: 'Session not found', status: 404 as const };
    return { row: await lazyFinalize(loaded, nowDate) };
  }

  async function withVoidTransaction<T>(work: (query: VoidQuery) => Promise<T>): Promise<T> {
    const connectable = pool as unknown as {
      connect?: () => Promise<{ query: VoidQuery; release(): void }>;
    };
    if (typeof connectable.connect !== 'function') {
      return work(((sql: string, values?: unknown[]) => pool.query(sql, values)) as VoidQuery);
    }
    const client = await connectable.connect();
    try {
      await client.query('BEGIN');
      const outcome = await work(client.query.bind(client));
      await client.query('COMMIT');
      return outcome;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
      throw error;
    } finally {
      client.release();
    }
  }

  function voidJson(row: VoidRow) {
    return {
      row: row.row_number,
      field: row.field,
      voided: row.voided,
      updatedBy: row.updated_by,
      updatedByEmail: row.updated_by_email,
      updatedAt: isoOrNull(row.updated_at),
    };
  }

  const handleSetVoid: RequestHandler = async (request, response) => {
    const id = request.params.id;
    const cell = parseCellRef(request.params.row, request.params.field);
    const body = request.body as { voided?: unknown } | undefined;
    if (typeof id !== 'string' || !UUID_PATTERN.test(id) || !cell || typeof body?.voided !== 'boolean') {
      response.status(400).json({ error: 'A valid session, cell (row 1-50, temp or product), and voided flag are required', code: 'invalid-void' });
      return;
    }
    const desired = body.voided;
    const nowDate = now();
    const managerUid = request.authUser!.uid;
    const managerEmail = request.authUser!.email;
    try {
      const loaded = await loadSessionForManager(id, nowDate);
      if ('error' in loaded) { response.status(loaded.status).json({ error: loaded.error }); return; }
      if (loaded.row.recording_status !== 'finalized') {
        response.status(409).json({ error: 'Cells cannot be voided while the session is still a draft', code: 'session-not-finalized', recordingStatus: loaded.row.recording_status });
        return;
      }
      const outcome = await withVoidTransaction(async query => {
        const locked = await query(
          'SELECT recording_status FROM sessions /* void-lock-session */ WHERE id = $1 FOR UPDATE',
          [id],
        ) as unknown as { rows: Array<{ recording_status: string }>; rowCount: number | null };
        if (!locked.rows[0] || locked.rows[0].recording_status !== 'finalized') return { draft: true as const };
        const current = await query(
          'SELECT voided FROM cell_voids /* void-current */ WHERE session_id = $1 AND row_number = $2 AND field = $3',
          [id, cell.row, cell.field],
        ) as unknown as { rows: Array<{ voided: boolean }>; rowCount: number | null };
        const previousVoided = current.rows[0]?.voided ?? false;
        const changed = desired !== previousVoided;
        // Only an actual state change writes: it appends the audit row and
        // moves the stored attribution. A no-op repeat of the current state
        // leaves both untouched, so the recorded updater stays the manager
        // who last changed the cell (matching the audit history).
        if (changed) {
          await query(
            `INSERT INTO cell_void_audit /* void-audit-insert */ (id, session_id, row_number, field, manager_uid, manager_email, previous_voided, new_voided, changed_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [randomUUID(), id, cell.row, cell.field, managerUid, managerEmail, previousVoided, desired, nowDate.toISOString()],
          );
          await query(
            `INSERT INTO cell_voids /* void-upsert */ (session_id, row_number, field, voided, updated_by, updated_by_email, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (session_id, row_number, field)
             DO UPDATE SET voided = EXCLUDED.voided, updated_by = EXCLUDED.updated_by,
               updated_by_email = EXCLUDED.updated_by_email, updated_at = EXCLUDED.updated_at`,
            [id, cell.row, cell.field, desired, managerUid, managerEmail, nowDate.toISOString()],
          );
        }
        return { draft: false as const, previousVoided, changed };
      });
      if (outcome.draft) {
        response.status(409).json({ error: 'Cells cannot be voided while the session is still a draft', code: 'session-not-finalized' });
        return;
      }
      response.set('Cache-Control', 'no-store').json({
        sessionId: id,
        row: cell.row,
        field: cell.field,
        voided: desired,
        previousVoided: outcome.previousVoided,
        changed: outcome.changed,
        changedBy: managerUid,
        changedByEmail: managerEmail,
        changedAt: nowDate.toISOString(),
      });
    } catch { response.status(503).json({ error: 'Could not update the void state' }); }
  };
  router.put('/:id/cells/:row/:field/void', requireManager, enforceRetention, handleSetVoid);

  const handleGetCellVoid: RequestHandler = async (request, response) => {
    const id = request.params.id;
    const cell = parseCellRef(request.params.row, request.params.field);
    if (typeof id !== 'string' || !UUID_PATTERN.test(id) || !cell) {
      response.status(400).json({ error: 'A valid session and cell (row 1-50, temp or product) are required', code: 'invalid-void' });
      return;
    }
    try {
      const loaded = await loadSessionForManager(id, now());
      if ('error' in loaded) { response.status(loaded.status).json({ error: loaded.error }); return; }
      const result = await pool.query<VoidRow>(
        'SELECT session_id,row_number,field,voided,updated_by,updated_by_email,updated_at FROM cell_voids /* void-current-full */ WHERE session_id = $1 AND row_number = $2 AND field = $3',
        [id, cell.row, cell.field],
      );
      const row = result.rows[0];
      response.set('Cache-Control', 'no-store').json({
        sessionId: id,
        row: cell.row,
        field: cell.field,
        voided: row?.voided ?? false,
        updatedBy: row?.updated_by ?? null,
        updatedByEmail: row?.updated_by_email ?? null,
        updatedAt: row ? isoOrNull(row.updated_at) : null,
        recordingStatus: loaded.row.recording_status,
      });
    } catch { response.status(503).json({ error: 'Could not load the void state' }); }
  };
  router.get('/:id/cells/:row/:field/void', requireManager, enforceRetention, handleGetCellVoid);

  const handleListVoids: RequestHandler = async (request, response) => {
    const id = request.params.id;
    if (typeof id !== 'string' || !UUID_PATTERN.test(id)) {
      response.status(404).json({ error: 'Session not found' });
      return;
    }
    try {
      const loaded = await loadSessionForManager(id, now());
      if ('error' in loaded) { response.status(loaded.status).json({ error: loaded.error }); return; }
      const result = await pool.query<VoidRow>(
        'SELECT session_id,row_number,field,voided,updated_by,updated_by_email,updated_at FROM cell_voids /* void-list */ WHERE session_id = $1 AND voided = TRUE ORDER BY row_number ASC, field ASC',
        [id],
      );
      response.set('Cache-Control', 'no-store').json({
        sessionId: id,
        recordingStatus: loaded.row.recording_status,
        voids: result.rows.map(voidJson),
      });
    } catch { response.status(503).json({ error: 'Could not load void annotations' }); }
  };
  router.get('/:id/cells/voids', requireManager, enforceRetention, handleListVoids);

  const handleVoidHistory: RequestHandler = async (request, response) => {
    const id = request.params.id;
    const cell = parseCellRef(request.params.row, request.params.field);
    if (typeof id !== 'string' || !UUID_PATTERN.test(id) || !cell) {
      response.status(400).json({ error: 'A valid session and cell (row 1-50, temp or product) are required', code: 'invalid-void' });
      return;
    }
    try {
      const loaded = await loadSessionForManager(id, now());
      if ('error' in loaded) { response.status(loaded.status).json({ error: loaded.error }); return; }
      const result = await pool.query<VoidAuditRow>(
        'SELECT id,session_id,row_number,field,manager_uid,manager_email,previous_voided,new_voided,changed_at FROM cell_void_audit /* void-history */ WHERE session_id = $1 AND row_number = $2 AND field = $3 ORDER BY changed_at ASC, id ASC',
        [id, cell.row, cell.field],
      );
      response.set('Cache-Control', 'no-store').json({
        sessionId: id,
        row: cell.row,
        field: cell.field,
        history: result.rows.map(row => ({
          id: row.id,
          managerUid: row.manager_uid,
          managerEmail: row.manager_email,
          previousVoided: row.previous_voided,
          newVoided: row.new_voided,
          changedAt: isoOrNull(row.changed_at),
        })),
      });
    } catch { response.status(503).json({ error: 'Could not load the void audit history' }); }
  };
  router.get('/:id/cells/:row/:field/void/history', requireManager, enforceRetention, handleVoidHistory);

  router.get('/', requireManager, enforceRetention, async (request, response) => {
    // With ?managerIdentityId=<id> the server returns only that manager's wrap
    // for v2 rows (the unlocking manager's wrap); without it, all opaque wraps
    // are returned. Version 1 rows always return their single legacy wrap.
    const wrapFilter = typeof request.query.managerIdentityId === 'string' && request.query.managerIdentityId
      ? request.query.managerIdentityId : undefined;
    try {
      const result = await pool.query<SessionRow>(`
        SELECT id,account_uid,device_id,hour_slot,recording_status,sync_status,snapshot_version,finalized_at,finalization_reason,sync_completed_at,wrapped_key,iv,ciphertext,envelope_version,key_wraps,uploaded_at,updated_at
        FROM sessions WHERE ciphertext IS NOT NULL ORDER BY hour_slot DESC, uploaded_at DESC, id DESC
      `);
      // Additive (#72): current void annotations per session so the manager
      // view can join them at decrypt/presentation time in the same load.
      // Failure to read annotations degrades to an empty list rather than
      // hiding already-stored encrypted sessions.
      let voidRows: VoidRow[] = [];
      try {
        const voids = await pool.query<VoidRow>(
          'SELECT session_id,row_number,field,voided,updated_by,updated_by_email,updated_at FROM cell_voids /* void-list-all */ WHERE voided = TRUE ORDER BY row_number ASC, field ASC',
        );
        voidRows = voids.rows;
      } catch { voidRows = []; }
      const voidsBySession = new Map<string, VoidRow[]>();
      for (const voidRow of voidRows) {
        const list = voidsBySession.get(voidRow.session_id) ?? [];
        list.push(voidRow);
        voidsBySession.set(voidRow.session_id, list);
      }
      response.set('Cache-Control', 'no-store').json({
        sessions: result.rows.map(row => ({
          ...sessionJson(row),
          accountId: row.account_uid,
          envelope: storedEnvelope(row, wrapFilter),
          voids: (voidsBySession.get(row.id) ?? []).map(voidJson),
        })),
      });
    } catch { response.status(503).json({ error: 'Could not load encrypted sessions' }); }
  });

  return router;
}

