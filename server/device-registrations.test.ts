import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AuthUser } from './auth.js';
import {
  DeviceRegistrationError,
  effectiveStatus,
  listDeviceRegistrations,
  registerDevice,
  revokeDeviceRegistration,
} from './device-registrations.js';
import { createFakeMailProvider, createUnconfiguredMailProvider, type MailProvider } from './mail.js';

type Row = Record<string, unknown>;

const deviceA = '123e4567-e89b-42d3-a456-426614174000';
const deviceB = '123e4567-e89b-42d3-a456-426614174999';
const day1Morning = Date.parse('2026-12-05T09:00:00Z');
const reviewUrl = 'https://templog.example.test/#security-activity';

function fakeDatabase() {
  const registrations: Row[] = [];
  const events: Row[] = [];
  let seq = 0;
  const database = {
    registrations,
    events,
    nowMs: day1Morning,
    async query(sql: string, values: unknown[] = []) {
      if (sql.includes('CREATE TABLE') || sql.includes('CREATE INDEX')) return { rows: [], rowCount: 0 };
      if (sql.includes('INSERT INTO security_events')) {
        const [actorUid, actorEmail, targetUid, targetId, action, outcome, eventClass] = values as string[];
        events.push({
          id: String(++seq), actor_uid: actorUid, actor_email: actorEmail, target_uid: targetUid,
          target_id: targetId, action, outcome, event_class: eventClass,
          created_at: new Date(database.nowMs).toISOString(),
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO device_registrations')) {
        const [id, accountUid, accountEmail, deviceId, smsAuthTime, smsAuthDate, userAgent, ip, location] = values as string[];
        const row: Row = {
          id, account_uid: accountUid, account_email: accountEmail, device_id: deviceId,
          sms_auth_time: smsAuthTime, sms_auth_date: smsAuthDate, user_agent: userAgent,
          ip_address: ip, approx_location: location, status: 'active',
          notification_status: 'pending', notification_error: null,
          created_at: new Date(database.nowMs).toISOString(),
          last_seen_at: new Date(database.nowMs).toISOString(),
          revoked_at: null, revoked_by: null,
        };
        registrations.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (sql.includes('WHERE account_uid = $1 AND device_id = $2')) {
        const matches = registrations.filter((r) => r.account_uid === values[0] && r.device_id === values[1]);
        const row = matches[matches.length - 1];
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (sql.includes("status = 'expired'")) {
        const row = registrations.find((r) => r.id === values[0] && r.status === 'active');
        if (row) row.status = 'expired';
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      if (sql.includes("status = 'revoked'")) {
        const row = registrations.find((r) => r.id === values[0]);
        if (!row || row.status !== 'active') return { rows: [], rowCount: 0 };
        row.status = 'revoked';
        row.revoked_at = new Date(database.nowMs).toISOString();
        row.revoked_by = values[1];
        return { rows: [row], rowCount: 1 };
      }
      if (sql.includes('notification_status = $2')) {
        const row = registrations.find((r) => r.id === values[0]);
        if (row) { row.notification_status = values[1]; row.notification_error = values[2]; }
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      if (sql.includes('last_seen_at = NOW()')) {
        const row = registrations.find((r) => r.id === values[0]);
        if (row) row.last_seen_at = new Date(database.nowMs).toISOString();
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      if (sql.includes('FROM device_registrations WHERE id = $1')) {
        const row = registrations.find((r) => r.id === values[0]);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (sql.includes('FROM device_registrations')) {
        return { rows: [...registrations].reverse(), rowCount: registrations.length };
      }
      throw new Error(`Unexpected test query: ${sql}`);
    },
  };
  return database;
}

function manager(smsAuthTime?: number): AuthUser {
  return { uid: 'manager-1', email: 'manager@example.test', role: 'manager', smsAuthTime };
}
const manager2: AuthUser = { uid: 'manager-2', email: 'manager2@example.test', role: 'manager' };

async function register(
  database: ReturnType<typeof fakeDatabase>,
  user: AuthUser,
  deviceId: string,
  nowMs: number,
  mail: MailProvider,
) {
  database.nowMs = nowMs;
  return registerDevice(database, user, {
    deviceId, userAgent: 'TestBrowser/1.0', ipAddress: '203.0.113.7', approxLocation: 'Austin, Texas, US',
  }, { mail, now: new Date(nowMs), reviewUrl });
}

test('registration binds today SMS auth time to the device and sends email', async () => {
  const database = fakeDatabase();
  const mail = createFakeMailProvider();
  const sms = day1Morning / 1000;
  const result = await register(database, manager(sms), deviceA, day1Morning, mail);
  assert.equal(result.created, true);
  assert.equal(result.registration.status, 'active');
  assert.equal(result.registration.smsAuthDate, '2026-12-05');
  assert.equal(result.registration.smsAuthTime, '2026-12-05T09:00:00.000Z');
  assert.equal(result.registration.notificationStatus, 'sent');
  assert.equal(mail.sent.length, 1);
  assert.equal(mail.sent[0].to, 'manager@example.test');
  assert.match(mail.sent[0].text, /TestBrowser\/1\.0/);
  assert.equal(database.events.some((e) => e.action === 'device.registered' && e.event_class === 'routine'), true);
  // No secrets or readings are persisted on registration/event rows.
  const stored = JSON.stringify({ registrations: database.registrations, events: database.events });
  assert.equal(stored.includes('password'), false);
  assert.equal(stored.includes('privateKey'), false);
});

test('same device same day is idempotent and does not re-send email', async () => {
  const database = fakeDatabase();
  const mail = createFakeMailProvider();
  const sms = day1Morning / 1000;
  await register(database, manager(sms), deviceA, day1Morning, mail);
  const again = await register(database, manager(sms + 3600), deviceA, day1Morning + 3600_000, mail);
  assert.equal(again.created, false);
  assert.equal(mail.sent.length, 1);
  assert.equal(database.registrations.length, 1);
});

test('a new device on the same day is a fresh registration with its own email', async () => {
  const database = fakeDatabase();
  const mail = createFakeMailProvider();
  const sms = day1Morning / 1000;
  await register(database, manager(sms), deviceA, day1Morning, mail);
  const second = await register(database, manager(sms + 60), deviceB, day1Morning + 60_000, mail);
  assert.equal(second.created, true);
  assert.equal(mail.sent.length, 2);
  assert.equal(database.registrations.filter((r) => r.status === 'active').length, 2);
});

test('a new day expires the prior registration for that device and requires fresh SMS', async () => {
  const database = fakeDatabase();
  const mail = createFakeMailProvider();
  const day1Sms = day1Morning / 1000;
  await register(database, manager(day1Sms), deviceA, day1Morning, mail);
  const day2 = Date.parse('2026-12-06T09:00:00Z');
  const result = await register(database, manager(day2 / 1000), deviceA, day2, mail);
  assert.equal(result.created, true);
  assert.equal(result.registration.smsAuthDate, '2026-12-06');
  assert.equal(mail.sent.length, 2);
  assert.equal(database.registrations[0].status, 'expired');
  assert.equal(database.events.some((e) => e.action === 'device.expired'), true);
});

test('yesterday SMS or missing SMS cannot register a device', async () => {
  const database = fakeDatabase();
  const mail = createFakeMailProvider();
  const yesterdaySms = (day1Morning - 24 * 60 * 60 * 1000) / 1000;
  await assert.rejects(
    register(database, manager(yesterdaySms), deviceA, day1Morning, mail),
    (error: unknown) => error instanceof DeviceRegistrationError && error.code === 'sms-required',
  );
  await assert.rejects(
    register(database, manager(undefined), deviceA, day1Morning, mail),
    (error: unknown) => error instanceof DeviceRegistrationError && error.code === 'sms-required',
  );
  assert.equal(database.registrations.length, 0);
  assert.equal(mail.sent.length, 0);
});

test('revoking one registration leaves other devices active and is a significant event', async () => {
  const database = fakeDatabase();
  const mail = createFakeMailProvider();
  const sms = day1Morning / 1000;
  const first = await register(database, manager(sms), deviceA, day1Morning, mail);
  const second = await register(database, manager(sms), deviceB, day1Morning, mail);

  database.nowMs = Date.parse('2026-12-05T10:00:00Z');
  const revoked = await revokeDeviceRegistration(database, manager2, first.registration.id, new Date(database.nowMs));
  assert.equal(revoked.status, 'revoked');
  assert.equal(revoked.revokedBy, 'manager-2');
  assert.equal(database.registrations.find((r) => r.id === second.registration.id)?.status, 'active');
  const revokeEvent = database.events.find((e) => e.action === 'device.revoked');
  assert.equal(revokeEvent?.event_class, 'significant');

  // The revoked device cannot re-register with the pre-revocation SMS time...
  await assert.rejects(
    register(database, manager(sms), deviceA, database.nowMs, mail),
    (error: unknown) => error instanceof DeviceRegistrationError && error.code === 'device-revoked',
  );
  // ...but a fresh SMS sign-in after revocation can.
  const freshSms = Date.parse('2026-12-05T10:30:00Z') / 1000;
  const reRegistered = await register(database, manager(freshSms), deviceA, freshSms * 1000, mail);
  assert.equal(reRegistered.created, true);
  assert.equal(reRegistered.registration.status, 'active');
});

test('email failure still logs the registration event and records the failure visibly', async () => {
  const database = fakeDatabase();
  const mail = createFakeMailProvider({ failWith: new Error('provider unavailable') });
  const sms = day1Morning / 1000;
  const result = await register(database, manager(sms), deviceA, day1Morning, mail);
  assert.equal(result.created, true);
  assert.equal(result.registration.notificationStatus, 'failed');
  assert.match(result.registration.notificationError ?? '', /provider unavailable/);
  assert.equal(database.registrations[0].status, 'active');
  assert.equal(database.registrations[0].notification_status, 'failed');
  assert.equal(database.events.some((e) => e.action === 'device.registered' && e.outcome === 'success'), true);
  assert.equal(database.events.some((e) => e.action === 'device.registration_email_failed' && e.outcome === 'failure'), true);
  assert.equal(mail.sent.length, 1);
});

test('unconfigured email is recorded as not-configured, not silently swallowed', async () => {
  const database = fakeDatabase();
  const sms = day1Morning / 1000;
  const result = await register(database, manager(sms), deviceA, day1Morning, createUnconfiguredMailProvider());
  assert.equal(result.created, true);
  assert.equal(result.registration.notificationStatus, 'not-configured');
  assert.equal(database.events.some((e) => e.action === 'device.registered'), true);
});

test('list separates active registrations from expired historical rows by effective status', async () => {
  const database = fakeDatabase();
  const mail = createFakeMailProvider();
  const sms = day1Morning / 1000;
  const registered = await register(database, manager(sms), deviceA, day1Morning, mail);
  const nextDay = new Date('2026-12-06T08:00:00Z');
  assert.equal(effectiveStatus(registered.registration, nextDay), 'expired');
  const listed = await listDeviceRegistrations(database, nextDay);
  assert.equal(listed[0].status, 'expired');
  assert.equal(listed.filter((r) => r.status === 'active').length, 0);
});
