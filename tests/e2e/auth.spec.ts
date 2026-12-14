import { expect, test } from '@playwright/test';

test('a recorder cannot open the dashboard or fetch sessions', async ({ page, request }) => {
  await page.goto('/');
  await page.getByLabel('Email').fill('recorder@example.test');
  await page.getByLabel('Password').fill('recorder-test-password');
  await page.getByRole('button', { name: 'Sign in' }).click();

  await expect(page.getByText('Signed in as recorder@example.test (recorder)')).toBeVisible();
  // Recorders land on the single recording page; no manager navigation exists.
  await expect(page.getByRole('heading', { name: 'Record a session' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Manager dashboard' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Sessions' })).toHaveCount(0);

  const login = await request.post('/api/auth/login', {
    data: { email: 'recorder@example.test', password: 'recorder-test-password' },
  });
  expect(login.ok()).toBeTruthy();
  const { token } = await login.json() as { token: string };
  const sessions = await request.get('/api/sessions', {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(sessions.status()).toBe(403);
});
