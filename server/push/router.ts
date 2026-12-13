import { constants, createPublicKey, publicEncrypt, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import type { Pool } from 'pg';
import type { RequestHandler } from 'express';
import webpush from 'web-push';

/**
 * Web Push subscriptions, the new-upload alert (#33), and the daily
 * assignment hourly reminder (#32), all on the closed #4/#5 proof infra.
 *
 * Event seam (payload `event` field, kept distinct):
 * - `new-upload`: a session's first encrypted snapshot arrived. Sent only
 *   to manager devices. The server payload is generic ("A new session
 *   arrived.") and carries no reading values; the server never reads
 *   values. An opted-in manager device may upgrade the notice locally
 *   with its background-decryption material (see
 *   src/push/background-decryption.ts); without opt-in the notice stays
 *   generic.
 * - `recording-reminder`: hourly reminder (plus one follow-up 15 minutes
 *   later) for the day's assigned recorder. Sent only to that recorder's
 *   devices, only while signed in (16-hour SMS session; manual sign-out
 *   clears the sign-in stamp via `POST /api/auth/logout-event`), and
 *   suppressed when the hour is already uploaded by any recorder or no
 *   assignment exists. The server sends the reminder text only. No store
 *   hours are configured anywhere: the assignment is per UTC date and
 *   reminders run until sign-out.
 * - `test`: the legacy #5 closed-app proof path (PUSH_TEST_TOKEN gated).
 *
 * Subscriptions are bound to the authenticated account that created them
 * (`owner_uid`), which is what makes manager-only and recorder-only
 * targeting possible. `background_opt_in` is per device and defaults off.
 */

export type PushSubscription = {
  endpoint: string;
  expirationTime?: number | null;
  keys: { p256dh: string; auth: string };
};

type SavedSubscription = PushSubscription & { proofPublicKey?: string };

type PushBody = { title?: string; body?: string; url?: string };

export type PushSend = (subscription: PushSubscription, payload: string) => Promise<void>;

export type PushRouterDeps = {
  requireUser?: RequestHandler;
  requireManager?: RequestHandler;
  now?: () => Date;
  sendPush?: PushSend;
};

export type ReminderKind = 'hourly' | 'follow-up';

const SESSION_EXPIRES_SECONDS = 16 * 60 * 60;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function publicKey(): string | undefined {
  return process.env.VAPID_PUBLIC_KEY;
}

function configureWebPush(): boolean {
  const subject = process.env.VAPID_SUBJECT;
  const publicKeyValue = process.env.VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  if (!subject || !publicKeyValue || !privateKey) return false;
  webpush.setVapidDetails(subject, publicKeyValue, privateKey);
  return true;
}

async function defaultSendPush(subscription: PushSubscription, payload: string): Promise<void> {
  await webpush.sendNotification(subscription, payload, { TTL: 3600 });
}

/** Resolve the sender, or undefined when Web Push is not configured. */
export function resolvePushSend(deps: PushRouterDeps = {}): PushSend | undefined {
  if (deps.sendPush) return deps.sendPush;
  return configureWebPush() ? defaultSendPush : undefined;
}

function hasTestToken(requestToken: string | undefined): boolean {
  const configuredToken = process.env.PUSH_TEST_TOKEN;
  if (!configuredToken || !requestToken) return false;
  const expected = Buffer.from(configuredToken);
  const provided = Buffer.from(requestToken);
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

function isValidUtcDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function buildNewUploadPayload(sessionId: string): Record<string, unknown> {
  return {
    event: 'new-upload',
    sessionId,
    title: 'TempLog',
    body: 'A new session arrived.',
    url: '/',
  };
}

export function buildReminderPayload(kind: ReminderKind): Record<string, unknown> {
  return {
    event: 'recording-reminder',
    kind,
    title: 'TempLog',
    body: kind === 'hourly'
      ? "Time to record this hour's cooler readings."
      : "Reminder: this hour's cooler readings are not recorded yet.",
    url: '/',
  };
}

/**
 * Which reminder is due at this minute of the hour. The hourly reminder is
 * due until sent; the follow-up becomes due 15 minutes into the hour once
 * the hourly reminder went out. A late sweep still sends a missed hourly
 * reminder, and the follow-up goes at the next sweep.
 */
export function reminderKindDue(input: {
  minute: number;
  hourlySent: boolean;
  followUpSent: boolean;
}): ReminderKind | null {
  if (input.followUpSent) return null;
  if (input.minute >= 15 && input.hourlySent) return 'follow-up';
  if (!input.hourlySent) return 'hourly';
  return null;
}

/** True when the recorder's 16-hour SMS sign-in has expired (or is unknown). */
export function isSignedOut(authTimeSeconds: number | string | null | undefined, nowDate: Date): boolean {
  if (authTimeSeconds === null || authTimeSeconds === undefined || authTimeSeconds === '') return true;
  const authTime = Number(authTimeSeconds);
  if (!Number.isFinite(authTime)) return true;
  return nowDate.getTime() >= (authTime + SESSION_EXPIRES_SECONDS) * 1000;
}

type SubscriptionRow = { endpoint: string; subscription: PushSubscription };

async function sendToSubscriptions(
  pool: Pool,
  rows: SubscriptionRow[],
  payload: string,
  send: PushSend,
): Promise<{ sent: number; total: number }> {
  const outcomes = await Promise.all(rows.map(async (row) => {
    try {
      await send(row.subscription, payload);
      return true;
    } catch (error) {
      const statusCode = (error as { statusCode?: number }).statusCode;
      if (statusCode === 404 || statusCode === 410) {
        await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [row.endpoint]).catch(() => undefined);
      }
      return false;
    }
  }));
  return { sent: outcomes.filter(Boolean).length, total: rows.length };
}

export type NotifyResult = { sent: number; total: number; skipped?: string };

/**
 * #33: tell manager devices that a session arrived. Best effort by
 * contract: callers fire this after storing a session's first snapshot,
 * and a push failure must never fail the upload that triggered it.
 */
export async function notifyManagerNewUpload(
  pool: Pool,
  sessionId: string,
  deps: PushRouterDeps = {},
): Promise<NotifyResult> {
  try {
    const send = resolvePushSend(deps);
    if (!send) return { sent: 0, total: 0, skipped: 'push-not-configured' };
    const subscriptions = await pool.query<SubscriptionRow>(`
      SELECT ps.endpoint, ps.subscription FROM push_subscriptions ps
      JOIN app_users u ON u.firebase_uid = ps.owner_uid
      WHERE u.role = 'manager' AND u.active = TRUE
    `);
    if (!subscriptions.rowCount) return { sent: 0, total: 0 };
    return sendToSubscriptions(pool, subscriptions.rows, JSON.stringify(buildNewUploadPayload(sessionId)), send);
  } catch (error) {
    console.error(`Failed to send new-upload push for session ${sessionId}: ${error instanceof Error ? error.message : 'unknown error'}`);
    return { sent: 0, total: 0, skipped: 'send-error' };
  }
}

export type ReminderSweepResult = {
  sent: number;
  hourly: number;
  followUp: number;
  suppressed: number;
  assignments: number;
  skipped?: string;
};

/**
 * #32: one reminder-sweep tick. Sends at most one reminder: the hourly
 * reminder for the current hour slot to today's assigned recorder, plus
 * one follow-up 15 minutes later. Suppressed (counted, nothing sent) when
 * there is no assignment for today, the recorder is signed out or
 * inactive, the hour is already uploaded, the device has no
 * subscription, or the due reminder was already sent.
 */
export async function runReminderSweep(
  pool: Pool,
  nowDate: Date,
  deps: PushRouterDeps = {},
): Promise<ReminderSweepResult> {
  const empty: ReminderSweepResult = { sent: 0, hourly: 0, followUp: 0, suppressed: 0, assignments: 0 };
  const send = resolvePushSend(deps);
  if (!send) return { ...empty, skipped: 'push-not-configured' };

  const dateUtc = nowDate.toISOString().slice(0, 10);
  const slot = new Date(nowDate);
  slot.setUTCMinutes(0, 0, 0);
  const slotIso = slot.toISOString();

  const assignment = await pool.query<{ recorder_uid: string }>(
    'SELECT recorder_uid FROM daily_assignments WHERE date_utc = $1', [dateUtc],
  );
  const recorderUid = assignment.rows[0]?.recorder_uid;
  if (!recorderUid) return empty;
  const result: ReminderSweepResult = { ...empty, assignments: 1 };

  const user = await pool.query<{ active_recorder_auth_time: number | string | null }>(
    'SELECT active_recorder_auth_time FROM app_users WHERE firebase_uid = $1', [recorderUid],
  );
  if (!user.rows[0] || isSignedOut(user.rows[0].active_recorder_auth_time, nowDate)) {
    return { ...result, suppressed: 1 };
  }

  // Any recorder's upload fills the hour (another recorder may help), so
  // the assigned recorder is not reminded for an already-uploaded hour.
  const uploaded = await pool.query<{ id: string }>(
    'SELECT id FROM sessions WHERE hour_slot = $1 AND ciphertext IS NOT NULL',
    [slotIso],
  );
  if (uploaded.rowCount) return { ...result, suppressed: 1 };

  const subscriptions = await pool.query<SubscriptionRow>(`
    SELECT ps.endpoint, ps.subscription FROM push_subscriptions ps
    JOIN app_users u ON u.firebase_uid = ps.owner_uid
    WHERE ps.owner_uid = $1 AND u.role = 'recorder' AND u.active = TRUE
  `, [recorderUid]);
  if (!subscriptions.rowCount) return { ...result, suppressed: 1 };

  const alreadySent = await pool.query<{ kind: ReminderKind }>(
    'SELECT kind FROM reminder_sends WHERE date_utc = $1 AND hour_slot = $2 AND recorder_uid = $3',
    [dateUtc, slotIso, recorderUid],
  );
  const sentKinds = new Set(alreadySent.rows.map(row => row.kind));
  const kind = reminderKindDue({
    minute: nowDate.getUTCMinutes(),
    hourlySent: sentKinds.has('hourly'),
    followUpSent: sentKinds.has('follow-up'),
  });
  if (!kind) return { ...result, suppressed: 1 };

  const recorded = await pool.query(
    `INSERT INTO reminder_sends (date_utc, recorder_uid, hour_slot, kind)
     VALUES ($1, $2, $3, $4) ON CONFLICT (date_utc, recorder_uid, hour_slot, kind) DO NOTHING RETURNING kind`,
    [dateUtc, recorderUid, slotIso, kind],
  );
  if (!recorded.rowCount) return { ...result, suppressed: 1 };

  const delivered = await sendToSubscriptions(
    pool, subscriptions.rows, JSON.stringify(buildReminderPayload(kind)), send,
  );
  return {
    ...result,
    sent: delivered.sent,
    hourly: kind === 'hourly' ? 1 : 0,
    followUp: kind === 'follow-up' ? 1 : 0,
  };
}

function cronAuthorized(request: { get(name: string): string | undefined }): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const header = request.get('authorization') ?? '';
  const presented = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  return presented.length === secret.length &&
    timingSafeEqual(Buffer.from(presented), Buffer.from(secret));
}

export function createPushRouter(pool: Pool, deps: PushRouterDeps = {}): Router {
  const router = Router();
  const now = deps.now ?? (() => new Date());
  const authGuard: RequestHandler[] = deps.requireUser ? [deps.requireUser] : [];
  const managerGuard: RequestHandler[] = deps.requireManager ? [deps.requireManager] : authGuard;
  let schemaReady: Promise<unknown> | undefined;

  router.use(async (_request, response, next) => {
    schemaReady ??= (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS push_subscriptions (
          endpoint TEXT PRIMARY KEY,
          subscription JSONB NOT NULL,
          proof_public_key TEXT,
          owner_uid TEXT,
          background_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query('ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS proof_public_key TEXT');
      await pool.query('ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS owner_uid TEXT');
      await pool.query('ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS background_opt_in BOOLEAN NOT NULL DEFAULT FALSE');
      await pool.query(`
        CREATE TABLE IF NOT EXISTS daily_assignments (
          date_utc TEXT PRIMARY KEY,
          recorder_uid TEXT NOT NULL,
          assigned_by TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS reminder_sends (
          date_utc TEXT NOT NULL,
          recorder_uid TEXT NOT NULL,
          hour_slot TIMESTAMPTZ NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('hourly', 'follow-up')),
          sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (date_utc, recorder_uid, hour_slot, kind)
        )
      `);
      // Databases created before the per-recorder dedup key (#32) carry a
      // (date_utc, hour_slot, kind) primary key, which blocks a reminder
      // to a recorder assigned mid-hour. Widen it in place, once.
      await pool.query(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = 'reminder_sends_pkey'
              AND conrelid = 'reminder_sends'::regclass
              AND pg_get_constraintdef(oid) NOT LIKE '%recorder_uid%'
          ) THEN
            ALTER TABLE reminder_sends DROP CONSTRAINT reminder_sends_pkey;
            ALTER TABLE reminder_sends ADD PRIMARY KEY (date_utc, recorder_uid, hour_slot, kind);
          END IF;
        END $$
      `);
    })();
    try {
      await schemaReady;
      next();
    } catch {
      schemaReady = undefined;
      response.status(503).json({ error: 'Push storage is unavailable' });
    }
  });

  router.get('/public-key', (_request, response) => {
    const key = publicKey();
    if (!key) {
      response.status(503).json({ error: 'Web Push is not configured' });
      return;
    }
    response.json({ publicKey: key });
  });

  router.post('/subscriptions', ...authGuard, async (request, response) => {
    const subscription = request.body as Partial<SavedSubscription> | undefined;
    const endpoint = subscription?.endpoint;
    const keys = subscription?.keys;
    if (
      typeof endpoint !== 'string' ||
      !endpoint.startsWith('https://') ||
      !keys ||
      typeof keys.p256dh !== 'string' ||
      typeof keys.auth !== 'string' ||
      typeof subscription.proofPublicKey !== 'string'
    ) {
      response.status(400).json({ error: 'A valid Web Push subscription is required' });
      return;
    }

    try {
      await pool.query(
        `INSERT INTO push_subscriptions (endpoint, subscription, proof_public_key, owner_uid)
         VALUES ($1, $2::jsonb, $3, $4)
         ON CONFLICT (endpoint) DO UPDATE SET subscription = EXCLUDED.subscription,
           proof_public_key = EXCLUDED.proof_public_key, owner_uid = EXCLUDED.owner_uid`,
        [endpoint, JSON.stringify({ endpoint, expirationTime: subscription.expirationTime, keys }), subscription.proofPublicKey, request.authUser?.uid ?? null],
      );
      response.status(201).json({ saved: true });
    } catch {
      response.status(503).json({ error: 'Could not save the push subscription' });
    }
  });

  router.get('/subscriptions', ...authGuard, async (request, response) => {
    try {
      const result = await pool.query<{ endpoint: string; background_opt_in: boolean }>(
        'SELECT endpoint, background_opt_in FROM push_subscriptions WHERE owner_uid = $1',
        [request.authUser!.uid],
      );
      response.json({
        subscriptions: result.rows.map(row => ({ endpoint: row.endpoint, backgroundOptIn: row.background_opt_in === true })),
      });
    } catch {
      response.status(503).json({ error: 'Could not load push subscriptions' });
    }
  });

  // Per-device background opt-in (#33). The owner flips only their own
  // subscription; the flag is preserved across subscription refreshes.
  router.post('/subscriptions/background-opt-in', ...authGuard, async (request, response) => {
    const body = request.body as { endpoint?: unknown; optIn?: unknown } | undefined;
    if (typeof body?.endpoint !== 'string' || typeof body.optIn !== 'boolean') {
      response.status(400).json({ error: 'A subscription endpoint and opt-in choice are required' });
      return;
    }
    try {
      const updated = await pool.query(
        `UPDATE push_subscriptions SET background_opt_in = $3
         WHERE endpoint = $1 AND owner_uid = $2 RETURNING endpoint`,
        [body.endpoint, request.authUser!.uid, body.optIn],
      );
      if (!updated.rowCount) {
        response.status(404).json({ error: 'This device has no push subscription yet' });
        return;
      }
      response.json({ saved: true, backgroundOptIn: body.optIn });
    } catch {
      response.status(503).json({ error: 'Could not save the background opt-in' });
    }
  });

  router.post('/sample', async (request, response) => {
    const endpoint = (request.body as { endpoint?: unknown } | undefined)?.endpoint;
    if (typeof endpoint !== 'string') {
      response.status(400).json({ error: 'A push subscription endpoint is required' });
      return;
    }
    try {
      const result = await pool.query<{ proof_public_key: string | null }>(
        'SELECT proof_public_key FROM push_subscriptions WHERE endpoint = $1', [endpoint],
      );
      const encodedKey = result.rows[0]?.proof_public_key;
      if (!encodedKey) {
        response.status(404).json({ error: 'No background proof key is registered for this device' });
        return;
      }
      const publicKeyBytes = Buffer.from(encodedKey.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
      const ciphertext = publicEncrypt({ key: createPublicKey({ key: publicKeyBytes, format: 'der', type: 'spki' }), padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
        Buffer.from(JSON.stringify({ sampleCount: 50 })));
      response.json({ ciphertext: ciphertext.toString('base64url') });
    } catch {
      response.status(502).json({ error: 'Could not create the encrypted proof sample' });
    }
  });

  // #33 background check bundle: the opted-in manager device's service
  // worker presents its subscription endpoint as the capability and
  // receives the session's opaque envelope to decrypt locally. The server
  // copies ciphertext/wraps verbatim and never reads values; serving the
  // padded blob to a non-opted-in or non-manager device is refused.
  router.post('/background-bundle', async (request, response) => {
    const body = request.body as { endpoint?: unknown; sessionId?: unknown } | undefined;
    if (typeof body?.endpoint !== 'string' || typeof body?.sessionId !== 'string' || !UUID_PATTERN.test(body.sessionId)) {
      response.status(400).json({ error: 'A subscription endpoint and session ID are required' });
      return;
    }
    try {
      const subscription = await pool.query<{ owner_uid: string | null; background_opt_in: boolean }>(
        'SELECT owner_uid, background_opt_in FROM push_subscriptions WHERE endpoint = $1', [body.endpoint],
      );
      const ownerUid = subscription.rows[0]?.owner_uid;
      if (!subscription.rows[0]?.background_opt_in || !ownerUid) {
        response.status(403).json({ error: 'Background checks are not opted in on this device' });
        return;
      }
      const owner = await pool.query<{ role: string; active: boolean }>(
        'SELECT role, active FROM app_users WHERE firebase_uid = $1', [ownerUid],
      );
      if (owner.rows[0]?.role !== 'manager' || owner.rows[0]?.active !== true) {
        response.status(403).json({ error: 'Background checks are available on opted-in manager devices' });
        return;
      }
      const session = await pool.query<{
        iv: string | null; ciphertext: string | null; wrapped_key: string | null;
        envelope_version: number | null; key_wraps: unknown; snapshot_version: number;
      }>(
        'SELECT iv, ciphertext, wrapped_key, envelope_version, key_wraps, snapshot_version FROM sessions WHERE id = $1',
        [body.sessionId],
      );
      const row = session.rows[0];
      if (!row?.ciphertext || !row.iv) {
        response.status(404).json({ error: 'No uploaded session snapshot is available yet' });
        return;
      }
      const wraps = typeof row.key_wraps === 'string'
        ? JSON.parse(row.key_wraps) as unknown[]
        : (Array.isArray(row.key_wraps) ? row.key_wraps : []);
      const envelope = row.envelope_version === 2 || wraps.length > 0
        ? { version: 2, iv: row.iv, ciphertext: row.ciphertext, wraps }
        : { version: 1, iv: row.iv, ciphertext: row.ciphertext, wrappedKey: row.wrapped_key };
      response.set('Cache-Control', 'no-store').json({
        sessionId: body.sessionId,
        snapshotVersion: row.snapshot_version,
        envelope,
      });
    } catch {
      response.status(502).json({ error: 'Could not load the session for the background check' });
    }
  });

  // Daily assignment (#32): the manager names one recorder per UTC date.
  // No assignment means no reminders; there are no store hours to consult.
  router.put('/assignments', ...managerGuard, async (request, response) => {
    const body = request.body as { date?: unknown; recorderUid?: unknown } | undefined;
    if (!isValidUtcDate(body?.date)) {
      response.status(400).json({ error: 'A date in YYYY-MM-DD format is required' });
      return;
    }
    const dateUtc = body.date;
    if (body.recorderUid === null) {
      try {
        await pool.query('DELETE FROM daily_assignments WHERE date_utc = $1', [dateUtc]);
        response.json({ saved: true, cleared: true, assignment: null });
      } catch {
        response.status(503).json({ error: 'Could not clear the daily assignment' });
      }
      return;
    }
    if (typeof body.recorderUid !== 'string' || !body.recorderUid) {
      response.status(400).json({ error: 'A recorder account is required' });
      return;
    }
    try {
      const recorder = await pool.query(
        "SELECT firebase_uid FROM app_users WHERE firebase_uid = $1 AND role = 'recorder' AND active = TRUE",
        [body.recorderUid],
      );
      if (!recorder.rowCount) {
        response.status(400).json({ error: 'That account is not an active recorder' });
        return;
      }
      await pool.query(
        `INSERT INTO daily_assignments (date_utc, recorder_uid, assigned_by)
         VALUES ($1, $2, $3)
         ON CONFLICT (date_utc) DO UPDATE SET recorder_uid = EXCLUDED.recorder_uid,
           assigned_by = EXCLUDED.assigned_by, updated_at = NOW()`,
        [dateUtc, body.recorderUid, request.authUser?.uid ?? null],
      );
      response.json({ saved: true, assignment: { date: dateUtc, recorderUid: body.recorderUid } });
    } catch {
      response.status(503).json({ error: 'Could not save the daily assignment' });
    }
  });

  router.get('/assignments', ...authGuard, async (request, response) => {
    const dateParam = request.query.date;
    const dateUtc = Array.isArray(dateParam) ? dateParam[0] : dateParam;
    if (!isValidUtcDate(dateUtc)) {
      response.status(400).json({ error: 'A date in YYYY-MM-DD format is required' });
      return;
    }
    try {
      const result = await pool.query<{ recorder_uid: string }>(
        'SELECT recorder_uid FROM daily_assignments WHERE date_utc = $1', [dateUtc],
      );
      const recorderUid = result.rows[0]?.recorder_uid ?? null;
      const visible = recorderUid !== null &&
        (request.authUser?.role === 'manager' || request.authUser?.uid === recorderUid);
      response.json({ assignment: visible ? { date: dateUtc, recorderUid } : null });
    } catch {
      response.status(503).json({ error: 'Could not load the daily assignment' });
    }
  });

  // Reminder sweep tick (Vercel Schedule; see vercel.json). CRON_SECRET
  // gated like the session-finalize sweep; fails closed when unset.
  const handleReminderSweep: RequestHandler = async (request, response) => {
    if (!process.env.CRON_SECRET) {
      response.status(503).json({ error: 'Cron secret is not configured' });
      return;
    }
    if (!cronAuthorized(request)) {
      response.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const nowDate = now();
    try {
      const summary = await runReminderSweep(pool, nowDate, deps);
      response.set('Cache-Control', 'no-store').json({ ok: true, ...summary, at: nowDate.toISOString() });
    } catch {
      response.status(503).json({ error: 'Reminder sweep failed' });
    }
  };
  router.get('/reminders/sweep', handleReminderSweep);
  router.post('/reminders/sweep', handleReminderSweep);

  router.post('/test', async (request, response) => {
    if (!hasTestToken(request.get('x-push-test-token'))) {
      response.status(401).json({ error: 'A valid push test token is required' });
      return;
    }
    if (!configureWebPush()) {
      response.status(503).json({ error: 'Web Push is not configured' });
      return;
    }

    const body = request.body as PushBody | undefined;
    const payload = JSON.stringify({
      event: 'test',
      title: typeof body?.title === 'string' ? body.title.slice(0, 80) : 'TempLog test',
      body: typeof body?.body === 'string' ? body.body.slice(0, 180) : 'Push received while the app is closed.',
      url: typeof body?.url === 'string' && body.url.startsWith('/') ? body.url : '/',
    });

    try {
      const subscriptions = await pool.query<SubscriptionRow>(
        'SELECT endpoint, subscription FROM push_subscriptions',
      );
      if (subscriptions.rowCount === 0) {
        response.status(409).json({ error: 'No device is subscribed yet' });
        return;
      }
      const delivered = await sendToSubscriptions(pool, subscriptions.rows, payload, defaultSendPush);
      response.json({ sent: delivered.sent, total: delivered.total });
    } catch {
      response.status(502).json({ error: 'The push service could not deliver the test notification' });
    }
  });

  return router;
}
