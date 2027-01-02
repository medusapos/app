import { expect } from '@playwright/test';
import { addE2E1, completeSale, signIn, test } from './helpers';
import { mkdirSync } from 'node:fs';
const OUT = 'test-results/shots';
mkdirSync(OUT, { recursive: true });

for (const locale of ['de-DE', 'en-US']) {
  test.describe(locale, () => {
    test.use({ locale });
    for (const width of [1280, 768, 390]) {
      test(`clock ${locale} ${width}`, async ({ page }) => {
        test.setTimeout(150_000);
        await page.setViewportSize({ width: 1280, height: 800 });
        await signIn(page);
        await addE2E1(page);
        await page.setViewportSize({ width, height: 800 });
        await page.waitForTimeout(600);
        if (width === 390) await page.getByTestId('phone-tab-cart').click({ timeout: 5000 }).catch(() => {});
        await page.screenshot({ path: `${OUT}/cart-${locale}-${width}.png` });
        await page.getByTestId('cart-checkout').click();
        await page.waitForTimeout(500);
        await page.screenshot({ path: `${OUT}/checkout-${locale}-${width}.png` });
        await page.getByTestId('tender-quick-exact').click();
        await page.getByTestId('tender-take').click();
        await completeSale(page);
        await expect(page.getByTestId('paid-summary-title').first()).toBeVisible({ timeout: 8000 }).catch(() => {});
        console.log('PROBE', locale, width, await page.getByTestId('paid-summary-title').first().textContent({ timeout: 3000 }).catch(() => 'none'));
        await page.screenshot({ path: `${OUT}/paid-${locale}-${width}.png` });
      });
    }
  });
}
