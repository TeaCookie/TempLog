import { expect, test } from '@playwright/test';

test('manager dashboard reaches Postgres through the API using the controllable test clock', async ({ page, request }) => {
  const expectedTime = '2030-04-05T06:07:08.000Z';
  const clockResponse = await request.put('/api/test/clock', {
    data: { currentTime: expectedTime },
  });
  expect(clockResponse.ok()).toBeTruthy();

  await page.goto('/');
  await page.getByLabel('Email').fill('manager@example.test');
  await page.getByLabel('Password').fill('manager-test-password');
  await page.getByRole('button', { name: 'Sign in' }).click();

  await expect(page.getByRole('heading', { name: 'TempLog' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'No readings yet' })).toBeVisible();
  await expect(page.getByText('API and Postgres database connected')).toBeVisible();
  await expect(page.getByTestId('api-time')).toHaveAttribute('datetime', expectedTime);
});
