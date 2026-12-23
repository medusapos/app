import { expect } from '@playwright/test';
import { closeOrderDetail, openArea, productSearchPlaceholder, sellBySku, signIn, test } from './helpers';

test.use({ viewport: { width: 1280, height: 800 } });
// As in WCPOS v2, an order opened from the list has its own step in the browser's history. The sale's command is
// aborted, so it stays on the till and store stock is untouched.
test("the browser's Back closes an open order and leaves the list as it was", async ({ page }) => {
  await signIn(page);
  await page.route('**/tally/v1/commands', route => route.abort());
  await sellBySku(page, ['E2E-2'], 'exact');
  await openArea(page, 'Orders');
  const label = (await page.getByRole('button', { name: /^Open order / }).first().getAttribute('aria-label'))!;
  // The open dialog hides the screen behind it from label queries, so the search is found by its placeholder.
  const search = page.getByPlaceholder('Search Orders', { exact: true });
  const query = label.replace(/^Open order #?/, '');
  await search.fill(query);
  const sheet = page.getByTestId('order-detail-sheet');
  const open = async () => {
    await page.getByRole('button', { name: label, exact: true }).first().click();
    await expect(sheet).toBeVisible();
  };
  const closed = async () => {
    await expect(sheet).toHaveCount(0);
    await expect(page).toHaveURL(/\/orders$/);
  };
  await open();
  await page.goBack();
  await closed();
  await expect(search).toHaveValue(query);
  await page.goForward();
  await expect(sheet).toBeVisible();
  await closeOrderDetail(page);
  await closed();
  // Lets the close take its step back before the next Back; both steps read /orders, so nothing on the screen tells.
  await page.waitForTimeout(500);
  await page.goBack();
  await expect(page.getByPlaceholder(productSearchPlaceholder)).toBeVisible();
  await openArea(page, 'Orders');
  await open();
  await page.reload();
  await expect(sheet).toBeVisible();
  await page.goBack();
  await closed();
});
