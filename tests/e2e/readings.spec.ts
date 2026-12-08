import { createHash, createPublicKey } from 'node:crypto';
import { expect, test } from '@playwright/test';
import pg from 'pg';

const { Pool } = pg;
const database = new Pool({
  connectionString: process.env.DATABASE_URL ?? 'postgres://templog:templog@localhost:5432/templog',
});

test('the 50-row recorder saves encrypted cell metadata and the admin can recover its key on a fresh device', async ({ page, browser }) => {
  const savedIds: string[] = [];
  try {
    await page.goto('/');
    await page.getByLabel('Email').fill('manager@example.test');
    await page.getByLabel('Password').fill('manager-test-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByLabel('Create a separate admin key passphrase').fill('separate-admin-passphrase-123');
    await page.getByLabel('Confirm passphrase').fill('separate-admin-passphrase-123');
    const saveAdminKey = page.waitForRequest((request) =>
      request.url().endsWith('/api/readings/admin-key') && request.method() === 'PUT');
    await page.getByRole('button', { name: 'Create admin key' }).click();
    const keyRequest = await saveAdminKey;
    const keyRequestBody = keyRequest.postDataJSON() as Record<string, unknown>;
    expect(keyRequestBody.publicKeyPem).toContain('BEGIN PUBLIC KEY');
    const publicKeyDer = createPublicKey(String(keyRequestBody.publicKeyPem)).export({ format: 'der', type: 'spki' });
    const expectedFingerprint = createHash('sha256').update(publicKeyDer).digest('hex').toUpperCase().match(/.{1,4}/g)!.join(' ');
    await expect(page.getByLabel('Admin public key fingerprint')).toHaveText(expectedFingerprint);
    expect(typeof keyRequestBody.encryptedPrivateKey).toBe('string');
    expect(keyRequestBody.passphrase).toBeUndefined();
    expect(JSON.stringify(keyRequestBody)).not.toContain('BEGIN PRIVATE KEY');
    await expect(page.getByRole('heading', { name: 'Your printed recovery key' })).toBeVisible();
    const recoveryKey = (await page.getByLabel('Recovery key', { exact: true }).textContent())?.trim() ?? '';
    expect(recoveryKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(keyRequestBody)).not.toContain(recoveryKey);
    await page.getByRole('button', { name: "I've stored my recovery key" }).click();
    await expect(page.getByRole('button', { name: 'Lock admin key' })).toBeVisible();

    const vault = await database.query<{ public_key_pem: string; encrypted_private_key: string }>(
      'SELECT public_key_pem, encrypted_private_key FROM admin_key_vault WHERE id = 1',
    );
    expect(vault.rowCount).toBe(1);
    expect(vault.rows[0].public_key_pem).toContain('BEGIN PUBLIC KEY');
    expect(vault.rows[0].encrypted_private_key).not.toContain('BEGIN PRIVATE KEY');
    await page.getByRole('button', { name: 'Sign out' }).click();

    await page.getByLabel('Email').fill('recorder@example.test');
    await page.getByLabel('Password').fill('recorder-test-password');
    const recorderKeyResponsePromise = page.waitForResponse((response) =>
      response.url().endsWith('/api/readings/public-key') && response.request().method() === 'GET');
    await page.getByRole('button', { name: 'Sign in' }).click();
    const recorderKeyResponse = await recorderKeyResponsePromise;
    const recorderKeyPayload = await recorderKeyResponse.json() as Record<string, unknown>;
    expect(Object.keys(recorderKeyPayload)).toEqual(['publicKeyPem']);
    expect(JSON.stringify(recorderKeyPayload)).not.toContain('PRIVATE KEY');

    const table = page.getByRole('table', { name: '50 numbered temperature rows' });
    await expect(table.locator('tbody tr')).toHaveCount(50);
    await expect(page.getByText('Row 1 · Temp')).toBeVisible();
    await expect(page.getByLabel('Downloaded admin public key fingerprint')).toHaveText(expectedFingerprint);
    await expect(page.getByRole('button', { name: 'Save & next' })).toBeDisabled();
    await page.getByLabel('Fingerprint shown on manager dashboard').fill('0'.repeat(64));
    await page.getByRole('button', { name: 'Verify fingerprint' }).click();
    await expect(page.getByLabel('Fingerprint shown on manager dashboard')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save & next' })).toBeDisabled();
    await page.getByLabel('Fingerprint shown on manager dashboard').fill(expectedFingerprint);
    await page.getByRole('button', { name: 'Verify fingerprint' }).click();
    await expect(page.getByText('Manager public key verified and saved on this device.')).toBeVisible();

    await page.getByRole('button', { name: '1', exact: true }).click();
    await page.getByRole('button', { name: '6', exact: true }).click();
    await page.getByRole('button', { name: '.', exact: true }).click();
    await page.getByRole('button', { name: '4', exact: true }).click();

    const firstSave = page.waitForResponse((response) =>
      response.url().endsWith('/api/readings') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Save & next' }).click();
    const firstResponse = await firstSave;
    expect(firstResponse.ok()).toBe(true);
    const firstResult = await firstResponse.json() as { id: string };
    savedIds.push(firstResult.id);
    await expect(page.getByText('Row 1 · Product')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Row 1 temperature: -16.4 degrees' })).toBeVisible();

    await page.getByRole('button', { name: 'Row 4 product: not recorded' }).click();
    await page.keyboard.press('ArrowUp');
    await expect(page.getByText('Row 3 · Product')).toBeVisible();
    await page.getByRole('button', { name: 'Negative: On' }).click();
    await page.getByRole('button', { name: '2', exact: true }).click();

    const secondSave = page.waitForResponse((response) =>
      response.url().endsWith('/api/readings') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Save & next' }).click();
    const secondResponse = await secondSave;
    expect(secondResponse.ok()).toBe(true);
    const secondResult = await secondResponse.json() as { id: string };
    savedIds.push(secondResult.id);
    await expect(page.getByText('Row 4 · Temp')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Row 3 product: 2 degrees' })).toBeVisible();

    await expect(page.getByRole('button', { name: 'Skip product: Off' })).toBeVisible();
    await page.getByRole('button', { name: 'Skip product: Off' }).click();
    await page.getByRole('button', { name: '1', exact: true }).click();
    await page.getByRole('button', { name: '2', exact: true }).click();
    const skippedTempSave = page.waitForResponse((response) =>
      response.url().endsWith('/api/readings') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Save & next' }).click();
    const skippedTempResponse = await skippedTempSave;
    expect(skippedTempResponse.ok()).toBe(true);
    savedIds.push((await skippedTempResponse.json() as { id: string }).id);
    await expect(page.getByText('Row 5 · Temp')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Row 4 product: empty' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Row 5 product: not recorded' })).toBeVisible();

    await page.getByRole('button', { name: 'Skip product: On' }).click();
    await page.getByRole('button', { name: 'Row 4 temperature: 12 degrees' }).click();
    await page.getByRole('button', { name: 'Clear' }).click();
    await page.getByRole('button', { name: '1', exact: true }).click();
    await page.getByRole('button', { name: '3', exact: true }).click();
    const revisedTempSave = page.waitForResponse((response) =>
      response.url().endsWith('/api/readings') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Save & next' }).click();
    const revisedTempResponse = await revisedTempSave;
    expect(revisedTempResponse.ok()).toBe(true);
    savedIds.push((await revisedTempResponse.json() as { id: string }).id);
    await expect(page.getByRole('button', { name: 'Row 4 temperature: 13 degrees' })).toBeVisible();

    await page.route('**/api/readings/public-key', async (route) => {
      const response = await route.fetch();
      const payload = await response.json() as { publicKeyPem: string };
      const lines = payload.publicKeyPem.split('\n');
      const encodedLine = lines.findIndex((line) => /^[A-Za-z0-9+/]+=*$/.test(line));
      if (encodedLine < 0) throw new Error('Could not locate public key data for substitution test.');
      lines[encodedLine] = (lines[encodedLine][0] === 'A' ? 'B' : 'A') + lines[encodedLine].slice(1);
      await route.fulfill({ response, json: { ...payload, publicKeyPem: lines.join('\n') } });
    });
    await page.reload();
    await expect(page.getByRole('alert')).toContainText('differs from the key previously trusted');
    await expect(page.getByRole('button', { name: 'Save & next' })).toBeDisabled();

    for (const id of savedIds) {
      const stored = await database.query<{ id: string; ciphertext: string; uploaded_at: Date }>(
        'SELECT * FROM readings WHERE id = $1', [id],
      );
      expect(stored.rowCount).toBe(1);
      expect(Object.keys(stored.rows[0]).sort()).toEqual(['ciphertext', 'id', 'uploaded_at']);
      expect(stored.rows[0].ciphertext).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(stored.rows[0].uploaded_at).toBeInstanceOf(Date);
    }

    await page.getByRole('button', { name: 'Sign out' }).click();

    const freshContext = await browser.newContext();
    try {
      const freshPage = await freshContext.newPage();
      await freshPage.goto('/');
      await freshPage.getByLabel('Email').fill('manager@example.test');
      await freshPage.getByLabel('Password').fill('manager-test-password');
      await freshPage.getByRole('button', { name: 'Sign in' }).click();
      await expect(freshPage.getByRole('button', { name: 'Recover on this device' })).toBeVisible();

      await freshPage.getByRole('button', { name: 'Recover on this device' }).click();
      await freshPage.getByLabel('Printed recovery key').fill('not-a-valid-recovery-key');
      await freshPage.getByLabel('Create a new admin key passphrase').fill('new-admin-passphrase-456');
      await freshPage.getByLabel('Confirm new passphrase').fill('new-admin-passphrase-456');
      await freshPage.getByRole('button', { name: 'Recover admin key' }).click();
      await expect(freshPage.getByRole('status').filter({ hasText: 'Recovery failed' })).toBeVisible();

      await freshPage.getByLabel('Printed recovery key').fill(recoveryKey);
      await freshPage.getByRole('button', { name: 'Recover admin key' }).click();
      await expect(freshPage.getByRole('button', { name: 'Load readings' })).toBeVisible();
      await expect(freshPage.getByText('Admin key recovered. Your new passphrase is now active.')).toBeVisible();

      await freshPage.getByRole('button', { name: 'Lock admin key' }).click();
      await freshPage.getByLabel('Admin key passphrase').fill('separate-admin-passphrase-123');
      await freshPage.getByRole('button', { name: 'Unlock admin key' }).click();
      await expect(freshPage.getByRole('status').filter({ hasText: 'Could not unlock the admin key' })).toBeVisible();
      await freshPage.getByLabel('Admin key passphrase').fill('new-admin-passphrase-456');
      await freshPage.getByRole('button', { name: 'Unlock admin key' }).click();
      await expect(freshPage.getByRole('button', { name: 'Load readings' })).toBeVisible();

      await freshPage.route('**/api/readings', async (route) => {
        if (route.request().method() !== 'GET') {
          await route.continue();
          return;
        }
        const response = await route.fetch();
        const payload = await response.json() as {
          readings: Array<{ id: string; ciphertext: string }>;
        };
        await route.fulfill({
          response,
          json: {
            ...payload,
            readings: [...payload.readings, {
              id: '00000000-0000-4000-8000-000000000000',
              ciphertext: 'not-valid-ciphertext',
            }],
          },
        });
      });
      const fetchReadings = freshPage.waitForRequest((request) =>
        request.url().endsWith('/api/readings') && request.method() === 'GET');
      await freshPage.getByRole('button', { name: 'Load readings' }).click();
      const fetchRequest = await fetchReadings;
      expect(fetchRequest.postData()).toBeNull();
      await expect(freshPage.locator('.admin-readings p[role="status"]'))
        .toHaveText('5 of 6 readings loaded. 1 could not be decrypted. The encrypted readings remain stored.');
      const history = freshPage.getByRole('list', { name: 'Decrypted readings' }).getByRole('listitem');
      await expect(history).toHaveCount(5);
      await expect(freshPage.getByTestId('decrypted-location').nth(0)).toHaveText('Row 4 · Temp: ');
      await expect(freshPage.getByTestId('decrypted-value').nth(0)).toHaveText('13 °C');
      await expect(freshPage.getByTestId('decrypted-location').nth(1)).toHaveText('Row 4 · Product: ');
      await expect(freshPage.getByTestId('decrypted-value').nth(1)).toHaveText('Empty');
      await expect(freshPage.getByTestId('decrypted-location').nth(2)).toHaveText('Row 4 · Temp: ');
      await expect(freshPage.getByTestId('decrypted-value').nth(2)).toHaveText('12 °C');
      await expect(freshPage.getByTestId('decrypted-location').nth(3)).toHaveText('Row 3 · Product: ');
      await expect(freshPage.getByTestId('decrypted-value').nth(3)).toHaveText('2 °C');
      await expect(freshPage.getByTestId('decrypted-location').nth(4)).toHaveText('Row 1 · Temp: ');
      await expect(freshPage.getByTestId('decrypted-value').nth(4)).toHaveText('-16.4 °C');
    } finally {
      await freshContext.close();
    }
  } finally {
    if (savedIds.length > 0) {
      await database.query('DELETE FROM readings WHERE id = ANY($1::uuid[])', [savedIds]);
    }
    await database.query('DELETE FROM admin_key_vault WHERE id = 1');
  }
});

test.afterAll(async () => database.end());
