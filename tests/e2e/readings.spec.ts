import { expect, test } from '@playwright/test';
import pg from 'pg';

const { Pool } = pg;
const database = new Pool({ connectionString: process.env.DATABASE_URL ?? 'postgres://templog:templog@localhost:5432/templog' });

test('recorder uploads one fixed-size encrypted session and admin decrypts it', async ({ page }) => {
  let sessionId: string | undefined;
  try {
    await page.goto('/');
    await page.getByLabel('Email').fill('manager@example.test');
    await page.getByLabel('Password').fill('manager-test-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByLabel('Create a separate admin key passphrase').fill('separate-admin-passphrase-123');
    await page.getByLabel('Confirm passphrase').fill('separate-admin-passphrase-123');
    await page.getByRole('button', { name: 'Create admin key' }).click();
    await expect(page.getByRole('heading', { name: 'Your printed recovery key' })).toBeVisible();
    await page.getByRole('button', { name: "I've stored my recovery key" }).click();
    await expect(page.getByRole('button', { name: 'Lock admin key' })).toBeVisible();
    await page.getByRole('button', { name: 'Sign out' }).click();

    await page.getByLabel('Email').fill('recorder@example.test');
    await page.getByLabel('Password').fill('recorder-test-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    const fingerprint = await page.getByLabel('Downloaded admin public key fingerprint').textContent();
    expect(fingerprint).toBeTruthy();
    await page.getByLabel('Fingerprint shown on manager dashboard').fill(fingerprint!);
    await page.getByRole('button', { name: 'Verify fingerprint' }).click();

    await page.getByRole('button', { name: '1', exact: true }).click();
    await page.getByRole('button', { name: '6', exact: true }).click();
    await page.getByRole('button', { name: '.', exact: true }).click();
    await page.getByRole('button', { name: '4', exact: true }).click();
    const upload = page.waitForResponse(response =>
      response.url().includes('/api/sessions/') && response.request().method() === 'PUT');
    await page.getByRole('button', { name: 'Save & next' }).click();
    const response = await upload;
    expect(response.ok()).toBe(true);

    const stored = await database.query<{
      id: string; account_uid: string; device_id: string; hour_slot: Date; status: string;
      wrapped_key: string; iv: string; ciphertext: string; uploaded_at: Date; updated_at: Date;
    }>('SELECT * FROM sessions ORDER BY uploaded_at DESC LIMIT 1');
    expect(stored.rowCount).toBe(1);
    const session = stored.rows[0];
    sessionId = session.id;
    expect(session.account_uid).toBe('recorder@example.test');
    expect(session.status).toBe('draft');
    expect(session.hour_slot.getUTCMinutes()).toBe(0);
    expect(session.wrapped_key).toMatch(/^[A-Za-z0-9_-]{342}$/);
    expect(session.iv).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(session.ciphertext).toMatch(/^[A-Za-z0-9_-]{87403}$/);
    expect(Object.keys(session).sort()).toEqual([
      'account_uid','ciphertext','device_id','hour_slot','id','iv','status','updated_at','uploaded_at','wrapped_key',
    ]);
    expect(session.ciphertext).not.toContain('-16.4');
    await expect(page.getByRole('button', { name: 'Row 1 temperature: -16.4 degrees' })).toBeVisible();
    await page.getByRole('button', { name: 'Sign out' }).click();

    await page.getByLabel('Email').fill('manager@example.test');
    await page.getByLabel('Password').fill('manager-test-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByLabel('Admin key passphrase').fill('separate-admin-passphrase-123');
    await page.getByRole('button', { name: 'Unlock admin key' }).click();
    await page.getByRole('button', { name: 'Load sessions' }).click();
    await expect(page.getByRole('heading', { name: 'Admin sessions' })).toBeVisible();
    await expect(page.getByText(/Row 1.*Temp: -16.4 °C/)).toBeVisible();
  } finally {
    if (sessionId) await database.query('DELETE FROM sessions WHERE id=$1', [sessionId]);
    await database.query('DELETE FROM admin_key_vault WHERE id=1');
  }
});

test.afterAll(async () => database.end());
