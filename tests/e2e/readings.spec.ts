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
    const stored = await database.query<{ ciphertext: string; uploaded_at: Date }>(
      'SELECT ciphertext, uploaded_at FROM readings WHERE id = $1', [id],
    );
    expect(stored.rowCount).toBe(1);
    expect(stored.rows[0].ciphertext).toBe(requestBody.ciphertext);
    expect(stored.rows[0].uploaded_at).toBeInstanceOf(Date);

  } finally {
    await database.query('DELETE FROM readings WHERE id = $1', [id]);
  }
});

test('the 50-row table saves each numpad reading to its focused cell and advances', async ({ page }) => {
  const savedIds: string[] = [];
  await page.goto('/');

  await expect(page.getByRole('table', { name: '50 numbered temperature rows' }).locator('tbody tr')).toHaveCount(50);
  await page.getByRole('button', { name: '1', exact: true }).click();
  await page.getByRole('button', { name: '.', exact: true }).click();
  await page.getByRole('button', { name: '6', exact: true }).click();

  const firstSave = page.waitForResponse((response) => response.url().endsWith('/api/readings') && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Save & next' }).click();
  const firstResponse = await firstSave;
  const firstResult = await firstResponse.json() as { id: string };
  savedIds.push(firstResult.id);
  await expect(page.getByText('Row 1 · Product')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Row 1 temperature: -1.6 degrees' })).toBeVisible();

  await page.getByRole('button', { name: 'Row 4 product: empty' }).focus();
  await page.keyboard.press('ArrowUp');
  await expect(page.getByText('Row 3 · Product')).toBeVisible();
  await page.getByRole('button', { name: 'Negative: On' }).click();
  await page.getByRole('button', { name: '2', exact: true }).click();
  const secondSave = page.waitForResponse((response) => response.url().endsWith('/api/readings') && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Save & next' }).click();
  const secondResponse = await secondSave;
  const secondResult = await secondResponse.json() as { id: string };
  savedIds.push(secondResult.id);
  await expect(page.getByText('Row 4 · Temp')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Row 3 product: 2.0 degrees' })).toBeVisible();

  try {
    for (const [id, expected] of [[firstResult.id, { value: -1.6, row: 1, field: 'temp' }], [secondResult.id, { value: 2, row: 3, field: 'product' }]] as const) {
      const stored = await database.query<{ ciphertext: string }>('SELECT ciphertext FROM readings WHERE id = $1', [id]);
      expect(stored.rowCount).toBe(1);
      const privateKey = process.env.TEST_ADMIN_PRIVATE_KEY;
      if (!privateKey) throw new Error('The browser test admin key was not generated');
      const decrypted = JSON.parse(privateDecrypt({
        key: privateKey,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
      }, Buffer.from(stored.rows[0].ciphertext, 'base64url')).toString('utf8')) as typeof expected & { recordedAt: string };
      expect(decrypted).toMatchObject(expected);
      expect(Number.isNaN(Date.parse(decrypted.recordedAt))).toBe(false);
    }
  } finally {
    await database.query('DELETE FROM readings WHERE id = ANY($1::uuid[])', [savedIds]);
  }
});

test.afterAll(async () => database.end());
