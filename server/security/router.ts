import { Router } from 'express';
import type { Pool } from 'pg';
import type { RequestHandler } from 'express';
import {
  DeviceRegistrationError,
  ensureDeviceRegistrationSchema,
  isValidDeviceId,
  listDeviceRegistrations,
  registerDevice,
  revokeDeviceRegistration,
  effectiveStatus,
} from '../device-registrations.js';
import {
  ensureSecurityEventSchema,
  listSecurityEvents,
  purgeRoutineSecurityEvents,
} from '../security-events.js';
import { approxLocationFromHeaders, clientIpFromHeaders, type MailProvider } from '../mail.js';

export type SecurityRouterOptions = {
  mail: MailProvider;
  now?: () => Date;
  appBaseUrl?: string;
};

export function createSecurityRouter(
  pool: Pool,
  requireManager: RequestHandler,
  options: SecurityRouterOptions,
): Router {
  const router = Router();
  const now = options.now ?? (() => new Date());
  const appBaseUrl = (options.appBaseUrl ?? process.env.APP_BASE_URL ?? '').replace(/\/$/, '');
  const reviewUrl = `${appBaseUrl}/#security-activity`;

  let schemaReady: Promise<unknown> | undefined;
  const ensureSchema: RequestHandler = async (_request, response, next) => {
    schemaReady ??= (async () => {
      await ensureDeviceRegistrationSchema(pool);
      await ensureSecurityEventSchema(pool);
    })();
    try { await schemaReady; next(); }
    catch { schemaReady = undefined; response.status(503).json({ error: 'Device registration storage is unavailable' }); }
  };

  router.post('/devices/register', requireManager, ensureSchema, async (request, response) => {
    const body = request.body as { deviceId?: unknown } | undefined;
    if (!isValidDeviceId(body?.deviceId)) {
      response.status(400).json({ error: 'A valid device ID is required' });
      return;
    }
    try {
      const result = await registerDevice(pool, request.authUser!, {
        deviceId: body.deviceId,
        userAgent: request.get('user-agent') ?? null,
        ipAddress: clientIpFromHeaders(request.headers),
        approxLocation: approxLocationFromHeaders(request.headers),
      }, { mail: options.mail, now: now(), reviewUrl });
      response.status(result.created ? 201 : 200).set('Cache-Control', 'no-store').json({
        registration: result.registration,
        created: result.created,
        emailNotification: result.email?.status ?? null,
      });
    } catch (error) {
      if (error instanceof DeviceRegistrationError && error.code === 'sms-required') {
        response.status(403).json({ error: error.message, code: 'sms-required' });
        return;
      }
      if (error instanceof DeviceRegistrationError && error.code === 'device-revoked') {
        response.status(403).json({ error: error.message, code: 'device-revoked' });
        return;
      }
      response.status(503).json({ error: 'Could not register this device' });
    }
  });

  router.get('/devices', requireManager, ensureSchema, async (_request, response) => {
    try {
      const at = now();
      const registrations = await listDeviceRegistrations(pool, at);
      response.set('Cache-Control', 'no-store').json({
        registrations,
        activeRegistrations: registrations.filter((r) => effectiveStatus(r, at) === 'active'),
        historicalRegistrations: registrations.filter((r) => effectiveStatus(r, at) !== 'active'),
      });
    } catch { response.status(503).json({ error: 'Could not load device registrations' }); }
  });

  router.post('/devices/:id/revoke', requireManager, ensureSchema, async (request, response) => {
    const id = Array.isArray(request.params.id) ? request.params.id[0] : request.params.id;
    if (typeof id !== 'string' || !id) {
      response.status(400).json({ error: 'A registration ID is required' });
      return;
    }
    try {
      const registration = await revokeDeviceRegistration(pool, request.authUser!, id, now());
      response.set('Cache-Control', 'no-store').json({ registration });
    } catch (error) {
      if (error instanceof DeviceRegistrationError && error.code === 'not-found') {
        response.status(404).json({ error: error.message });
        return;
      }
      if (error instanceof DeviceRegistrationError && error.code === 'not-active') {
        response.status(409).json({ error: error.message });
        return;
      }
      response.status(503).json({ error: 'Could not revoke this device registration' });
    }
  });

  router.get('/security-events', requireManager, ensureSchema, async (request, response) => {
    try {
      // Listing is a purge opportunity for the 90-day routine retention rule;
      // significant events are never deleted by purgeRoutineSecurityEvents.
      await purgeRoutineSecurityEvents(pool, now());
      const limitRaw = Number(request.query.limit ?? 100);
      const events = await listSecurityEvents(pool, Number.isFinite(limitRaw) ? limitRaw : 100);
      response.set('Cache-Control', 'no-store').json({ events });
    } catch { response.status(503).json({ error: 'Could not load security activity' }); }
  });

  return router;
}
