# Manager device registration, SMS enrollment, and security events (#71)

Implementation notes for spec Sections 6.2, 9.3, and 12.1.

## Device registration and daily SMS

- `POST /api/devices/register` (manager only) binds the sign-in's SMS
  authentication time to a client-generated device ID for that UTC day.
  Both layers must be valid: account authentication (server `verify`) and a
  same-day phone second factor (`AuthUser.smsAuthTime`, populated from the
  Firebase `auth_time` claim or the fake provider sign-in time).
- Same device + same day + SMS already bound: idempotent refresh, no new email.
- New device, or same device on a new day: the prior day's registration for
  that device ID is expired and a fresh registration is created. The work
  computer resets local state daily, so it presents a fresh device ID each
  morning and is treated as a fresh registration. IP address and browser
  fingerprint never prove the same physical device.
- A revoked registration cannot be reused with the pre-revocation SMS time;
  a fresh SMS sign-in after revocation can register again.
- Cryptographic access stays on the manager identity. Registrations hold no
  key material and no device session-key wraps are created.
- `GET /api/devices` returns `activeRegistrations` and
  `historicalRegistrations` separately. `POST /api/devices/:id/revoke`
  revokes one registration independently of the manager's other devices.
- Assumption for #76: recorder single-active-session enforcement is not
  changed here. Manager registrations are scoped to managers; #76 can reuse
  `AuthUser.smsAuthTime` and add its recorder session check independently.

## Registration email mechanism (decision)

Delivery mechanism: the **Resend transactional email API over HTTPS `fetch`**
(Resend-shaped JSON payload), implemented in `server/mail.ts` with no new npm
dependency. Configure on the API:

- `RESEND_API_KEY` — transactional provider API key
- `EMAIL_FROM` — verified sender (e.g. `TempLog <alerts@example.com>`)
- `APP_BASE_URL` — public app origin used for the review link

Every new registration (including expected daily work-computer registrations)
sends an email with the time, browser/OS, approximate location from hosting
headers when available, and a link to review security activity. No SMS
security notifications are sent. Firebase email-verification mail is a
separate mechanism and is not used for this.

Failure handling: the registration row and the `device.registered` security
event are persisted **before** the email attempt. If the provider is
unconfigured or delivery fails, the row's `notification_status` becomes
`not-configured` or `failed` (with a sanitized error), a
`device.registration_email_failed` event is recorded, and the API/UI surface
shows the failure. Delivery failure never silently swallows the event.

## Security events

Storage and helpers live in `server/security-events.ts`. Records hold actor,
target, action, outcome, and timestamp only — never passphrases, private keys,
recovery keys, or plaintext readings.

Taxonomy:

- Routine (retained 90 days, then purged): `login.success`, `login.failure`,
  `logout.success`, `session.refresh`, `device.registered`, `device.expired`,
  `device.registration_email_failed`, `envelope.fetch`.
- Significant (retained indefinitely): `manager.onboarded`, `manager.removed`,
  `compromise.reported`, `owner.recovery`, `rewrap.started`,
  `rewrap.committed`, `key.rotation`, `device.revoked`, `company.deleted`.

`purgeRoutineSecurityEvents(db, now)` deletes only routine rows older than
90 days and is run when managers list `GET /api/security-events`; significant
rows are never deleted by it.

### API for other issues (#69 rewrap, #74 throttling, #76 sessions)

```ts
import {
  ensureSecurityEventSchema,
  recordSecurityEvent,
  purgeRoutineSecurityEvents,
} from './security-events.js';

await ensureSecurityEventSchema(db);
await recordSecurityEvent(db, {
  actorUid: user.uid,
  actorEmail: user.email,
  targetUid: affectedUidOrNull,
  targetId: affectedIdOrNull, // e.g. rewrap operation ID — never key material
  action: 'rewrap.committed', // must be in the taxonomy above
  outcome: 'success',         // or 'failure'
});
```

The event class is derived from the action; unknown actions throw. Extra
fields on the input object are ignored by `recordSecurityEvent`, so secrets
cannot be persisted through this helper by accident. Callers that must not
fail the user request should catch errors and log them server-side (see
`recordEventBestEffort` in `server/app.ts`).

Currently wired: fake-provider login success/failure on `POST /api/auth/login`;
Firebase client sign-ins report one verified `login.success` via the
authenticated `POST /api/auth/login-event` endpoint (actor derived from the
token, never the body), and client sign-outs report one `logout.success` via
`POST /api/auth/logout-event`, which also ends the active recorder sign-in
session so hourly reminders (#32) stop; manager key-envelope fetch (`envelope.fetch`); device
registration/expiry/revocation; and manager provisioning/revocation via the
optional recorder in `server/manager-provisioning.ts` (used by
`server/provision-manager.ts`). `session.refresh` is recorded when a same-day
device registration refreshes; #76 can record further refreshes on its session
path.

## Manager SMS enrollment

The recorder enrollment flow was generalized into `createSmsMfaEnrollment`
(`src/recorder-mfa.ts`, recorder names kept as aliases). Managers get the
equivalent in-app path (`beginManagerSmsEnrollment` etc. in `src/auth.ts`,
Firebase factor display name `Manager phone`), reachable from the sign-in
screen. A newly provisioned manager without an enrolled phone is routed to
enrollment instead of a dead end. Failures (email not verified, SMS challenge
send failure, expired/wrong code) are recoverable by resending/continuing on
the same session without recreating the account.
