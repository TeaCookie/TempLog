# Closed-app push proof and new-upload alerts (#33)

The new-upload alert (#33) reuses this proof's subscriptions and VAPID sending with a distinct payload event, `new-upload`. When a session's first encrypted snapshot is stored, the API pushes manager devices a generic "A new session arrived." notice carrying only the session ID; the server never reads values. On a manager device that opted in (per-device `background_opt_in` plus background-decryption enrollment of the unlocked admin key, see `src/push/background-decryption.ts`), the service worker fetches the session's opaque envelope from `POST /api/push/background-bundle`, decrypts it locally, and reports only how many readings are outside the device's limits (`src/push/out-of-range.ts`, limits owned by #29). Without opt-in, enrollment, or any failure, the notice stays generic and no count is invented. The sections below describe the original proof path, which still handles pushes with no distinct event.

The app shell is installable through `public/manifest.webmanifest` and registers `public/service-worker.js`. The API stores device subscriptions in Postgres and sends a one-off test notification using VAPID. When the worker wakes for that push, it fetches a fixed encrypted 50-reading sample and decrypts it before showing the count. The proof uses a per-device RSA-OAEP key pair: the private `CryptoKey` is non-exportable and stored in IndexedDB, while only its public key is sent to the API. This is a proof path, not yet the production alert or reading-delivery flow.

## Production push events (issues #32 and #33)

Subscriptions are bound to the signed-in account that created them. Push payloads carry an `event` field and the service worker routes on it:

- `new-upload` (#33): sent to manager devices only, once per session, when its first encrypted snapshot is stored. The server payload is generic ("A new session arrived.") and the server never reads values. On a manager device that opted in (`POST /api/push/subscriptions/background-opt-in`) and enrolled background decryption while the admin key was unlocked, the service worker fetches the session's opaque envelope from `POST /api/push/background-bundle`, decrypts it locally with the stored key copy, and upgrades the notice with the out-of-range count ("N readings out of range"). Without opt-in, enrolment, or configured limits, the notice stays generic and no count is invented. Limits are device-local configuration owned by unit types (#29); until limits exist on the device, enrolled devices still decrypt in the background but show the generic notice.
- `recording-reminder` (#32, #120): sent to the recorder assigned to that specific store-local hour only (`PUT /api/push/assignments`, manager only; a PUT without `hours` keeps the daily form and assigns all 24 hours, a PUT with `hours` assigns exactly those hours, and `expectedVersion` from `GET /api/push/assignments?date=` rejects stale views with 409). A sweep (`GET /api/push/reminders/sweep`, `CRON_SECRET` gated, every 15 minutes via Vercel Schedules) sends one hourly reminder per hour slot plus one follow-up 15 minutes later, until the recorder signs out or the 16-hour sign-in expires. Reminders are suppressed when that hour is unassigned, when the hour is already uploaded by any recorder, or when the due reminder was already sent to that recorder. Assignments are keyed by (company, store-local date, hour) in `STORE_TIMEZONE` (default UTC), never the manager browser's timezone. No store hours are configured anywhere. The server sends the reminder text only and never fetches or decrypts readings for it.
- `test`: the legacy proof path above (`POST /api/push/test`, `PUSH_TEST_TOKEN` gated).

Delivery and timing are not guaranteed: the browser vendor's push service controls delays, and a closed iOS app may defer or drop background work. Manual sign-out reports to `POST /api/auth/logout-event` before the local session ends, which clears the active recorder sign-in stamp, so reminders stop at sign-out (or at the 16-hour expiry, or when the assignment is cleared). The report is best-effort: if it cannot reach the server, local sign-out still proceeds and reminders stop at the 16-hour expiry. Signing out does not unsubscribe the device, so signing in again resumes reminders for a still-assigned day.

## API configuration

Set these environment variables on the API deployment:

- `VAPID_PUBLIC_KEY`: base64url public key used by the browser when subscribing.
- `VAPID_PRIVATE_KEY`: matching private key; keep it server-side.
- `VAPID_SUBJECT`: a contact URI such as `mailto:admin@example.com`.
- `PUSH_TEST_TOKEN`: a long random token required by the proof-only send endpoint.
- `STORE_TIMEZONE`: optional IANA timezone for per-hour recorder assignments (defaults to UTC).

Generate a key pair with the `web-push` CLI (`npx web-push generate-vapid-keys`) and copy the public/private values into the API environment. Never put the private key in the web app. Configure these values before subscribing devices; a subscription is tied to the public key.

The app and API must be deployed on HTTPS. The test endpoint is `POST /api/push/test` and requires the `X-Push-Test-Token` header. It sends only a generic test message and is intended for validating this proof, not for production alert workflows. The `push_subscriptions` table is created by the API when the push router is first used.

## Real-device validation

Use a publicly reachable HTTPS deployment, not a LAN HTTP address. Push service delivery is controlled by the browser vendor and can be delayed.

1. On an iPhone, open the HTTPS URL in Safari, use **Share → Add to Home Screen**, and launch the installed TempLog icon. On Android, install TempLog from the browser's install prompt or menu.
2. Tap **Enable notifications** and accept the permission prompt. This registers the push subscription and background proof public key. Confirm the page reports that the device is subscribed.
3. Enter the configured `PUSH_TEST_TOKEN` and tap **Send test notification**.
4. Close the app (on iPhone, leave the installed app and dismiss it from the app switcher; on Android, close its window). Wait for the system notification and record the device model, OS/browser version, install state, and delivery time.
5. Repeat with the other phone type. Reopen the app from the notification and confirm it returns to TempLog.

Record each result in the issue: **works**, **fails**, or **not tested**, including OS/browser versions and any delivery delay. A successful server response only means the push service accepted the request; it does not prove that the operating system displayed it or that the worker completed background decryption. Real iPhone and Android checks remain manual acceptance criteria.
