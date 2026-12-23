import { expect } from '@playwright/test';
import { openArea, productSearchPlaceholder, signIn, test } from './helpers';

test.use({ viewport: { width: 1280, height: 800 } });
// As in WCPOS v2, a product opened from the list has its own step in the browser's history. Nothing is sold or edited.
test("the browser's Back closes an open product and leaves the list as it was", async ({ page }) => {
  await signIn(page);
  await openArea(page, 'Products');
  const search = page.getByTestId('products-search');
  const query = 'E2E-4B';
  await search.fill(query);
  await expect(page.getByTestId('products-count')).toHaveText(/^Showing 1 of \d+$/);
  const sheet = page.getByTestId('product-edit-sheet');
  const open = async () => {
    await page.locator('[data-testid^="product-row-"]', { hasText: 'E2E product 4' })
      .getByRole('button', { name: 'Open product', exact: true }).click();
    await expect(sheet).toBeVisible();
    await expect(page).toHaveURL(/\/products\?productId=/);
  };
  const closed = async () => {
    await expect(sheet).toHaveCount(0);
    await expect(page).toHaveURL(/\/products$/);
  };
  await open();
  await page.goBack();
  await closed();
  await expect(search).toHaveValue(query);
  await page.goForward();
  await expect(sheet).toBeVisible();
  await sheet.getByTestId('product-edit-sheet-close').click();
  await closed();
  // Lets the close take its step back before the next Back; both steps read /products, so nothing on the screen tells.
  await page.waitForTimeout(500);
  await page.goBack();
  await expect(page.getByPlaceholder(productSearchPlaceholder)).toBeVisible();
  await openArea(page, 'Products');
  await open();
  await page.reload();
  await expect(sheet).toBeVisible();
  await page.goBack();
  await closed();
});
