import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { defineConfig, devices } from '@playwright/test';

// Playwright re-evaluates this config in every worker process. Generate the key pair once (in the
// main process) and let workers inherit it, so the test's private key matches the server's public key.
process.env.TEST_ADMIN_PRIVATE_KEY ??= generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const testAdminPublicKey = createPublicKey(process.env.TEST_ADMIN_PRIVATE_KEY)
  .export({ type: 'spki', format: 'pem' }).toString();
const webServerEnv = { ...process.env };
delete webServerEnv.TEST_ADMIN_PRIVATE_KEY;

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: true,
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:5173',
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
  },
  webServer: {
    command: 'npm run dev',
    url: 'http://127.0.0.1:5173/api/health',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: {
      ...webServerEnv,
      DATABASE_URL: process.env.DATABASE_URL ?? 'postgres://templog:templog@127.0.0.1:5432/templog',
      NODE_ENV: 'test',
      VITE_ADMIN_PUBLIC_KEY: testAdminPublicKey,
    },
  },
});
