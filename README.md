# TempLog

TempLog is an installable web app for recording cooler and freezer temperatures.

## Run locally

Install Docker Desktop, then start the app and its local Postgres database with:

```sh
docker compose up --build
```

Open http://localhost:5173. Without Docker, use any local Postgres instead: create a `templog` role and database (for example `CREATE USER templog WITH PASSWORD 'templog' SUPERUSER; CREATE DATABASE templog OWNER templog;`), set `DATABASE_URL=postgres://templog:templog@localhost:5432/templog`, and run `npm run dev`. Note that a locally installed Postgres service already owns port 5432 on some machines, in which case Docker cannot bind that port until that service is stopped. For seven days of mock sessions for graph work, create the manager admin key first, then run `npm run seed:mock` with the same `DATABASE_URL` (the script refuses non-localhost databases). On first manager sign-in, create the admin encryption key with a separate passphrase (at least 12 characters). The browser generates an RSA-OAEP key pair, encrypts the private key locally with AES-256-GCM using a PBKDF2-SHA-256 key derived from that passphrase, and sends only the public key and encrypted private-key envelope to the API. The database never receives the passphrase or an unprotected private key. Recorders fetch the public key from the authenticated API before encrypting readings. Managers must unlock the key with its passphrase on each device/session before decrypting readings. Changing a Firebase or local login password does not change this passphrase or key.

## Authentication and application roles

Local development uses a fake email/password provider. Sign in with `manager@example.test` / `manager-test-password` for the manager dashboard, or `recorder@example.test` / `recorder-test-password` for the recorder view. The fake provider is disabled in production.

Deployments use Firebase Authentication. Configure `AUTH_PROVIDER=firebase`, `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, and `FIREBASE_PRIVATE_KEY` on the API. Configure the public `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`, and `VITE_FIREBASE_APP_ID` values at build time. Firebase email and SMS MFA are required; the existing daily SMS and 16-hour session limits remain in force.

PostgreSQL is the source of truth for application authorization. The `app_users` table maps Firebase UIDs to an active `manager` or `recorder` role. The deployment represents one store and supports multiple managers and recorders. A manager can read encrypted readings and administer recorder accounts. A recorder can submit encrypted readings only. Roles are resolved from PostgreSQL on every protected API request; Firebase claims and browser-provided role values are not authorization sources. Deactivating an assignment immediately blocks subsequent API requests. Reading plaintext is never sent to the API or stored in PostgreSQL.

## Provider-operated manager provisioning

Manager access is deliberately not manageable from the TempLog UI. The software provider must first create or associate the person's Firebase Authentication identity and ensure that the identity has completed the required email/SMS MFA enrollment. Then, using a trusted operator environment (never a browser or client-side bundle), set the Firebase service-account variables and production `DATABASE_URL`, and run:

```sh
npm run manager:access -- provision <firebase-uid>
npm run manager:access -- revoke <firebase-uid>
```

Provisioning verifies the Firebase identity exists and is enabled, then creates/reactivates its PostgreSQL manager assignment. Revocation deactivates only the manager assignment; it does not grant the provider application access to readings or decryption keys. To replace a manager, provision the replacement UID and revoke the previous UID. Never expose service-account credentials, database credentials, or this command through an HTTP endpoint.

The API automatically creates the `app_users` authorization table. Recorder creation and disabling are manager-only. Newly created recorder accounts must complete email verification and SMS second-factor enrollment before they can authenticate. Do not configure or use `FIREBASE_ADMIN_UID`; it is no longer part of the authorization model.

Manager devices register server-side with the day's SMS authentication time bound to the device (`POST /api/devices/register`); managers review active registrations separately from historical security events and can revoke a registration independently. Newly provisioned managers enroll SMS in-app from the sign-in screen. Each new registration emails the manager through the Resend transactional API (`RESEND_API_KEY`, `EMAIL_FROM`, `APP_BASE_URL`); delivery failures are recorded on the registration and in security activity instead of being swallowed. See [docs/runbooks/device-registration-security-events.md](docs/runbooks/device-registration-security-events.md) for the event taxonomy, retention, and the `recordSecurityEvent` API for other server code.

## Tests

Run `npm ci`, `npm test`, `npm run build`, and `npm run test:e2e`. The browser suite requires Chromium and a PostgreSQL service.
