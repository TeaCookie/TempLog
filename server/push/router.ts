import { constants, createPublicKey, publicEncrypt, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import type { Pool } from 'pg';
import type { RequestHandler } from 'express';
import webpush from 'web-push';

/**
 * Web Push subscriptions and the new-upload alert (#33), on the closed
 * #4/#5 proof infra.
 *
 * Event seam (payload `event` field, kept distinct):
 * - `new-upload`: a session's first encrypted snapshot arrived. Sent only
 *   to manager devices. The server payload is generic ("A new session
 *   arrived.") and carries no reading values; the server never reads
 *   values. An opted-in manager device may upgrade the notice locally
 *   with its background-decryption material (see
 *   src/push/background-decryption.ts); without opt-in the notice stays
 *   generic.
 * - `test`: the legacy #5 closed-app proof path (PUSH_TEST_TOKEN gated).
 *   Pushes with no `event` field keep that proof behavior in the worker.
 *
 * Subscriptions are bound to the authenticated account that created them
 * (`owner_uid`) when the router is given an auth guard, which is what
 * makes manager-only targeting possible. `background_opt_in` is per
 * device and defaults off.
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
  now?: () => Date;
  sendPush?: PushSend;
};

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

export function buildNewUploadPayload(sessionId: string): Record<string, unknown> {
  return {
    event: 'new-upload',
    sessionId,
    title: 'TempLog',
    body: 'A new session arrived.',
    url: '/',
  };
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

export function createPushRouter(pool: Pool, deps: PushRouterDeps = {}): Router {
  const router = Router();
  const authGuard: RequestHandler[] = deps.requireUser ? [deps.requireUser] : [];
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
      const result = await pool.query(
        'UPDATE push_subscriptions SET background_opt_in = $1 WHERE endpoint = $2 AND owner_uid = $3',
        [body.optIn, body.endpoint, request.authUser!.uid],
      );
      if (!result.rowCount) {
        response.status(404).json({ error: 'No push subscription is registered for this device' });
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
        'SELECT owner_uid, background_opt_in FROM push_subscriptions WHERE endpoint = $1',
        [body.endpoint],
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
      response.status(503).json({ error: 'Could not load the session for background checks' });
    }
  });

  router.post('/test', async (request, response) => {
    if (!hasTestToken(request.get('x-push-test-token'))) {
      response.status(401).json({ error: 'A valid push test token is required' });
      return;
    }
    const send = resolvePushSend(deps);
    if (!send) {
      response.status(503).json({ error: 'Web Push is not configured' });
      return;
    }

    const body = request.body as PushBody | undefined;
    const payload = JSON.stringify({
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

      const delivered = await sendToSubscriptions(pool, subscriptions.rows, payload, send);
      response.json(delivered);
    } catch {
      response.status(502).json({ error: 'The push service could not deliver the test notification' });
    }
  });

  return router;
}
