import { expect } from '@playwright/test';
import { addE2E1, cartLine, signIn, test } from './helpers';

test.use({ viewport: { width: 1024, height: 768 } });

test.beforeEach(async ({ page }) => {
  await signIn(page);
  await addE2E1(page);
});

test('a typed price is written by a tap outside the price keypad', async ({ page }) => {
  const price = cartLine(page, 'E2E product 1').getByTestId('price-popover-trigger');
  await price.click();
  for (const key of ['3', 'decimal', '2', '0']) await page.getByTestId(`price-popover-keypad-key-${key}`).click();
  await page.getByTestId('price-popover-overlay').click({ position: { x: 8, y: 8 } });
  await expect(page.getByTestId('price-popover')).toHaveCount(0);
  await expect(price).toHaveText('€3.20');
  await expect(page.getByTestId('cart-checkout')).toHaveText(/Checkout\s*€4\.00$/);
});

test('Escape discards a typed price', async ({ page }) => {
  const price = cartLine(page, 'E2E product 1').getByTestId('price-popover-trigger');
  await price.click();
  await page.getByTestId('price-popover-keypad-key-3').click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('price-popover')).toHaveCount(0);
  await expect(price).toHaveText('€2.00');
  await expect(page.getByTestId('cart-checkout')).toHaveText(/Checkout\s*€2\.50$/);
});

test('a price typed with a cash leg kept on the cart is refused under the line', async ({ page }) => {
  const checkout = page.getByTestId('cart-checkout');
  await checkout.click();
  await page.getByTestId('tender-method-cash').click();
  const keypad = page.getByTestId('tender-keypad');
  for (const key of ['Clear', '1', '0', '0']) await keypad.getByRole('button', { name: key, exact: true }).click();
  await page.getByTestId('tender-take').click();
  const voidLeg = page.getByTestId(/^tender-leg-.*-void$/);
  await expect(voidLeg).toBeVisible();
  await page.keyboard.press('Escape');
  const price = cartLine(page, 'E2E product 1').getByTestId('price-popover-trigger');
  await price.click();
  await page.getByTestId('price-popover-keypad-key-3').click();
  await page.getByTestId('price-popover-overlay').click({ position: { x: 8, y: 8 } });
  await expect(page.getByTestId('cart-line-price-error')).toHaveText('A payment was taken on this sale. Cancel the payment before changing the sale.');
  await expect(price).toHaveText('€2.00');
  await expect(checkout).toHaveText(/Checkout\s*€2\.50$/);
  await checkout.click();
  await voidLeg.click();
  await page.getByTestId('tender-leg-void-dialog-confirm').click();
  await expect(voidLeg).toHaveCount(0);
});
