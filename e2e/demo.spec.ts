import { expect } from '@playwright/test';
import { closeOrderDetail, completeSale, expectSalesSynced, openArea, openRegister, openRegisterPanel, refundInModal, startTender, tenderCash, test } from './helpers';
import { productTiles } from './helpers';

const products = /Up to date · \d[\d,.  ]* products/;
const timeout = process.env.E2E_BACKEND_URL !== undefined ? 5 * 60_000 : undefined;

test('one click on /demo reaches the POS with products', async ({ page }) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto('/demo');
  await expect(page.getByRole('heading', { name: 'Medusa POS demo store', exact: true })).toBeVisible();
  await expect(page.getByText('cashier@demo.medusapos.com · demo1234', { exact: true })).toBeVisible();
  await expect(page.getByText('manager@demo.medusapos.com · demo1234', { exact: true })).toBeVisible();
  await page.getByTestId('demo-enter-cashier').click();
  await expect(page.getByText(products)).toBeVisible({ timeout });
  await expect(page.getByText('Set up this till', { exact: true })).not.toBeVisible();
  await expect(page.getByTestId('demo-banner')).toHaveCount(0);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('signed-out demo Quick start opens the docs and keeps What to try visible', async ({ page }) => {
  await page.addInitScript(() => {
    (window as any).__opened = [];
    window.open = (u?: string | URL) => { (window as any).__opened.push(String(u)); return null; };
  });
  await page.goto('/demo');
  await page.getByTestId('demo-quick-start').click();
  expect(await page.evaluate(() => (window as any).__opened)).toEqual(['https://medusapos.com/docs/quick-start']);
  for (const item of [
    'Ring up a sale and take cash or card',
    'Split a payment: part card, the rest cash (Split payment at checkout)',
    'Attach a customer to a sale: search one, or add a new one',
    'Park a sale with +, then resume it from its tab',
    "Change a line's price in the cart",
    'Add a fee, shipping or a custom item to a sale (Add charge in the cart)',
    'Close the register with a cash count',
  ]) await expect(page.getByText(`• ${item}`, { exact: true })).toBeVisible();
});

test('signed in as the demo cashier, each What to try action has its control', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter-cashier').click();
  await expect(page.getByText(products)).toBeVisible({ timeout });
  // D0: the demo cashier's till is bound to its own register by itself, so the open card shows with no picker.
  await expect(page.getByTestId('open-register-card')).toBeVisible();
  await expect(page.getByTestId('register-picker-row-register-1')).toHaveCount(0);
  const applied = await openRegister(page, undefined, true, false);
  expect(applied?.payload.registerId).toMatch(/^demo-/);
  await expect(productTiles(page).first()).toBeVisible();
  await productTiles(page).first().click();
  await expect(page.getByTestId('cart-footer')).toBeVisible();
  await expect(page.getByTestId('register-bar-open-panel')).toBeVisible();
  await openRegisterPanel(page);
  await expect(page.getByTestId('register-panel-close')).toBeVisible();
  // A single-register till's bar does not name its register, so its name shows first in the panel's title.
  await expect(page.getByTestId('register-panel-title')).toHaveText('Demo register');
  await page.getByTestId('register-panel-dismiss').click();
  await page.getByRole('button', { name: /^Customer: /, exact: true }).click();
  await expect(page.getByTestId('customer-dropdown')).toBeVisible();
  await expect(page.getByTestId('customer-dropdown').getByTestId('customer-dropdown-search')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('customer-dropdown')).toHaveCount(0);
  await page.getByTestId('cart-add-menu').click();
  await page.getByRole('menuitem', { name: 'Add Fee', exact: true }).click();
  await expect(page.getByTestId('charge-form')).toBeVisible();
  await page.getByTestId('charge-form').getByRole('button', { name: 'Cancel', exact: true }).click();
  // The one line's price opens v2's price keypad popover.
  const checkoutBefore = await page.getByTestId('cart-checkout').boundingBox();
  await page.getByTestId('price-popover-trigger').click();
  await expect(page.getByTestId('price-popover')).toBeVisible();
  await expect(page.getByTestId('price-popover-done')).toBeVisible();
  // It floats anchored to its trigger's end edge, shifted to stay inside the window, and the app keeps its height: compiled
  // from src, TallyUI's use-relative-position.web.ts stub (returns {}) put it in the page flow (metro.config.js redirects it).
  const triggerBox = (await page.getByTestId('price-popover-trigger').boundingBox())!;
  expect(await page.getByTestId('price-popover').evaluate((el) => getComputedStyle(el).position)).toBe('absolute');
  const viewport = page.viewportSize()!;
  await expect.poll(async () => {
    const box = await page.getByTestId('price-popover').boundingBox();
    return !!box && Math.abs(box.x + box.width - (triggerBox.x + triggerBox.width)) < 1 && box.y + box.height <= viewport.height + 1;
  }).toBe(true);
  expect(await page.getByTestId('cart-checkout').boundingBox()).toEqual(checkoutBefore);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('price-popover')).toHaveCount(0);
  await page.getByTestId('new-sale-tab').click();
  await expect(page.getByTestId(/^open-sale-tab-.*-who$/)).toBeVisible();
  await page.getByTestId(/^open-sale-tab-.*-who$/).click();
  await page.getByTestId('cart-checkout').click();
  await expect(page.getByTestId('tender-method-external')).toBeVisible();
  await expect(page.getByTestId('tender-method-cash')).toBeVisible();
  await expect(page.getByTestId('tender-take')).toBeVisible();
});

test('demo page works at phone width', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/demo');
  for (const [testID, label] of [['demo-enter-cashier', 'Enter the demo'], ['demo-enter-manager', 'Enter as manager']]) {
    const button = page.getByTestId(testID);
    await expect(button).toBeVisible();
    await expect(button).toHaveText(label);
    const box = await button.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  }
  // On a short window the whole card can be scrolled to, from its title to its last link.
  await page.setViewportSize({ width: 390, height: 600 });
  const title = page.getByRole('heading', { name: 'Medusa POS demo store', exact: true });
  const last = page.getByRole('link', { name: 'Sign in with another account', exact: true });
  await expect.poll(() => page.getByTestId('demo-scroll').evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 1 });
  await title.scrollIntoViewIfNeeded();
  await expect(title).toBeInViewport({ ratio: 1 });
  await last.click();
  await expect(page).toHaveURL(/\/login$/);
  await page.goto('/demo');
  await page.getByTestId('demo-enter-manager').click();
  await expect(page.getByText(products)).toBeVisible({ timeout });
});

test('sign-in screen links to the demo', async ({ page }) => {
  await page.goto('/login');
  await page.getByRole('link', { name: 'Try the demo', exact: true }).click();
  await expect(page).toHaveURL(/\/demo$/);
  await expect(page.getByRole('heading', { name: 'Medusa POS demo store', exact: true })).toBeVisible();
});

// The eight signed-in screens and the customer display load as one script right after the first screen
// (apps/expo/components/later-screens.ts).
const laterScreens = '**/later-screens-*.js';

test("the first screen does not wait for the till's code", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(laterScreens, async (route) => { await held; await route.continue(); });
  const asked = page.waitForRequest(laterScreens);
  await page.goto('/demo');
  await asked;
  await page.getByTestId('demo-enter-cashier').click();
  await expect(page.getByTestId('later-screen-loading')).toBeVisible({ timeout });
  release();
  await expect(page.getByText(products)).toBeVisible({ timeout });
  await expect(page.getByTestId('later-screen-loading')).toHaveCount(0);
});

test('a code file that is not there is a 404 nobody keeps, not the app', async ({ page }) => {
  await page.goto('/demo');
  const answer = (path: string) => page.evaluate(async url => {
    const response = await fetch(url);
    return { status: response.status, cache: response.headers.get('cache-control') };
  }, path);
  expect(await answer('/_expo/static/js/web/no-such-file-1446.js')).toEqual({ status: 404, cache: 'no-store' });
  expect(await answer('/no-such-file-1446.js')).toEqual({ status: 404, cache: 'no-store' });
  expect(await answer('/fonts/no-such-file-1446.ttf')).toEqual({ status: 404, cache: 'no-store' });
  expect((await answer('/orders')).status).toBe(200);
});

test('once the first screen has loaded, the till sells, prints, refunds and opens every area with every script request cut', async ({ page }) => {
  await page.addInitScript(() => {
    const counted = window as Window & { __prints?: number };
    counted.__prints = 0;
    window.print = () => { counted.__prints! += 1; };
  });
  const loaded = page.waitForResponse(laterScreens);
  await page.goto('/demo');
  expect((await loaded).ok()).toBe(true);
  await (await loaded).finished();
  const scripts: string[] = [];
  await page.route('**/_expo/static/js/**', (route) => { scripts.push(route.request().url()); return route.abort(); });

  await page.getByTestId('demo-enter-cashier').click();
  await expect(page.getByText(products)).toBeVisible({ timeout });
  await openRegister(page, undefined, true, false);
  await productTiles(page).first().click();
  await startTender(page, 'cash');
  await tenderCash(page, 'exact');
  await completeSale(page);
  await page.getByTestId('paid-print').click();
  await expect.poll(() => page.evaluate(() => (window as Window & { __prints?: number }).__prints)).toBe(1);
  await page.getByRole('button', { name: 'New sale', exact: true }).click();
  await expectSalesSynced(page);

  await openArea(page, 'Orders');
  await page.getByRole('button', { name: /^Open order / }).first().click();
  const sheet = page.getByTestId('order-detail-sheet');
  await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
  await sheet.getByTestId('order-detail-refund').click();
  // The refund also puts the sold unit back in stock.
  expect(await refundInModal(page, { reason: 'e2e refund with no scripts' })).toBeGreaterThan(0);
  await expect(sheet.getByTestId('order-detail-refunded')).toBeVisible({ timeout: 15_000 });
  await closeOrderDetail(page);

  for (const area of ['Products', 'Customers', 'Coupons', 'Reports', 'Settings', 'Store health']) {
    await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: area, exact: true }).click();
    await expect(page.getByRole('main', { name: area, exact: true })).toBeVisible();
  }
  expect(scripts).toEqual([]);
});

test('a till whose code could not load says so and loads it when the connection is back', async ({ page }) => {
  await page.route(laterScreens, (route) => route.abort());
  await page.goto('/demo');
  await page.getByTestId('demo-enter-cashier').click();
  await expect(page.getByTestId('later-screen-failed')).toBeVisible({ timeout });
  await page.evaluate(() => { (window as Window & { __sameDocument?: boolean }).__sameDocument = true; });
  await page.unroute(laterScreens);
  await page.evaluate(() => { window.dispatchEvent(new Event('online')); });
  await expect(page.getByText(products)).toBeVisible({ timeout });
  await expect(page.getByTestId('later-screen-failed')).toHaveCount(0);
  expect(await page.evaluate(() => (window as Window & { __sameDocument?: boolean }).__sameDocument)).toBe(true);
});
