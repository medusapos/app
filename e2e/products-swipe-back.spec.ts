import { expect } from '@playwright/test';
import { openArea, signIn, test } from './helpers';

test.use({ hasTouch: true, isMobile: true, viewport: { width: 1024, height: 768 } });

// A real finger, through the browser's own touch input: the product opened in place closes, and the row under the finger stays shut.
test('a swipe from the left edge leaves the product opened in place, and one from the middle does not', async ({ page }) => {
  await signIn(page);
  await openArea(page, 'Products');
  await page.locator('[data-testid^="product-row-"]').filter({ hasText: 'E2E product 4' }).first()
    .locator('[data-testid^="product-variations-"]').tap();
  const place = page.getByTestId('products-place');
  await expect(place).toBeVisible();
  const area = (await page.getByTestId('products-place-swipe').boundingBox())!;
  const row = (await page.locator('[data-testid^="product-row-"]').first().boundingBox())!;
  const y = row.y + row.height / 2;
  const cdp = await page.context().newCDPSession(page);
  const swipe = async (from: number) => {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from, y }] });
    for (const moved of [10, 30, 60, 100]) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from + moved, y }] });
      await page.waitForTimeout(20);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  await swipe(area.x + 200);
  await page.waitForTimeout(300);
  await expect(place).toBeVisible();
  await swipe(area.x + 8);
  await expect(place).toHaveCount(0);
  await expect(page.getByTestId('product-edit-sheet')).toHaveCount(0);
});
