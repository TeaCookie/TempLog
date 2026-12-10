import { expect, test } from '@playwright/test';
import pg from 'pg';

const { Pool } = pg;
const database = new Pool({ connectionString: process.env.DATABASE_URL ?? 'postgres://templog:templog@localhost:5432/templog' });

test('recorder uploads one fixed-size encrypted session and admin decrypts it', async ({ page, browser }) => {
  let sessionId: string | undefined;
  let recoveryKey = '';
  let freshContext: Awaited<ReturnType<typeof browser.newContext>> | undefined;
  try {
    await page.goto('/');
    await page.getByLabel('Email').fill('manager@example.test');
    await page.getByLabel('Password').fill('manager-test-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByLabel('Create a separate admin key passphrase').fill('separate-admin-passphrase-123');
    await page.getByLabel('Confirm passphrase').fill('separate-admin-passphrase-123');
    const saveAdminKey = page.waitForRequest(request =>
      request.url().endsWith('/api/readings/admin-key') && request.method() === 'PUT');
    await page.getByRole('button', { name: 'Create admin key' }).click();
    const keyRequest = await saveAdminKey;
    const keyBody = keyRequest.postDataJSON() as Record<string, unknown>;
    expect(keyBody.publicKeyPem).toContain('BEGIN PUBLIC KEY');
    expect(keyBody.passphrase).toBeUndefined();
    expect(JSON.stringify(keyBody)).not.toContain('BEGIN PRIVATE KEY');
    await expect(page.getByRole('heading', { name: 'Your printed recovery key' })).toBeVisible();
    recoveryKey = (await page.getByLabel('Recovery key', { exact: true }).textContent())?.trim() ?? '';
    expect(recoveryKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const vault = await database.query<{ public_key_pem: string; encrypted_private_key: string }>(
      'SELECT public_key_pem, encrypted_private_key FROM admin_key_vault WHERE id=1',
    );
    expect(vault.rowCount).toBe(1);
    expect(vault.rows[0].public_key_pem).toContain('BEGIN PUBLIC KEY');
    expect(vault.rows[0].encrypted_private_key).not.toContain('BEGIN PRIVATE KEY');
    await page.getByRole('button', { name: "I've stored my recovery key" }).click();
    await expect(page.getByRole('button', { name: 'Lock admin key' })).toBeVisible();
    await page.getByRole('button', { name: 'Sign out' }).click();

    await page.getByLabel('Email').fill('recorder@example.test');
    await page.getByLabel('Password').fill('recorder-test-password');
    const publicKeyResponse = page.waitForResponse(response =>
      response.url().endsWith('/api/readings/public-key') && response.request().method() === 'GET');
    await page.getByRole('button', { name: 'Sign in' }).click();
    const publicKeyPayload = await (await publicKeyResponse).json() as Record<string, unknown>;
    expect(Object.keys(publicKeyPayload)).toEqual(['publicKeyPem']);
    expect(JSON.stringify(publicKeyPayload)).not.toContain('PRIVATE KEY');
    const fingerprint = await page.getByLabel('Downloaded admin public key fingerprint').textContent();
    expect(fingerprint).toBeTruthy();
    await page.getByLabel('Fingerprint shown on manager dashboard').fill('0'.repeat(64));
    await page.getByRole('button', { name: 'Verify fingerprint' }).click();
    await expect(page.getByRole('button', { name: 'Save & next' })).toBeDisabled();
    await page.getByLabel('Fingerprint shown on manager dashboard').fill(fingerprint!);
    await page.getByRole('button', { name: 'Verify fingerprint' }).click();
    await expect(page.getByRole('button', { name: 'Save & next' })).toBeEnabled();

    await page.getByRole('button', { name: 'Use previous hour' }).click();
    await expect(page.getByText(/Hour:/)).toBeVisible();
    await page.getByRole('button', { name: 'Skip product: Off' }).click();
    await page.getByRole('button', { name: '1', exact: true }).click();
    await page.getByRole('button', { name: '6', exact: true }).click();
    await page.getByRole('button', { name: '.', exact: true }).click();
    await page.getByRole('button', { name: '4', exact: true }).click();
    const upload = page.waitForResponse(response =>
      response.url().includes('/api/sessions/') && response.request().method() === 'PUT');
    await page.getByRole('button', { name: 'Save & next' }).click();
    const response = await upload;
    expect(response.ok()).toBe(true);

    await expect(page.getByRole('button', { name: 'Row 1 product: empty' })).toBeVisible();
    await page.getByRole('button', { name: 'Skip product: On' }).click();
    await page.getByRole('button', { name: 'Row 1 temperature: -16.4 degrees' }).click();
    await page.getByRole('button', { name: 'Clear' }).click();
    await page.getByRole('button', { name: '1', exact: true }).click();
    await page.getByRole('button', { name: '5', exact: true }).click();
    await page.getByRole('button', { name: '.', exact: true }).click();
    await page.getByRole('button', { name: '4', exact: true }).click();
    const correction = page.waitForResponse(response =>
      response.url().includes('/api/sessions/') && response.request().method() === 'PUT');
    await page.getByRole('button', { name: 'Save & next' }).click();
    expect((await correction).ok()).toBe(true);
    await expect(page.getByRole('button', { name: 'Row 1 temperature: -15.4 degrees' })).toBeVisible();

    await page.reload();
    await expect(page.getByRole('heading', { name: 'Resume session' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Row 1 temperature: -15.4 degrees' })).toBeVisible();
    const finishRequest = page.waitForResponse(response =>
      response.url().includes('/api/sessions/') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Finish' }).click();
    expect((await finishRequest).ok()).toBe(true);
    await expect(page.getByText('Session finished and removed from this phone. It can no longer be edited.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save & next' })).toBeDisabled();

    const stored = await database.query<{
      id: string; account_uid: string; device_id: string; hour_slot: Date; status: string;
      wrapped_key: string; iv: string; ciphertext: string; uploaded_at: Date; updated_at: Date;
    }>('SELECT * FROM sessions ORDER BY uploaded_at DESC LIMIT 1');
    expect(stored.rowCount).toBe(1);
    const session = stored.rows[0];
    sessionId = session.id;
    expect(session.account_uid).toBe('recorder@example.test');
    expect(session.status).toBe('final');
    expect(session.hour_slot.getUTCMinutes()).toBe(0);
    expect(session.wrapped_key).toMatch(/^[A-Za-z0-9_-]{342}$/);
    expect(session.iv).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(session.ciphertext).toMatch(/^[A-Za-z0-9_-]{87403}$/);
    expect(Object.keys(session).sort()).toEqual([
      'account_uid','ciphertext','device_id','hour_slot','id','iv','status','updated_at','uploaded_at','wrapped_key',
    ]);
    expect(session.ciphertext).not.toContain('-15.4');
    await page.getByRole('button', { name: 'Sign out' }).click();

    freshContext = await browser.newContext();
    const freshPage = await freshContext.newPage();
    await freshPage.goto('/');
    await freshPage.getByLabel('Email').fill('manager@example.test');
    await freshPage.getByLabel('Password').fill('manager-test-password');
    await freshPage.getByRole('button', { name: 'Sign in' }).click();
    await freshPage.getByRole('button', { name: 'Recover on this device' }).click();
    await freshPage.getByLabel('Printed recovery key').fill(recoveryKey);
    await freshPage.getByLabel('Create a new admin key passphrase').fill('new-admin-passphrase-456');
    await freshPage.getByLabel('Confirm new passphrase').fill('new-admin-passphrase-456');
    await freshPage.getByRole('button', { name: 'Recover admin key' }).click();
    await expect(freshPage.getByText('Admin key recovered. Your new passphrase is now active.')).toBeVisible();
    await freshPage.getByRole('button', { name: 'Load sessions' }).click();
    await expect(freshPage.getByRole('heading', { name: 'Admin sessions' })).toBeVisible();
    await expect(freshPage.getByText(/Row 1.*Temp: -15.4 °C.*Product: Empty/)).toBeVisible();
    await expect(freshPage.getByText('Temp history: 2 changes')).toBeVisible();
    await expect(freshPage.getByText('Product history: 1 changes')).toBeVisible();
  } finally {
    if (freshContext) await freshContext.close();
    if (sessionId) await database.query('DELETE FROM sessions WHERE id=$1', [sessionId]);
    await database.query('DELETE FROM admin_key_vault WHERE id=1');
  }
});

test.afterAll(async () => database.end());
