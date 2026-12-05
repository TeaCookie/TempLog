import { constants, createPublicKey, publicEncrypt, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import type { Pool } from 'pg';
import webpush from 'web-push';

type PushSubscription = {
  endpoint: string;
  expirationTime?: number | null;
  keys: { p256dh: string; auth: string };
};

type SavedSubscription = PushSubscription & { proofPublicKey?: string };

type PushBody = { title?: string; body?: string; url?: string };

function publicKey(): string | undefined {
  return process.env.VAPID_PUBLIC_KEY;
}

function configureWebPush(): boolean {
  const subject = process.env.VAPID_SUBJECT;
  const publicKey = process.env.VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  if (!subject || !publicKey || !privateKey) return false;

  webpush.setVapidDetails(subject, publicKey, privateKey);
  return true;
}

function hasTestToken(requestToken: string | undefined): boolean {
  const configuredToken = process.env.PUSH_TEST_TOKEN;
  if (!configuredToken || !requestToken) return false;
  const expected = Buffer.from(configuredToken);
  const provided = Buffer.from(requestToken);
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

export function createPushRouter(pool: Pool): Router {
  const router = Router();
  let schemaReady: Promise<unknown> | undefined;

  router.use(async (_request, response, next) => {
    schemaReady ??= pool.query(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        endpoint TEXT PRIMARY KEY,
        subscription JSONB NOT NULL,
        proof_public_key TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `).then(() => pool.query(
      'ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS proof_public_key TEXT',
    ));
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

  router.post('/subscriptions', async (request, response) => {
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
        `INSERT INTO push_subscriptions (endpoint, subscription, proof_public_key)
         VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (endpoint) DO UPDATE SET subscription = EXCLUDED.subscription, proof_public_key = EXCLUDED.proof_public_key`,
        [endpoint, JSON.stringify({ endpoint, expirationTime: subscription.expirationTime, keys }), subscription.proofPublicKey],
      );
      response.status(201).json({ saved: true });
    } catch {
      response.status(503).json({ error: 'Could not save the push subscription' });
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
      const publicKey = Buffer.from(encodedKey.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
      const ciphertext = publicEncrypt({ key: createPublicKey({ key: publicKey, format: 'der', type: 'spki' }), padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
        Buffer.from(JSON.stringify({ sampleCount: 50 })));
      response.json({ ciphertext: ciphertext.toString('base64url') });
    } catch {
      response.status(502).json({ error: 'Could not create the encrypted proof sample' });
    }
  });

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
      title: typeof body?.title === 'string' ? body.title.slice(0, 80) : 'TempLog test',
      body: typeof body?.body === 'string' ? body.body.slice(0, 180) : 'Push received while the app is closed.',
      url: typeof body?.url === 'string' && body.url.startsWith('/') ? body.url : '/',
    });

    try {
      const subscriptions = await pool.query<{ endpoint: string; subscription: PushSubscription }>(
        'SELECT endpoint, subscription FROM push_subscriptions',
      );
      if (subscriptions.rowCount === 0) {
        response.status(409).json({ error: 'No device is subscribed yet' });
        return;
      }

      const outcomes = await Promise.all(subscriptions.rows.map(async (row) => {
        try {
          await webpush.sendNotification(row.subscription, payload, { TTL: 60 });
          return { endpoint: row.endpoint, sent: true };
        } catch (error) {
          const statusCode = (error as { statusCode?: number }).statusCode;
          if (statusCode === 404 || statusCode === 410) {
            await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [row.endpoint]);
          }
          return { endpoint: row.endpoint, sent: false };
        }
      }));

      response.json({ sent: outcomes.filter((outcome) => outcome.sent).length, total: outcomes.length });
    } catch {
      response.status(502).json({ error: 'The push service could not deliver the test notification' });
    }
  });

  return router;
}
