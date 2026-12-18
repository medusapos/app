import { expect, type Page } from '@playwright/test';
import { signIn, test } from './helpers';

// v2's in-cart count (AUDIT 3, DEMO 03.21): a Sale tile whose product is in the open sale carries a badge with the summed
// quantity. TallyUI's Catalogue draws it (InCartBadge, testID `in-cart-<product id>`, label "<n> in cart") from the
// app's cartLines. Never sells: the lines only go into an open cart, so the shared E2E stock is untouched.
const ONE = 'E2E product 1';
const TWO = 'E2E product 2';
const FOUR = 'E2E product 4';

const tile = (page: Page, name: string) => page.getByTestId(`product-tile-${name}`);
// The badge by its label: while its count changes, TU draws the old count beside it (testID `in-cart-<id>-was`, aria-hidden).
const badge = (page: Page, name: string) => tile(page, name).getByLabel(/^\d+ in cart$/);

// The cart's lines of the product named `name`, each found from its own quantity trigger.
function lines(page: Page, name: string) {
  return page.getByTestId('cart-line-row').filter({ has: page.getByRole('button', { name: `Edit quantity of ${name}` }) });
}

test('a tile shows how many of its product the open sale holds, and loses the count when the line goes', async ({ page }) => {
  await signIn(page);
  await expect(tile(page, ONE)).toBeVisible();
  await expect(page.getByTestId(/^in-cart-/)).toHaveCount(0);

  await tile(page, ONE).click();
  await expect(badge(page, ONE)).toHaveAccessibleName('1 in cart');
  await expect(badge(page, ONE).getByText('1', { exact: true })).toBeVisible();
  await tile(page, ONE).click();
  await expect(badge(page, ONE)).toHaveAccessibleName('2 in cart');
  await expect(badge(page, ONE).getByText('2', { exact: true })).toBeVisible();
  await expect(badge(page, TWO)).toHaveCount(0);

  // E2E product 4 has two variants, so its tile opens them in place (v2's "Open in place"); B is the tile whose chips read B.
  await tile(page, FOUR).click();
  const variantB = page.locator('[data-testid^="variation-tile-"]:not([data-testid^="variation-tile-"] *)')
    .filter({ has: page.locator('[data-testid$="-chips"]').getByText('B', { exact: true }) });
  await variantB.click();
  await expect(lines(page, FOUR)).toHaveCount(1);
  await expect(variantB.getByLabel(/^\d+ in cart$/)).toHaveAccessibleName('1 in cart');
  await page.getByTestId('variations-parent-tile').click();
  await expect(badge(page, FOUR)).toHaveAccessibleName('1 in cart');
  await expect(badge(page, FOUR).getByText('1', { exact: true })).toBeVisible();

  // Product 1's two adds are one line of 2; Remove on its strip takes the line, and the tile's count goes with it.
  const row = lines(page, ONE);
  await expect(row).toHaveCount(1);
  await row.getByTestId('cart-line-total').click();
  await expect(row.getByTestId('cart-line-strip')).not.toHaveAttribute('aria-hidden', 'true');
  await row.getByTestId('cart-line-remove').click();
  await expect(row).toHaveCount(0);
  await expect(badge(page, ONE)).toHaveCount(0);
  await expect(badge(page, FOUR)).toHaveAccessibleName('1 in cart');
});
