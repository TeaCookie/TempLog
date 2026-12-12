// Manager device registrations (spec Section 6.2).
//
// A registration binds the SMS authentication time of the current sign-in to
// one client-generated device ID for that UTC day. A new day expires the prior
// registration for that device ID and creates a fresh one (the work computer
// resets local state daily, so it presents a fresh device ID each morning and
// is treated as a fresh registration; nothing here claims an IP address or
// fingerprint proves the same physical device).
//
// Cryptographic access stays on the manager identity: registrations carry no
// key material and no device session-key wraps are created.
//
// Assumption for #76: this module is manager-scoped. Recorder single-active-
// session enforcement stays in #76; the shared field it can rely on is
// `AuthUser.smsAuthTime` (epoch seconds) populated by server/auth.ts.

import { randomUUID } from 'node:crypto';
import type { AuthUser } from './auth.js';
import { isValidDailySmsSession } from './session-policy.js';
import {
  recordSecurityEvent,
  type SecurityEventDatabase,
} from './security-events.js';
import { sendRegistrationEmail, type MailProvider, type MailSendResult } from './mail.js';

export type DeviceDatabase = SecurityEventDatabase;

export type DeviceRegistrationStatus = 'active' | 'revoked' | 'expired';
export type NotificationStatus = 'pending' | 'sent' | 'failed' | 'not-configured';

export type DeviceRegistration = {
  id: string;
  accountUid: string;
  accountEmail: string | null;
  deviceId: string;
  smsAuthTime: string;
  smsAuthDate: string;
  userAgent: string | null;
  ipAddress: string | null;
  approxLocation: string | null;
  status: DeviceRegistrationStatus;
  notificationStatus: NotificationStatus;
  notificationError: string | null;
  createdAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
};

export class DeviceRegistrationError extends Error {
  constructor(
    readonly code: 'sms-required' | 'device-revoked' | 'not-found' | 'not-active',
    message: string,
  ) { super(message); }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function isValidDeviceId(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function utcDateOf(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

export async function ensureDeviceRegistrationSchema(database: DeviceDatabase): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS device_registrations (
      id UUID PRIMARY KEY,
      account_uid TEXT NOT NULL,
      account_email TEXT,
      device_id TEXT NOT NULL,
      sms_auth_time TIMESTAMPTZ NOT NULL,
      sms_auth_date DATE NOT NULL,
      user_agent TEXT,
      ip_address TEXT,
      approx_location TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'expired')),
      notification_status TEXT NOT NULL DEFAULT 'pending',
      notification_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      revoked_at TIMESTAMPTZ,
      revoked_by TEXT
    )
  `);
  await database.query('CREATE INDEX IF NOT EXISTS device_registrations_account_idx ON device_registrations (account_uid, created_at DESC)');
  await database.query('CREATE INDEX IF NOT EXISTS device_registrations_device_idx ON device_registrations (account_uid, device_id, created_at DESC)');
}

type RegistrationRow = Record<string, unknown>;

function registrationJson(row: RegistrationRow): DeviceRegistration {
  return {
    id: String(row.id),
    accountUid: String(row.account_uid),
    accountEmail: (row.account_email as string | null) ?? null,
    deviceId: String(row.device_id),
    smsAuthTime: new Date(row.sms_auth_time as string | Date).toISOString(),
    smsAuthDate: String(row.sms_auth_date).slice(0, 10),
    userAgent: (row.user_agent as string | null) ?? null,
    ipAddress: (row.ip_address as string | null) ?? null,
    approxLocation: (row.approx_location as string | null) ?? null,
    status: row.status as DeviceRegistrationStatus,
    notificationStatus: row.notification_status as NotificationStatus,
    notificationError: (row.notification_error as string | null) ?? null,
    createdAt: new Date(row.created_at as string | Date).toISOString(),
    lastSeenAt: new Date(row.last_seen_at as string | Date).toISOString(),
    revokedAt: row.revoked_at ? new Date(row.revoked_at as string | Date).toISOString() : null,
    revokedBy: (row.revoked_by as string | null) ?? null,
  };
}

/** A registration is only actionable on the UTC day of its bound SMS auth time. */
export function effectiveStatus(registration: DeviceRegistration, now: Date): DeviceRegistrationStatus {
  if (registration.status !== 'active') return registration.status;
  return registration.smsAuthDate < utcDateOf(now.getTime()) ? 'expired' : 'active';
}

async function latestForDevice(
  database: DeviceDatabase,
  accountUid: string,
  deviceId: string,
): Promise<RegistrationRow | undefined> {
  const result = await database.query(
    `SELECT * FROM device_registrations WHERE account_uid = $1 AND device_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1`,
    [accountUid, deviceId],
  );
  return result.rows[0];
}

export type RegisterDeviceInput = {
  deviceId: string;
  userAgent?: string | null;
  ipAddress?: string | null;
  approxLocation?: string | null;
};

export type RegisterDeviceResult = {
  registration: DeviceRegistration;
  created: boolean;
  email: MailSendResult | null;
};

export async function registerDevice(
  database: DeviceDatabase,
  user: AuthUser,
  input: RegisterDeviceInput,
  options: {
    mail: MailProvider;
    now?: Date;
    reviewUrl: string;
  },
): Promise<RegisterDeviceResult> {
  const now = options.now ?? new Date();
  if (!isValidDeviceId(input.deviceId)) {
    throw new DeviceRegistrationError('not-found', 'A valid device ID is required');
  }
  const smsAuthTime = user.smsAuthTime;
  if (typeof smsAuthTime !== 'number' || !isValidDailySmsSession(smsAuthTime, 'phone', now.getTime())) {
    throw new DeviceRegistrationError(
      'sms-required',
      'A valid SMS second factor from today is required to register this device',
    );
  }
  const smsAuthDate = utcDateOf(smsAuthTime * 1000);
  const userAgent = input.userAgent?.trim().slice(0, 512) || null;
  const ipAddress = input.ipAddress?.trim().slice(0, 64) || null;
  const approxLocation = input.approxLocation?.trim().slice(0, 120) || null;

  const latest = await latestForDevice(database, user.uid, input.deviceId);
  if (latest) {
    const latestJson = registrationJson(latest);
    if (latestJson.status === 'revoked' && latestJson.smsAuthDate === smsAuthDate) {
      const revokedAtMs = latestJson.revokedAt ? Date.parse(latestJson.revokedAt) : Number.POSITIVE_INFINITY;
      if (smsAuthTime * 1000 <= revokedAtMs) {
        throw new DeviceRegistrationError(
          'device-revoked',
          'This device registration was revoked. Sign in with SMS again to register it',
        );
      }
    }
    if (latestJson.status === 'active' && latestJson.smsAuthDate === smsAuthDate) {
      // Same device, same day, SMS already bound: refresh, do not re-email.
      await database.query(
        'UPDATE device_registrations SET last_seen_at = NOW() WHERE id = $1',
        [latestJson.id],
      );
      await recordSecurityEvent(database, {
        actorUid: user.uid, actorEmail: user.email,
        targetUid: user.uid, targetId: latestJson.id,
        action: 'session.refresh', outcome: 'success',
      });
      return { registration: { ...latestJson, lastSeenAt: now.toISOString() }, created: false, email: null };
    }
    if (latestJson.status === 'active' && latestJson.smsAuthDate < smsAuthDate) {
      // Prior day's registration for this device: expire it before creating today's.
      await database.query(
        `UPDATE device_registrations SET status = 'expired'
         WHERE id = $1 AND status = 'active'`,
        [latestJson.id],
      );
      await recordSecurityEvent(database, {
        actorUid: user.uid, actorEmail: user.email,
        targetUid: user.uid, targetId: latestJson.id,
        action: 'device.expired', outcome: 'success',
      });
    }
  }

  const id = randomUUID();
  const inserted = await database.query(
    `INSERT INTO device_registrations (
       id, account_uid, account_email, device_id, sms_auth_time, sms_auth_date,
       user_agent, ip_address, approx_location, status, notification_status
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', 'pending')
     RETURNING *`,
    [
      id, user.uid, user.email, input.deviceId,
      new Date(smsAuthTime * 1000).toISOString(), smsAuthDate,
      userAgent, ipAddress, approxLocation,
    ],
  );
  const row = (inserted.rows[0] as RegistrationRow | undefined) ?? {
    id, account_uid: user.uid, account_email: user.email, device_id: input.deviceId,
    sms_auth_time: new Date(smsAuthTime * 1000), sms_auth_date: smsAuthDate,
    user_agent: userAgent, ip_address: ipAddress, approx_location: approxLocation,
    status: 'active', notification_status: 'pending', notification_error: null,
    created_at: now, last_seen_at: now, revoked_at: null, revoked_by: null,
  };
  const registration = registrationJson(row);

  // The registration event is persisted before any email attempt, so a mail
  // failure can never swallow the security event.
  await recordSecurityEvent(database, {
    actorUid: user.uid, actorEmail: user.email,
    targetUid: user.uid, targetId: registration.id,
    action: 'device.registered', outcome: 'success',
  });

  const email = await sendRegistrationEmail(options.mail, {
    recipientEmail: user.email,
    registeredAt: now,
    userAgent: userAgent ?? '',
    approxLocation,
    reviewUrl: options.reviewUrl,
    deviceId: input.deviceId,
  });
  const notificationStatus: NotificationStatus =
    email.status === 'sent' ? 'sent' : email.status === 'failed' ? 'failed' : 'not-configured';
  const notificationError = email.status === 'sent' ? null : email.error.slice(0, 200);
  await database.query(
    'UPDATE device_registrations SET notification_status = $2, notification_error = $3 WHERE id = $1',
    [registration.id, notificationStatus, notificationError],
  );
  if (email.status !== 'sent') {
    await recordSecurityEvent(database, {
      actorUid: user.uid, actorEmail: user.email,
      targetUid: user.uid, targetId: registration.id,
      action: 'device.registration_email_failed', outcome: 'failure',
    });
  }

  return {
    registration: { ...registration, notificationStatus, notificationError },
    created: true,
    email,
  };
}

export async function listDeviceRegistrations(
  database: DeviceDatabase,
  now: Date = new Date(),
): Promise<DeviceRegistration[]> {
  const result = await database.query(
    'SELECT * FROM device_registrations ORDER BY created_at DESC, id DESC LIMIT 200',
  );
  return result.rows.map((row) => {
    const registration = registrationJson(row);
    return { ...registration, status: effectiveStatus(registration, now) };
  });
}

export async function revokeDeviceRegistration(
  database: DeviceDatabase,
  actor: AuthUser,
  registrationId: string,
  now: Date = new Date(),
): Promise<DeviceRegistration> {
  const found = await database.query(
    'SELECT * FROM device_registrations WHERE id = $1',
    [registrationId],
  );
  const existing = found.rows[0];
  if (!existing) throw new DeviceRegistrationError('not-found', 'Device registration not found');
  const existingJson = registrationJson(existing);
  if (effectiveStatus(existingJson, now) !== 'active') {
    throw new DeviceRegistrationError('not-active', 'This device registration is not active');
  }
  const result = await database.query(
    `UPDATE device_registrations
     SET status = 'revoked', revoked_at = NOW(), revoked_by = $2
     WHERE id = $1 AND status = 'active'
     RETURNING *`,
    [registrationId, actor.uid],
  );
  const row = result.rows[0] ?? { ...existing, status: 'revoked', revoked_by: actor.uid, revoked_at: now };
  const registration = registrationJson(row);
  await recordSecurityEvent(database, {
    actorUid: actor.uid, actorEmail: actor.email,
    targetUid: registration.accountUid, targetId: registration.id,
    action: 'device.revoked', outcome: 'success',
  });
  return registration;
}
