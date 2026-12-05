# Closed-app push proof

The app shell is installable through `public/manifest.webmanifest` and registers `public/service-worker.js`. The API stores device subscriptions in Postgres and sends a one-off test notification using VAPID. When the worker wakes for that push, it fetches a fixed encrypted 50-reading sample and decrypts it before showing the count. The proof uses a per-device RSA-OAEP key pair: the private `CryptoKey` is non-exportable and stored in IndexedDB, while only its public key is sent to the API. This is a proof path, not yet the production alert or reading-delivery flow.

## API configuration

Set these environment variables on the API deployment:

- `VAPID_PUBLIC_KEY`: base64url public key used by the browser when subscribing.
- `VAPID_PRIVATE_KEY`: matching private key; keep it server-side.
- `VAPID_SUBJECT`: a contact URI such as `mailto:admin@example.com`.
- `PUSH_TEST_TOKEN`: a long random token required by the proof-only send endpoint.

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
