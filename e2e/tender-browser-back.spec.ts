import { expect, type Page } from '@playwright/test';
import { addE2E1, cartLineQuantity, cartTab, openArea, signIn, tenderCash, test } from './helpers';

// On a phone Checkout covers the screen, so the browser's Back does what its ✕ does. The sale's command is aborted, so
// store stock is untouched.
test.use({ viewport: { width: 390, height: 844 } });

const pane = (page: Page) => page.getByTestId('tender-pane');
const question = (page: Page) => page.getByTestId('tender-cancel-view');
// The browser's place in the tab's history. Checkout's own step has the till page's address, so only this tells them apart.
const place = (page: Page) => page.evaluate(() => (window as unknown as { navigation: { currentEntry: { index: number } } })
  .navigation.currentEntry.index);
// The app takes its own step back a moment after Checkout has closed. A Back pressed before that only takes that step.
const atTill = (page: Page, till: number) => expect.poll(() => place(page)).toBe(till);
// Where nothing may change, or another area comes and goes, there is no such sign to wait for.
const settle = (page: Page) => page.waitForTimeout(500);

async function start(page: Page) {
  await signIn(page);
  await page.route('**/tally/v1/commands', route => route.abort());
  // Two loads give the till page a page of the till before it.
  await page.goto('/orders');
  await expect(page.getByPlaceholder('Search Orders', { exact: true })).toBeVisible();
  // Orders still writes its address just after it appears. A load that starts right then can leave that entry with the next page's address.
  await settle(page);
  await page.goto('/');
  await expect(page.getByText(/Up to date · /)).toBeVisible();
  await addE2E1(page);
  await cartTab(page).click();
  const till = await place(page);
  await openCheckout(page);
  return till;
}
async function openCheckout(page: Page) {
  await page.getByTestId('cart-checkout').click();
  await expect(pane(page)).toBeVisible();
}
async function expectCart(page: Page) {
  await expect(pane(page)).toHaveCount(0);
  await expect(page.getByTestId('cart-checkout')).toBeVisible();
  await expect(cartLineQuantity(page, 'E2E product 1')).toHaveText('1');
  await expect(page).toHaveURL(/:\d+\/\?tab=cart$/);
}

test("Back closes an unpaid Checkout each time, and after ✕ it leaves the till page", async ({ page }) => {
  const till = await start(page);
  for (let press = 0; press < 2; press++) {
    await page.goBack();
    await expectCart(page);
    await atTill(page, till);
    await openCheckout(page);
  }
  await page.getByTestId('tender-close').click();
  await expectCart(page);
  await atTill(page, till);
  await page.goBack();
  await expect(page).toHaveURL(/:\d+\/$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/orders$/);
});

test('Back asks before a part-paid Checkout closes, and again after the payment is kept', async ({ page }) => {
  await start(page);
  await page.getByTestId('tender-method-cash').click();
  const keypad = page.getByTestId('tender-keypad');
  for (const key of ['Clear', '1', '0', '0']) await keypad.getByRole('button', { name: key, exact: true }).click();
  await page.getByTestId('tender-take').click();
  await expect(page.getByTestId('tender-ledger')).toContainText('1.00');
  for (let press = 0; press < 2; press++) {
    await page.goBack();
    await expect(question(page)).toContainText('1.00');
    // A second Back neither answers the question nor leaves the page.
    await page.goBack();
    await settle(page);
    await expect(question(page)).toBeVisible();
    await page.getByTestId('tender-cancel-keep').click();
    await expect(question(page)).toHaveCount(0);
    await expect(page.getByTestId('tender-ledger')).toContainText('1.00');
  }
  await page.goBack();
  await page.getByTestId('tender-cancel-confirm').click();
  await expectCart(page);
});

test('the paid screen has no step: Back leaves the till page', async ({ page }) => {
  const till = await start(page);
  await tenderCash(page, 'exact');
  await expect(page.getByTestId('paid-pane')).toBeVisible();
  await atTill(page, till - 1); // The cart's step is taken back too.
  await page.goBack();
  await expect(page).toHaveURL(/\/orders$/);
});

test('Back and the POS button from Orders opened over Checkout show Checkout, and the next Back the cart', async ({ page }) => {
  await start(page);
  for (const way of ['Back', 'POS']) {
    // A phone's Checkout has no menu; the Orders shortcut opens the area over it.
    await page.keyboard.press('Alt+KeyO');
    await expect(page).toHaveURL(/\/orders$/);
    await settle(page);
    if (way === 'Back') await page.goBack();
    else await openArea(page, 'POS');
    await expect(pane(page)).toBeVisible();
    await expect(page).toHaveURL(/:\d+\/\?tab=cart$/);
    await settle(page);
  }
  await page.goBack();
  await expectCart(page);
});
