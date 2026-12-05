# TempLog

TempLog is an installable web app for recording cooler and freezer temperatures.

## Run locally

Install Docker Desktop, then start the app and its local Postgres database with:

```sh
docker compose up --build
```

Open [http://localhost:5173](http://localhost:5173). The page checks the API and database connection. Stop the app with `Ctrl+C`.

Set `VITE_ADMIN_PUBLIC_KEY` to the admin's PEM public key before running the app. The reading value and its recorded time are encrypted in the browser with RSA-OAEP; the matching private key must remain with the admin.

To run the encrypted reading browser test, install dependencies with `npm install`, start Postgres with `docker compose up -d db`, install the Playwright Chromium browser with `npx playwright install chromium`, then run `npm run test:e2e`. The browser test creates a temporary RSA keypair, submits a typed reading, and confirms that Postgres contains only ciphertext and the server upload time. Stop Postgres with `docker compose down`.

The API is available at `http://localhost:3001`; `GET /api/health` checks the Postgres connection. Local database credentials are only for development and must not be reused in deployed environments.

## Sign-in and roles

Local development uses a fake email/password provider. Sign in with `admin@example.test` / `admin-test-password` to open the admin dashboard, or `recorder@example.test` / `recorder-test-password` to see the recorder view. The fake provider is disabled when `NODE_ENV=production`.

Deployments use Firebase Auth. Set `AUTH_PROVIDER=firebase`, `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`, and `FIREBASE_ADMIN_UID` on the API. Set `VITE_AUTH_PROVIDER=firebase` and the public `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`, and `VITE_FIREBASE_APP_ID` values at build time. Firebase users other than the configured admin UID receive the recorder role. The API verifies each Firebase ID token and applies role checks itself; a role value sent by the browser is never trusted.
