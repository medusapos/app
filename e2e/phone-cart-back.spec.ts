import { expect, type Page } from '@playwright/test';
import { addE2E1, backend, cartLineQuantity, cartTab, openArea, productsTab, signIn, tenderCash, test } from './helpers';

// A phone's Cart tab has its own address and step. The sale's command is aborted, so store stock is untouched.
test.use({ viewport: { width: 390, height: 844 } });

const place = (page: Page) => page.evaluate(() => (window as unknown as { navigation: { currentEntry: { index: number } } }).navigation.currentEntry.index);
const atPlace = (page: Page, at: number) => expect.poll(() => place(page)).toBe(at);
async function expectCart(page: Page) {
  await expect(cartTab(page)).toHaveAttribute('aria-selected', 'true');
  await expect(cartLineQuantity(page, 'E2E product 1')).toHaveText('1');
  await expect(page).toHaveURL(/:\d+\/\?tab=cart$/);
}
async function expectProducts(page: Page) {
  await expect(productsTab(page)).toHaveAttribute('aria-selected', 'true');
  await expect(page).toHaveURL(/:\d+\/$/);
}
async function start(page: Page) {
  await signIn(page);
  await page.route('**/tally/v1/commands', route => route.abort());
  await page.goto('/orders');
  await expect(page.getByPlaceholder('Search Orders', { exact: true })).toBeVisible();
  await page.waitForTimeout(500); // Orders still writes its address.
  await page.goto('/');
  await expect(page.getByText(/Up to date · /)).toBeVisible();
  await addE2E1(page);
  // The till stores the sale a moment later; a reload before that would lose it.
  await expect.poll(() => page.evaluate(async base => (await (window as unknown as { __medusaposDumpAppStore: (url: string) => Promise<{ docs: { drafts: { data: string }[] } }> })
    .__medusaposDumpAppStore(base)).docs.drafts.some(({ data }) => JSON.parse(data).live && data.includes('E2E-1')), backend), { timeout: 10_000 }).toBe(true);
  const products = await place(page);
  await cartTab(page).click();
  await expectCart(page);
  return products;
}

test('a reload keeps the cart, Back shows Products, Forward the cart, and Back over Checkout the cart', async ({ page }) => {
  const products = await start(page);
  await page.reload();
  await expectCart(page);
  await page.goBack();
  await expectProducts(page);
  await page.goForward();
  await expectCart(page);
  await page.getByTestId('cart-checkout').click();
  await expect(page.getByTestId('tender-pane')).toBeVisible();
  await page.goBack();
  await expectCart(page);
  await atPlace(page, products + 1);
  await productsTab(page).click();
  await atPlace(page, products);
  await page.reload();
  await expectProducts(page);
});

for (const reload of [false, true]) {
  test(`after a cash sale from the cart${reload ? ' that was reloaded' : ''} one Back leaves the till`, async ({ page }) => {
    const products = await start(page);
    if (reload) await page.reload();
    await expectCart(page);
    await page.getByTestId('cart-checkout').click();
    await tenderCash(page, 'exact');
    await page.getByRole('button', { name: 'New sale', exact: true }).click();
    await expectProducts(page);
    await atPlace(page, products);
    await page.goBack();
    await expect(page).toHaveURL(/\/orders$/);
  });
}

test('the POS button from Orders shows the cart again, and Back then Products', async ({ page }) => {
  const products = await start(page);
  await openArea(page, 'Orders');
  await expect(page).toHaveURL(/\/orders$/);
  await openArea(page, 'POS');
  await expectCart(page);
  await atPlace(page, products + 1);
  await page.waitForTimeout(500);
  await page.goBack();
  await expectProducts(page);
});
