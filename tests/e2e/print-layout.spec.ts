import { expect, test } from '@playwright/test';

// The day-grid tables in the app page are a screen-only preview. PDF
// output is a generated standalone document (print-document.ts) opened
// in its own window — the app page is never printed, so print media
// must hide the preview instead of unhiding it (the pre-remake
// behaviour this spec used to assert).
test('day-grid preview is visible on screen and hidden in print media', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => {
    document.body.innerHTML = `
      <div class="page-wide">
        <div class="manager-shell">
          <nav class="manager-nav">Manager navigation</nav>
          <div class="manager-content">
            <main class="admin-readings">
              <section class="print-controls">Select day range controls</section>
              <div class="print-day-grids">
                <section class="print-day" data-day="2030-04-05">
                  <h3>TempLog readings — 2030-04-05</h3>
                  <table class="print-day-grid">
                    <tbody><tr><td>12.5</td></tr></tbody>
                  </table>
                </section>
              </div>
            </main>
          </div>
        </div>
      </div>
    `;
  });

  const preview = page.locator('.print-day-grids');
  await expect(preview).toBeVisible();
  await expect(page.locator('.print-day-grid td')).toBeVisible();
  await expect(page.locator('.print-controls')).toBeVisible();

  await page.emulateMedia({ media: 'print' });
  await expect(preview).toHaveCSS('display', 'none');
  await expect(page.locator('.print-day-grid td')).toHaveCSS('visibility', 'hidden');
  await expect(page.locator('.print-controls')).toHaveCSS('visibility', 'hidden');
});
