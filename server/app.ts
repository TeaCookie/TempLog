import express from 'express';
import pg from 'pg';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { createPushRouter, notifyManagerNewUpload, type PushSend } from './push/router.js';
import { createReadingsRouter } from './readings/router.js';
import { createLayoutsRouter } from './layouts/router.js';
import { createSessionsRouter, runSessionSweep } from './sessions/router.js';
import { createSecurityRouter } from './security/router.js';
import { createAuthService, type AuthService, type AuthUser, type UserRole } from './auth.js';
import { createMailProviderFromEnv, type MailProvider } from './mail.js';
import { ensureSecurityEventSchema, recordSecurityEvent, type SecurityEventInput } from './security-events.js';
import {
  IdentityServiceError,
  getLatestKeyResetForUser,
  requestManagerKeyReset,
  retireManagerIdentityForUser,
  type ManagerKeyResetRecord,
} from './manager-identities.js';

const { Pool } = pg;
export const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let fixedTime: Date | undefined;
const clock = { now: () => new Date(fixedTime ?? Date.now()), set: (value: string) => { fixedTime = new Date(value); } };
declare global { namespace Express { interface Request { authUser?: AuthUser } } }
function bearerToken(request: Request): string | undefined {
  const value = request.get('authorization');
  if (!value?.startsWith('Bearer ')) return undefined;
  return value.slice(7).trim() || undefined;
}
function ensureRoleSchema(database: pg.Pool) {
  let ready: Promise<unknown> | undefined;
  return async (_request: Request, response: Response, next: NextFunction) => {
    ready ??= database.query(`
      CREATE TABLE IF NOT EXISTS app_users (
        firebase_uid TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('manager', 'recorder')),
        active BOOLEAN NOT NULL DEFAULT TRUE,
        is_owner BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `).then(async () => {
      await database.query('ALTER TABLE app_users ADD COLUMN IF NOT EXISTS is_owner BOOLEAN NOT NULL DEFAULT FALSE');
      await database.query('ALTER TABLE app_users ADD COLUMN IF NOT EXISTS active_recorder_auth_time BIGINT');
      await database.query('CREATE UNIQUE INDEX IF NOT EXISTS app_users_single_owner_uidx ON app_users (is_owner) WHERE is_owner');
    });
    try { await ready; next(); }
    catch { ready = undefined; response.status(503).json({ error: 'Authorization storage is unavailable' }); }
  };
}
export type RequireUserOptions = {
  // The login-event endpoint itself must accept a takeover sign-in before it
  // records the new active stamp, so it opts out of the stamp check.
  enforceActiveRecorderSession?: boolean;
};

/**
 * Single active recorder device session (#67): the stamp recorded at the
 * latest recorder sign-in is the SMS `auth_time` of that sign-in (stable
 * across Firebase ID-token refreshes, unlike the token string). Every
 * recorder request re-checks it server-side, so a new recorder sign-in on
 * another device revokes the prior device session (401). Managers are
 * exempt. A NULL stamp (signed in before this column existed) is allowed
 * until the next sign-in records one.
 */
export function requireUser(auth: AuthService, database: pg.Pool, options: RequireUserOptions = {}): RequestHandler {
  const enforceActiveRecorderSession = options.enforceActiveRecorderSession ?? true;
  const schema = ensureRoleSchema(database);
  return async (request, response, next) => {
    await schema(request, response, async error => {
      if (error) return next(error);
      const token = bearerToken(request);
      if (!token) { response.status(401).json({ error: 'Sign-in is required' }); return; }
      const identity = await auth.verify(token);
      if (!identity) { response.status(401).json({ error: 'Your sign-in has expired or is invalid' }); return; }
      try {
        const result = await database.query<{ role: UserRole; is_owner?: boolean; active_recorder_auth_time?: number | string | null }>(
          'SELECT role, is_owner, active_recorder_auth_time FROM app_users WHERE firebase_uid = $1 AND active = TRUE', [identity.uid],
        );
        const role = result.rows[0]?.role;
        if (!role) { response.status(403).json({ error: 'This account has no active TempLog role' }); return; }
        if (enforceActiveRecorderSession && role === 'recorder' && typeof identity.smsAuthTime === 'number') {
          const stamp = result.rows[0]?.active_recorder_auth_time;
          if (stamp !== undefined && stamp !== null && Number(stamp) !== identity.smsAuthTime) {
            response.status(401).json({ error: 'Your sign-in has expired or is invalid' });
            return;
          }
        }
        request.authUser = { ...identity, role, isOwner: result.rows[0]?.is_owner === true };
        next();
      } catch { response.status(503).json({ error: 'Authorization storage is unavailable' }); }
    });
  };
}

async function recordActiveRecorderSignIn(database: pg.Pool, uid: string, smsAuthTime: number): Promise<void> {
  await database.query(
    'UPDATE app_users SET active_recorder_auth_time = $2 WHERE firebase_uid = $1 AND role = \'recorder\'',
    [uid, smsAuthTime],
  );
}
export function requireRole(auth: AuthService, database: pg.Pool, role: UserRole): RequestHandler {
  const authenticated = requireUser(auth, database);
  return (request, response, next) => authenticated(request, response, error => {
    if (error) return next(error);
    if (!request.authUser) return;
    if (request.authUser.role !== role) {
      response.status(403).json({ error: role === 'manager' ? 'Manager access is required' : 'Recorder access is required' });
      return;
    }
    next();
  });
}
export function requireManager(auth: AuthService, database: pg.Pool): RequestHandler {
  const authenticated = requireUser(auth, database);
  return (request, response, next) => authenticated(request, response, error => {
    if (error) return next(error);
    if (request.authUser?.role !== 'manager') { response.status(403).json({ error: 'Manager access is required' }); return; }
    next();
  });
}
export type CreateAppOptions = {
  mailProvider?: MailProvider;
  now?: () => Date;
  // Web Push sender override (tests); defaults to VAPID web-push delivery.
  pushSend?: PushSend;
};

export function createApp(auth: AuthService, database: pg.Pool = pool, options: CreateAppOptions = {}) {
  const app = express();
  const now = options.now ?? (() => clock.now());
  const mailProvider = options.mailProvider ?? createMailProviderFromEnv();
  let securitySchemaReady: Promise<void> | undefined;
  const recordEvent = async (event: SecurityEventInput): Promise<void> => {
    securitySchemaReady ??= ensureSecurityEventSchema(database).catch((error) => { securitySchemaReady = undefined; throw error; });
    await securitySchemaReady;
    await recordSecurityEvent(database, event);
  };
  // Security-event recording must never break the request it describes; a
  // storage failure is reported on the server log, not silently swallowed.
  const recordEventBestEffort = async (event: SecurityEventInput): Promise<void> => {
    try { await recordEvent(event); }
    catch { console.error(`Failed to record security event ${event.action}`); }
  };
  const requireAuthenticatedUser = requireUser(auth, database);
  const requireSignInEventUser = requireUser(auth, database, { enforceActiveRecorderSession: false });
  const requireManagerUser = requireManager(auth, database);
  // Bulk-revert requests (/api/sessions/bulk-revert, #31) carry one
  // fixed-size ~90 KB encrypted envelope per replacement; the default
  // 100 KB JSON limit would reject every multi-session bulk revert before
  // routing. Handlers still enforce their exact field sizes.
  app.use(express.json({ limit: '16mb' }));
  app.use(ensureRoleSchema(database));
  const pushDeps = {
    requireUser: requireAuthenticatedUser,
    requireManager: requireManagerUser,
    now,
    sendPush: options.pushSend,
    runSessionSweep: (nowDate: Date) => runSessionSweep(database, nowDate),
  };
  app.use('/api/push', createPushRouter(database, pushDeps));
  app.use('/api/readings', createReadingsRouter(database, requireManagerUser, requireAuthenticatedUser, async (actor, outcome) => {
    await recordEvent({ actorUid: actor.uid, actorEmail: actor.email, targetUid: actor.uid, action: 'envelope.fetch', outcome });
  }));
  const sessionsRouter = createSessionsRouter(database, requireManagerUser, requireRole(auth, database, 'recorder'), () => clock.now(), {
    // #184: live-session start/drive accepts managers (owner included —
    // the owner carries the manager role) and recorders. requireUser already
    // restricts callers to active manager/recorder accounts; recorder-only
    // routes inside the sessions router keep their own guards.
    requireManagerOrRecorder: requireAuthenticatedUser,
    onSessionArrival: async (sessionId) => { await notifyManagerNewUpload(database, sessionId, pushDeps); },
    recordAuditEvent: recordEventBestEffort,
  });
  app.use('/api/sessions', sessionsRouter);
  // Encrypted layout versions (#168 sections + unit types in one
  // document): manager-only at both mounts; recorder tokens are
  // rejected and layout plaintext never leaves manager browsers. The
  // old singleton /api/unit-types-config store is retired with the
  // door layouts it belonged to — no production data depended on it.
  const layoutsRouter = createLayoutsRouter(database, requireManagerUser);
  app.use('/api/layouts', layoutsRouter);
  app.use('/api/readings/layouts', layoutsRouter);
  // Frozen #76 contract mount used by the #67 client.
  app.use('/api/readings/sessions', sessionsRouter);
  app.use('/api', createSecurityRouter(database, requireManagerUser, { mail: mailProvider, now }));
  app.post('/api/auth/login', async (request, response) => {
    if (!auth.signIn) { response.status(404).json({ error: 'Use Firebase Auth to sign in' }); return; }
    const body = request.body as { email?: unknown; password?: unknown } | undefined;
    if (typeof body?.email !== 'string' || typeof body.password !== 'string') { response.status(400).json({ error: 'Email and password are required' }); return; }
    let result: Awaited<ReturnType<NonNullable<AuthService['signIn']>>>;
    try {
      result = await auth.signIn(body.email, body.password);
    } catch {
      await recordEventBestEffort({
        actorUid: null, actorEmail: body.email.trim().toLowerCase(), targetUid: null,
        action: 'login.failure', outcome: 'failure',
      });
      response.status(401).json({ error: 'Invalid email or password' });
      return;
    }
    if (auth.provider === 'fake' && result.user.role) {
      await database.query(`INSERT INTO app_users (firebase_uid, email, role, active) VALUES ($1,$2,$3,TRUE)
        ON CONFLICT (firebase_uid) DO UPDATE SET email=EXCLUDED.email, role=EXCLUDED.role, active=TRUE, updated_at=NOW()`,
        [result.user.uid, result.user.email, result.user.role]);
      // A new recorder sign-in becomes the single active recorder session.
      if (result.user.role === 'recorder' && typeof result.user.smsAuthTime === 'number') {
        await recordActiveRecorderSignIn(database, result.user.uid, result.user.smsAuthTime);
      }
    }
    await recordEventBestEffort({
      actorUid: result.user.uid, actorEmail: result.user.email,
      targetUid: result.user.uid, action: 'login.success', outcome: 'success',
    });
    response.set('Cache-Control', 'no-store').json(result);
  });
  app.get('/api/auth/me', requireAuthenticatedUser, (request, response) => response.set('Cache-Control', 'no-store').json({ user: request.authUser }));
  // No enrollment-role endpoint (#134): the client routes first-factor
  // sign-ins from the role custom claim in its own ID token (set at
  // recorder creation / manager provisioning), falling back to asking
  // the user. The server never reveals an account's role pre-SMS.
  // Firebase sign-in completes client-side, so the client reports a verified
  // login here; the server derives the actor from the token, never the body.
  app.post('/api/auth/login-event', requireSignInEventUser, async (request, response) => {
    // Client-side (Firebase) sign-in completed: record the new active
    // recorder session stamp so the prior device session is revoked on its
    // next request. Managers are exempt (recorded nowhere, checked nowhere).
    const user = request.authUser!;
    if (user.role === 'recorder' && typeof user.smsAuthTime === 'number') {
      try {
        await recordActiveRecorderSignIn(database, user.uid, user.smsAuthTime);
      } catch {
        response.status(503).json({ error: 'Could not record the sign-in' });
        return;
      }
    }
    await recordEventBestEffort({
      actorUid: user.uid, actorEmail: user.email,
      targetUid: user.uid, action: 'login.success', outcome: 'success',
    });
    response.status(204).end();
  });
  app.post('/api/auth/logout-event', requireSignInEventUser, async (request, response) => {
    // Client-side sign-out completed: end the active recorder session so
    // hourly reminders (#32) stop and the old token is rejected, instead
    // of running on until the 16-hour expiry. The clear is conditional on
    // the caller's own SMS stamp, so a superseded device signing out
    // cannot end a newer device's session. The cleared value is 0, not
    // NULL: requireUser grandfathers NULL (pre-column sign-ins) but
    // rejects a stamp that no longer matches the token, and 0 is in the
    // past for the reminder sweep's 16-hour check. Managers hold no
    // stamp, so for them this only records the event.
    const user = request.authUser!;
    if (user.role === 'recorder' && typeof user.smsAuthTime === 'number') {
      try {
        await database.query(
          'UPDATE app_users SET active_recorder_auth_time = $2 WHERE firebase_uid = $1 AND role = \'recorder\' AND active_recorder_auth_time = $3',
          [user.uid, 0, user.smsAuthTime],
        );
      } catch {
        response.status(503).json({ error: 'Could not end the sign-in session' });
        return;
      }
    }
    await recordEventBestEffort({
      actorUid: user.uid, actorEmail: user.email,
      targetUid: user.uid, action: 'logout.success', outcome: 'success',
    });
    response.status(204).end();
  });
  app.get('/api/recorders', requireManagerUser, async (_request, response) => {
    try {
      const result = await database.query<{ firebase_uid: string; email: string }>(
        "SELECT firebase_uid, email FROM app_users WHERE role = 'recorder' AND active = TRUE ORDER BY email",
      );
      response.json({ recorders: result.rows.map(row => ({ uid: row.firebase_uid, email: row.email })) });
    } catch { response.status(503).json({ error: 'Could not load recorder accounts' }); }
  });
  app.post('/api/recorders', requireManagerUser, async (request, response) => {
    if (!auth.createRecorder) { response.status(501).json({ error: 'Recorder account creation is not available' }); return; }
    const body = request.body as { email?: unknown; password?: unknown; phoneNumber?: unknown } | undefined;
    // Phone is optional (#137-style): the recorder supplies and proves
    // their own number at SMS enrollment on their own device — a phone
    // entered here was never stored (the Firebase provider ignores it)
    // and inline onboarding on the manager's device cannot finish,
    // because the recorder's session key lives on the recorder's device.
    // A phone sent by older clients is still format-checked.
    const phoneNumber = typeof body?.phoneNumber === 'string' ? body.phoneNumber.trim() : '';
    if (typeof body?.email !== 'string' || !/^\S+@\S+\.\S+$/.test(body.email.trim()) ||
      typeof body.password !== 'string' || body.password.length < 6 ||
      (body?.phoneNumber !== undefined && body?.phoneNumber !== null &&
        (typeof body.phoneNumber !== 'string' || !/^\+[1-9]\d{7,14}$/.test(phoneNumber)))) {
      response.status(400).json({ error: 'Enter a valid email and a password of at least 6 characters' }); return;
    }
    try {
      const result = await auth.createRecorder(body.email, body.password, phoneNumber);
      try {
        await database.query(`INSERT INTO app_users (firebase_uid,email,role,active) VALUES ($1,$2,'recorder',TRUE)`,
          [result.user.uid, result.user.email]);
      } catch (error) { await auth.deleteRecorder?.(result.user.uid).catch(() => undefined); throw error; }
      response.set('Cache-Control', 'no-store').status(201).json(result);
    } catch (error) {
      const reason = (error as { reason?: string }).reason;
      if (reason === 'already-exists') { response.status(409).json({ error: 'An account already uses that email or phone number' }); return; }
      if (reason === 'invalid') { response.status(400).json({ error: 'Firebase rejected the account details' }); return; }
      response.status(500).json({ error: 'Could not create recorder account' });
    }
  });
  // Owner-creates-manager: only the designated owner may appoint new
  // managers from the UI (owner *bootstrapping* itself stays CLI-only).
  // The new manager finishes email + SMS enrollment at their own sign-in;
  // the role claim stamped at creation routes them to manager enrollment.
  app.post('/api/managers', requireManagerUser, async (request, response) => {
    if (!request.authUser?.isOwner) { response.status(403).json({ error: 'Only the designated owner can create manager accounts' }); return; }
    if (!auth.createManager) { response.status(501).json({ error: 'Manager account creation is not available' }); return; }
    const body = request.body as { email?: unknown; password?: unknown; phoneNumber?: unknown } | undefined;
    // Phone is optional (#137): the manager supplies and proves their own
    // number at SMS enrollment; validate its format only when sent.
    if (typeof body?.email !== 'string' || !/^\S+@\S+\.\S+$/.test(body.email.trim()) ||
      typeof body.password !== 'string' || body.password.length < 6 ||
      (body.phoneNumber !== undefined && (typeof body.phoneNumber !== 'string' || !/^\+[1-9]\d{7,14}$/.test(body.phoneNumber.trim())))) {
      response.status(400).json({ error: 'Enter a valid email and a password of at least 6 characters' }); return;
    }
    try {
      const result = await auth.createManager(body.email, body.password, typeof body.phoneNumber === 'string' ? body.phoneNumber.trim() : '');
      try {
        await database.query(`INSERT INTO app_users (firebase_uid,email,role,active) VALUES ($1,$2,'manager',TRUE)
          ON CONFLICT (firebase_uid) DO UPDATE SET email=EXCLUDED.email, role='manager', active=TRUE, updated_at=NOW()`,
          [result.user.uid, result.user.email]);
      } catch (error) { await (auth.deleteAccount ?? auth.deleteRecorder)?.(result.user.uid).catch(() => undefined); throw error; }
      await recordEventBestEffort({
        actorUid: request.authUser.uid, actorEmail: request.authUser.email,
        targetUid: result.user.uid, action: 'manager.onboarded', outcome: 'success',
      });
      response.set('Cache-Control', 'no-store').status(201).json(result);
    } catch (error) {
      const reason = (error as { reason?: string }).reason;
      if (reason === 'already-exists') { response.status(409).json({ error: 'An account already uses that email or phone number' }); return; }
      if (reason === 'invalid') { response.status(400).json({ error: 'Firebase rejected the account details' }); return; }
      response.status(500).json({ error: 'Could not create manager account' });
    }
  });
  // Account management (issue #144): one account list for managers and
  // above, with reversible disable/re-enable, permanent delete, and the
  // owner-only manager key reset. The permission matrix is enforced
  // server-side on every action: managers act on recorders only, the
  // owner also acts on managers, nobody acts on their own account, and
  // non-owner managers never act on the owner account. Disabling only
  // blocks sign-in (credentials, phone enrollment, crypto identity, and
  // signed-directory presence are preserved); deleting removes the auth
  // user and app_users row (retiring a manager identity) while retained
  // sessions stay attributed to the old UID.
  type AccountRow = { firebase_uid: string; email: string; role: UserRole; is_owner: boolean; active: boolean; created_at?: string | Date | null };
  const accountJson = (row: AccountRow) => ({
    uid: row.firebase_uid,
    email: row.email,
    role: row.role,
    isOwner: row.is_owner === true,
    active: row.active === true,
    // Extensible status (issue #144): pending-enrollment states attach
    // here later without reshaping the response.
    status: row.active === true ? 'active' : 'disabled',
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
  });
  const ACCOUNT_COLUMNS = 'firebase_uid, email, role, is_owner, active, created_at';
  const loadAccount = async (uid: string): Promise<AccountRow | null> => {
    const result = await database.query<AccountRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM app_users WHERE firebase_uid = $1`, [uid],
    );
    return result.rows[0] ?? null;
  };
  const accountParam = (request: Request): string =>
    Array.isArray(request.params.uid) ? request.params.uid[0] : request.params.uid;
  const authorizeAccountAction = (request: Request, target: AccountRow): { status: number; error: string } | null => {
    const actor = request.authUser!;
    if (actor.uid === target.firebase_uid) {
      return { status: 403, error: 'You cannot act on your own account' };
    }
    if (target.is_owner === true) {
      return { status: 403, error: 'The designated owner account cannot be modified' };
    }
    if (target.role === 'manager' && !actor.isOwner) {
      return { status: 403, error: 'Only the designated owner can manage manager accounts' };
    }
    return null;
  };
  const resetKeyJson = (reset: ManagerKeyResetRecord) => ({
    id: reset.id,
    firebaseUid: reset.firebaseUid,
    displacedManagerIdentityId: reset.displacedManagerIdentityId,
    status: reset.status,
    requestedBy: reset.requestedBy,
    rewrapOperationId: reset.rewrapOperationId,
    createdAt: reset.createdAt,
    completedAt: reset.completedAt,
  });
  app.get('/api/accounts', requireManagerUser, async (_request, response) => {
    try {
      const result = await database.query<AccountRow>(
        `SELECT ${ACCOUNT_COLUMNS} FROM app_users ORDER BY email ASC`,
      );
      response.set('Cache-Control', 'no-store').json({ accounts: result.rows.map(accountJson) });
    } catch { response.status(503).json({ error: 'Could not load accounts' }); }
  });
  const handleDisableAccount: RequestHandler = async (request, response) => {
    const uid = accountParam(request);
    try {
      const target = await loadAccount(uid);
      if (!target) { response.status(404).json({ error: 'Account not found' }); return; }
      const denied = authorizeAccountAction(request, target);
      if (denied) { response.status(denied.status).json({ error: denied.error }); return; }
      // Reversible disable (issue #144): deactivating the row rejects
      // every later request (including pending uploads) at requireUser,
      // clearing active_recorder_auth_time ends the active recorder
      // device session stamp, and the auth provider blocks sign-in and
      // revokes sessions while preserving credentials and phone.
      const result = await database.query(`UPDATE app_users /* account-disable */
        SET active=FALSE, active_recorder_auth_time=NULL, updated_at=NOW()
        WHERE firebase_uid=$1 AND active=TRUE RETURNING firebase_uid`, [uid]);
      if (!result.rowCount) { response.status(404).json({ error: 'Active account not found' }); return; }
      await (auth.disableAccount ?? auth.disableRecorder)?.(uid);
      await recordEventBestEffort({
        actorUid: request.authUser!.uid, actorEmail: request.authUser!.email,
        targetUid: uid, action: 'account.disabled', outcome: 'success',
      });
      response.status(204).end();
    } catch { response.status(503).json({ error: 'Could not disable account' }); }
  };
  app.post('/api/accounts/:uid/disable', requireManagerUser, handleDisableAccount);
  // Legacy recorder-disable path (:uid/disable on /api/recorders) keeps
  // working with the new reversible semantics and permission matrix.
  app.post('/api/recorders/:uid/disable', requireManagerUser, handleDisableAccount);
  app.post('/api/accounts/:uid/enable', requireManagerUser, async (request, response) => {
    const uid = accountParam(request);
    try {
      const target = await loadAccount(uid);
      if (!target) { response.status(404).json({ error: 'Account not found' }); return; }
      const denied = authorizeAccountAction(request, target);
      if (denied) { response.status(denied.status).json({ error: denied.error }); return; }
      const result = await database.query(`UPDATE app_users /* account-enable */
        SET active=TRUE, updated_at=NOW()
        WHERE firebase_uid=$1 AND active=FALSE RETURNING firebase_uid`, [uid]);
      if (!result.rowCount) { response.status(404).json({ error: 'Disabled account not found' }); return; }
      await auth.enableAccount?.(uid);
      await recordEventBestEffort({
        actorUid: request.authUser!.uid, actorEmail: request.authUser!.email,
        targetUid: uid, action: 'account.enabled', outcome: 'success',
      });
      response.status(204).end();
    } catch { response.status(503).json({ error: 'Could not enable account' }); }
  });
  app.delete('/api/accounts/:uid', requireManagerUser, async (request, response) => {
    const uid = accountParam(request);
    try {
      const target = await loadAccount(uid);
      if (!target) { response.status(404).json({ error: 'Account not found' }); return; }
      const denied = authorizeAccountAction(request, target);
      if (denied) { response.status(denied.status).json({ error: denied.error }); return; }
      // Typed confirmation (issue #144): when the client supplies the
      // confirmation email it must match the target account exactly.
      const body = request.body as { confirmEmail?: unknown } | undefined;
      if (body?.confirmEmail !== undefined && body.confirmEmail !== target.email) {
        response.status(400).json({ error: 'Type the account email exactly to confirm deletion' });
        return;
      }
      const result = await database.query(
        'DELETE FROM app_users WHERE firebase_uid = $1 RETURNING firebase_uid', [uid],
      );
      if (!result.rowCount) { response.status(404).json({ error: 'Account not found' }); return; }
      // Deleting a manager retires the crypto identity so the signed
      // directory no longer offers its key. Uploaded sessions are
      // retained untouched, still attributed to the old UID.
      if (target.role === 'manager') {
        await retireManagerIdentityForUser(database, uid).catch((error) => {
          console.error('Failed to retire manager identity on account delete', error);
        });
      }
      try {
        await (auth.deleteAccount ?? auth.deleteRecorder)?.(uid);
      } catch (error) {
        // The app account is already gone (sign-in now fails the active
        // role check server-side); an orphaned provider user whose
        // deletion failed is logged, not silently swallowed.
        console.error(`Failed to delete auth user ${uid} on account delete`, error);
      }
      await recordEventBestEffort({
        actorUid: request.authUser!.uid, actorEmail: request.authUser!.email,
        targetUid: uid, action: 'account.deleted', outcome: 'success',
      });
      response.status(204).end();
    } catch { response.status(503).json({ error: 'Could not delete account' }); }
  });
  app.post('/api/accounts/:uid/reset-key', requireManagerUser, async (request, response) => {
    const uid = accountParam(request);
    if (!request.authUser?.isOwner) {
      response.status(403).json({ error: 'Only the designated owner can reset a manager key' });
      return;
    }
    try {
      const { reset, created } = await requestManagerKeyReset(database, request.authUser.uid, uid);
      response.status(created ? 201 : 200).set('Cache-Control', 'no-store').json({ reset: resetKeyJson(reset) });
    } catch (error) {
      if (error instanceof IdentityServiceError) {
        response.status(error.status).json({ error: error.message });
        return;
      }
      response.status(503).json({ error: 'Could not reset the manager key' });
    }
  });
  app.get('/api/accounts/:uid/reset-key', requireManagerUser, async (request, response) => {
    const uid = accountParam(request);
    const actor = request.authUser!;
    // The recovered manager reads their own reset state at unlock; the
    // owner reads any manager's. Other managers are refused.
    if (actor.uid !== uid && !actor.isOwner) {
      response.status(403).json({ error: 'Only the account owner or the designated owner can view this key reset' });
      return;
    }
    try {
      const reset = await getLatestKeyResetForUser(database, uid);
      response.set('Cache-Control', 'no-store').json({ reset: reset ? resetKeyJson(reset) : null });
    } catch { response.status(503).json({ error: 'Could not load the key reset status' }); }
  });
  app.get('/api/health', async (_request, response) => {
    try { await database.query('SELECT 1'); response.json({ status: 'ok', database: 'Postgres', currentTime: clock.now().toISOString() }); }
    catch { response.status(503).json({ status: 'unavailable', database: 'Postgres' }); }
  });
  if (process.env.NODE_ENV === 'test') app.put('/api/test/clock', (request, response) => {
    const value = request.body?.currentTime;
    if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) { response.status(400).json({ error: 'currentTime must be a valid date string' }); return; }
    clock.set(value); response.json({ currentTime: clock.now().toISOString() });
  });
  return app;
}
export const app = createApp(createAuthService());
