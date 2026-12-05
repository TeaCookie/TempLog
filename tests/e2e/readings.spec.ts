import { expect, test } from '@playwright/test';
import pg from 'pg';

const { Pool } = pg;
const database = new Pool({
  connectionString: process.env.DATABASE_URL ?? 'postgres://templog:templog@localhost:5432/templog',
});

test('a typed reading is encrypted in the browser before it is stored', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Reading in Celsius').fill('-16.4');
  const upload = page.waitForRequest((request) => request.url().endsWith('/api/readings'));
  await page.getByRole('button', { name: 'Save reading' }).click();
  const uploadRequest = await upload;
  const requestBody = uploadRequest.postDataJSON() as { ciphertext?: string };
  expect(Object.keys(requestBody)).toEqual(['ciphertext']);
  expect(requestBody.ciphertext).toMatch(/^[A-Za-z0-9_-]+$/);

  const result = page.locator('[data-reading-id]');
  await expect(result).toContainText('Reading saved');
  const id = await result.getAttribute('data-reading-id');
  expect(id).toBeTruthy();

  try {
    const stored = await database.query<{ id: string; ciphertext: string; uploaded_at: Date }>(
      'SELECT * FROM readings WHERE id = $1', [id],
    );
    expect(stored.rowCount).toBe(1);
    expect(Object.keys(stored.rows[0]).sort()).toEqual(['ciphertext', 'id', 'uploaded_at']);
    expect(stored.rows[0].ciphertext).toBe(requestBody.ciphertext);
    expect(stored.rows[0].uploaded_at).toBeInstanceOf(Date);
    const privateKey = process.env.TEST_ADMIN_PRIVATE_KEY;
    if (!privateKey) throw new Error('The browser test admin key was not generated');
    await page.getByLabel('Admin private key (PEM)').fill(privateKey);
    const fetchReadings = page.waitForRequest((request) =>
      request.url().endsWith('/api/readings') && request.method() === 'GET',
    );
    await page.getByRole('button', { name: 'Load readings' }).click();
    const fetchRequest = await fetchReadings;
    expect(fetchRequest.postData()).toBeNull();
    const fetchResponse = await fetchRequest.response();
    expect(fetchResponse?.ok()).toBe(true);
    const fetched = await fetchResponse!.json() as { readings: Array<{ id: string; ciphertext: string }> };
    expect(fetched.readings).toContainEqual({ id, ciphertext: requestBody.ciphertext });
    await expect(page.getByRole('button', { name: 'Load readings' })).toBeEnabled();
    await expect(page.locator('.admin-readings [role="status"]')).toHaveText('');
    const adminMarkup = await page.locator('.admin-readings').innerHTML();
    expect(adminMarkup).toContain('data-testid="decrypted-value"');
    await expect(page.getByTestId('decrypted-value')).toHaveText('-16.4 °C');
    const recordedAt = await page.getByTestId('decrypted-recorded-at').getAttribute('datetime');
    expect(recordedAt).toBeTruthy();
    expect(Number.isNaN(Date.parse(recordedAt!))).toBe(false);
    await expect(page.getByLabel('Admin private key (PEM)')).toHaveValue('');
  } finally {
    await database.query('DELETE FROM readings WHERE id = $1', [id]);
  }
});

test.afterAll(async () => database.end());
