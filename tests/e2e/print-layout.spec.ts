import { expect, test } from '@playwright/test';

test('print day grids remain visible in print media while admin controls are hidden', async ({ page }) => {
  await page.goto('/');
  await page.emulateMedia({ media: 'print' });
  await page.evaluate(() => {
    document.body.innerHTML = `
      <div class="page-wide">
        <div class="manager-shell">
          <nav class="manager-nav">Manager navigation</nav>
          <div class="manager-content">
            <main class="admin-readings">
              <section class="print-controls">Print controls should be hidden</section>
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

  const printGrid = page.locator('.print-day-grids');
  await expect(printGrid).toHaveCSS('display', 'block');
  await expect(printGrid).toHaveCSS('visibility', 'visible');
  await expect(page.locator('.print-day h3')).toHaveCSS('visibility', 'visible');
  await expect(page.locator('.print-day-grid td')).toHaveCSS('visibility', 'visible');
  await expect(page.locator('.print-controls')).toHaveCSS('display', 'none');
  await expect(page.locator('.manager-nav')).toHaveCSS('display', 'none');
});
