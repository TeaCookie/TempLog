import { expect, test } from '@playwright/test';

test('empty page reaches Postgres through the API using the controllable test clock', async ({ page, request }) => {
  const expectedTime = '2030-04-05T06:07:08.000Z';
  const clockResponse = await request.put('/api/test/clock', {
    data: { currentTime: expectedTime },
  });
  expect(clockResponse.ok()).toBeTruthy();

  await page.goto('/');

  await expect(page.getByRole('heading', { name: 'TempLog' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'No readings yet' })).toBeVisible();
  await expect(page.getByText('API and Postgres database connected')).toBeVisible();
  await expect(page.getByTestId('api-time')).toHaveAttribute('datetime', expectedTime);
});
