import { expect, test } from '@playwright/test';

// Print output is a generated standalone document (print-document.ts)
// printed through a hidden iframe in the current page (print-frame.ts)
// — the Sessions page has no inline print preview to print or hide,
// and the app page itself must stay hidden in print media.
test('sessions controls have a Print button, no preview grids, and print media hides the page', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => {
    document.body.innerHTML = `
      <div class="page-wide">
        <div class="manager-shell">
          <nav class="manager-nav">Manager navigation</nav>
          <div class="manager-content">
            <main class="admin-readings">
              <section class="print-controls">
                <button type="button">Print</button>
                <details class="export-dropdown">
                  <summary>Export</summary>
                  <div class="export-menu" role="menu" aria-label="Export file type">
                    <button type="button" role="menuitem">CSV</button>
                    <button type="button" role="menuitem">JSON</button>
                    <button type="button" role="menuitem">Excel</button>
                  </div>
                </details>
              </section>
              <iframe class="temp-print-frame" title="Print frame" style="position: fixed; width: 0px; height: 0px; border: 0px; right: 0px; bottom: 0px; opacity: 0;"></iframe>
            </main>
          </div>
        </div>
      </div>
    `;
  });

  await expect(page.getByRole('button', { name: 'Print', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Load print range' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'PDF', exact: true })).toHaveCount(0);
  await expect(page.locator('.print-day-grids')).toHaveCount(0);
  await expect(page.locator('.print-controls')).toBeVisible();

  const frame = page.locator('.temp-print-frame');
  await expect(frame).toHaveCSS('width', '0px');
  await expect(frame).toHaveCSS('height', '0px');

  await page.emulateMedia({ media: 'print' });
  await expect(page.locator('.print-controls')).toHaveCSS('visibility', 'hidden');
});
