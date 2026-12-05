import { expect, test } from '@playwright/test';
import pg from 'pg';

const { Pool } = pg;
const database = new Pool({
  connectionString: process.env.DATABASE_URL ?? 'postgres://templog:templog@localhost:5432/templog',
});

test('a typed reading is encrypted in the browser before it is stored', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Email').fill('recorder@example.test');
  await page.getByLabel('Password').fill('recorder-test-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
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

test.afterAll(async () => database.end());
