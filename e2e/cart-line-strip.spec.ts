import { expect, type Locator, type Page } from '@playwright/test';
import { addE2E1, cartTab, signIn, test } from './helpers';

// The cart line strip (DEMO 03d, AUDIT row 5): WCPOS v2's swipe on a line, TallyUI's CartLineStrip inside Cart. A tap on
// a line's Total or a drag to the left reveals Edit and Remove behind the line; a long drag to the left removes it.
// Never sells: the lines only go into an open cart, so E2E-1's shared stock is untouched.
const ONE = 'E2E product 1';
const TWO = 'E2E product 2';

// The line's CartLineStrip row (the strip behind, the line in front), found from its own quantity trigger.
function stripRow(page: Page, name: string) {
  return page.getByTestId('cart-line-row')
    .filter({ has: page.getByRole('button', { name: `Edit quantity of ${name}`, exact: true }) });
}

async function addBySku(page: Page, sku: string) {
  const search = page.getByPlaceholder('Search or scan barcode / SKU', { exact: true });
  await search.fill(sku);
  await search.press('Enter');
  await expect(search).toHaveValue('');
}

// Closed, the strip's actions sit under the line, so Playwright's toBeVisible holds either way. Revealed means the line
// has moved off them: the topmost element at the centre of Edit and of Remove is that button, and the strip is no
// longer hidden from assistive tech.
async function actionsOnTop(row: Locator) {
  return row.getByTestId('cart-line-strip-actions').evaluate((actions) => ['cart-line-edit', 'cart-line-remove'].every((id) => {
    const button = actions.querySelector(`[data-testid="${id}"]`);
    if (!button) return false;
    const box = button.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return box.width > 0 && hit !== null && button.contains(hit);
  }));
}

async function expectRevealed(row: Locator) {
  await expect.poll(() => actionsOnTop(row)).toBe(true);
  await expect(row.getByTestId('cart-line-strip')).not.toHaveAttribute('aria-hidden', 'true');
  await expect(row.getByTestId('cart-line-edit')).toHaveText('Edit');
  await expect(row.getByTestId('cart-line-remove')).toHaveText('Remove');
}

async function expectHidden(row: Locator) {
  await expect.poll(() => actionsOnTop(row)).toBe(false);
  await expect(row.getByTestId('cart-line-strip')).toHaveAttribute('aria-hidden', 'true');
}

// A mouse drag from `x` on the line's name (never its Total, a press target of its own) by `dx`, in `steps` moves;
// `rest` ms of stillness before the release makes it a slow drag (no flick velocity).
async function drag(page: Page, row: Locator, x: number, dx: number, steps: number, rest: number) {
  const box = (await row.getByText(ONE, { exact: true }).boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y, { steps });
  if (rest) await page.waitForTimeout(rest);
  await page.mouse.up();
}

test('a tap on a line\'s Total reveals Edit and Remove, which were hidden under the line before', async ({ page }) => {
  await signIn(page);
  await addE2E1(page);
  const row = stripRow(page, ONE);
  await expectHidden(row);
  await row.getByTestId('cart-line-total').click();
  await expectRevealed(row);
});

test('Edit on the strip opens the line editor for that line', async ({ page }) => {
  await signIn(page);
  await addE2E1(page);
  const row = stripRow(page, ONE);
  await expect(page.getByTestId('line-record-editor')).toHaveCount(0);
  await row.getByTestId('cart-line-total').click();
  await expectRevealed(row);
  await row.getByTestId('cart-line-edit').click();
  const editor = page.getByTestId('line-record-editor');
  await expect(editor).toBeVisible();
  await expect(editor).toHaveAccessibleName(`Edit ${ONE}`);
  await expect(editor.getByText(`Edit ${ONE}`, { exact: true })).toBeVisible();
  // Edit puts the line back over the strip.
  await expectHidden(row);
});

test('Remove on the strip removes that line only, and the cart total drops to the other line\'s', async ({ page }) => {
  await signIn(page);
  await addE2E1(page);
  // The cart's total is on its Checkout button ("Checkout €2.50"); the footer has no Total row.
  const total = page.getByTestId('cart-checkout');
  await expect(stripRow(page, ONE)).toHaveCount(1);
  const oneOnly = await total.textContent();
  await addBySku(page, 'E2E-2');
  await expect(stripRow(page, TWO)).toHaveCount(1);
  await expect(total).not.toHaveText(oneOnly!);
  const row = stripRow(page, TWO);
  await row.getByTestId('cart-line-total').click();
  await expectRevealed(row);
  await row.getByTestId('cart-line-remove').click();
  await expect(stripRow(page, TWO)).toHaveCount(0);
  await expect(page.getByRole('button', { name: `Edit quantity of ${TWO}`, exact: true })).toHaveCount(0);
  await expect(stripRow(page, ONE)).toHaveCount(1);
  await expect(total).toHaveText(oneOnly!);
});

test('a slow drag to the left of three quarters of the strip\'s width reveals the actions and keeps the line', async ({ page }) => {
  await signIn(page);
  await addE2E1(page);
  const row = stripRow(page, ONE);
  await expectHidden(row);
  const strip = (await row.getByTestId('cart-line-strip-actions').boundingBox())!;
  // Open needs more than half the strip; remove needs the larger of the strip plus 56 px and 60% of the row.
  const name = (await row.getByText(ONE, { exact: true }).boundingBox())!;
  await drag(page, row, name.x + name.width / 2, -Math.round(strip.width * 0.75), 12, 200);
  await expectRevealed(row);
  await expect(stripRow(page, ONE)).toHaveCount(1);
});

// On the web the gesture ends, and the line springs back, once the pointer leaves the cart, so the drag runs from the
// name's right-hand side (65% across the row) to the row's left edge: more than 60% of the row, the remove point.
test('a long, fast drag to the left across the row removes the line', async ({ page }) => {
  await signIn(page);
  await addE2E1(page);
  const row = stripRow(page, ONE);
  const box = (await row.boundingBox())!;
  await expectHidden(row);
  await drag(page, row, box.x + box.width * 0.65, -Math.round(box.width * 0.64), 6, 0);
  await expect(stripRow(page, ONE)).toHaveCount(0);
  await expect(page.getByTestId('cart-empty')).toBeVisible();
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('a tap on a line\'s Total in the Cart tab reveals Edit and Remove', async ({ page }) => {
    await signIn(page);
    await addE2E1(page);
    await cartTab(page).click();
    const row = stripRow(page, ONE);
    await expectHidden(row);
    await row.getByTestId('cart-line-total').tap();
    await expectRevealed(row);
  });
});
