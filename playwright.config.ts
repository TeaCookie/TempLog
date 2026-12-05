import { generateKeyPairSync } from 'node:crypto';
import { defineConfig, devices } from '@playwright/test';

const testAdminKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const testAdminPublicKey = testAdminKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
process.env.TEST_ADMIN_PRIVATE_KEY = testAdminKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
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
