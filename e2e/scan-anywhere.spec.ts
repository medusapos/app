import { expect } from '@playwright/test';
import { addE2E1, adminToken, backend, cartLine, cartLineQuantity, cartTab, completeSale, openArea, productsTab, resetSeedStock, signIn, startTender, tenderCash, test, wedgeScan } from './helpers';

// v2 scans anywhere in the POS (barcode-scanning, shot bs-1): on a non-phone window a keyboard-wedge scan adds with
// focus on a cart Pressable or on nothing, not only in the search box. Only the paid-scan test sells an item, and it restores the seed stock.
test.use({ viewport: { width: 1024, height: 768 } });

test('entering an EAN-13 twin adds the UPC-A product and clears the sale search', async ({ page }) => {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${await adminToken()}` };
  const response = await fetch(`${backend}/admin/product-variants?limit=1&sku[]=E2E-2&fields=id,product_id,barcode`, { headers });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  const { variants: [variant] } = await response.json();
  const setBarcode = (barcode: string | null) => fetch(`${backend}/admin/products/${variant.product_id}/variants/${variant.id}`, {
    method: 'POST', headers, body: JSON.stringify({ barcode }),
  });
  try {
    const updated = await setBarcode('036000291452');
    expect(updated.ok, await updated.clone().text()).toBeTruthy();
    await signIn(page);
    const search = page.getByPlaceholder('Search products', { exact: true });
    await search.fill('0036000291452');
    await search.press('Enter');
    await expect(cartLine(page, 'E2E product 2')).toBeVisible();
    await expect(search).toHaveValue('');
    const status = page.getByText(/Up to date · 5 products/);
    await expect(status).toBeVisible();
    await expect(status).not.toContainText(' matching');
  } finally {
    const restored = await setBarcode(variant.barcode);
    expect(restored.ok, await restored.clone().text()).toBeTruthy();
  }
});

test('a paid scan warns without pressing the focused New sale, and the next cart starts without the warning', async ({ page }) => {
  await signIn(page);
  const search = page.getByPlaceholder('Search products', { exact: true });
  await search.fill('E2E-2');
  await search.press('Enter');
  await expect(search).toHaveValue('');
  await startTender(page, 'cash');
  await tenderCash(page, 'exact');
  await completeSale(page);
  const newSale = page.getByRole('button', { name: 'New sale', exact: true });
  await newSale.focus();
  await expect(newSale).toBeFocused();
  await wedgeScan(page, 'E2E-2', { enter: true });
  await expect(newSale).toBeVisible();
  await expect(page.getByTestId('scan-toast')).toHaveText('This sale is already paid. Refund it to change its items.');
  await expect(page.getByRole('button', { name: 'Print receipt', exact: true })).toBeVisible();
  await newSale.click();
  await expect(page.getByTestId('cart-empty')).toBeVisible();
  await expect(page.getByTestId('scan-toast')).toHaveCount(0);
  await resetSeedStock(await adminToken());
});

test('a keyboard-wedge scan adds from anywhere on the wide sale screen, and an unknown code shows Barcode not found without adding', async ({ page }) => {
  await signIn(page);
  await addE2E1(page);

  // Set E2E-1 to quantity 2 in its quantity popover, which hands focus back to the line's quantity trigger on Done;
  // the scan's Enter must not also press that trigger.
  await page.getByRole('button', { name: 'Edit quantity of E2E product 1', exact: true }).click();
  await page.getByTestId('quantity-popover-keypad-key-2').click();
  await page.getByTestId('quantity-popover-done').click();
  await expect(page.getByTestId('quantity-popover')).toHaveCount(0);
  await expect(cartLineQuantity(page, 'E2E product 1')).toHaveText('2');
  await wedgeScan(page, 'E2E-2', { enter: true });
  await expect(cartLineQuantity(page, 'E2E product 2')).toHaveText('1');
  await expect(page.getByTestId('scan-toast')).toContainText('Added to cart');
  await expect(page.getByTestId('scan-toast')).toContainText('E2E product 2');
  await expect(cartLineQuantity(page, 'E2E product 1')).toHaveText('2');
  await expect(page.getByTestId('quantity-popover')).toHaveCount(0);

  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await wedgeScan(page, 'ZZZ-NOPE', { enter: true });
  await expect(page.getByTestId('scan-toast')).toContainText('Barcode not found');
  await expect(page.getByTestId('scan-toast')).toContainText('ZZZ-NOPE — not in this store');
  await expect(page.getByPlaceholder('Search products', { exact: true })).toHaveValue('ZZZ-NOPE');
  await expect(cartLineQuantity(page, 'E2E product 1')).toHaveText('2');
  await expect(cartLineQuantity(page, 'E2E product 2')).toHaveText('1');
});

// The search box has the focus when the till opens, so the first scan of a sale lands in it. Classic tones: sine = added, square = not.
test('a scan into the focused sale search sounds once, and a typed code stays silent', async ({ page }) => {
  await page.addInitScript((key) => {
    localStorage.setItem(key, JSON.stringify({ playSound: true }));
    const tones: string[] = [];
    (window as Window & { __tones?: string[] }).__tones = tones;
    const start = OscillatorNode.prototype.start;
    OscillatorNode.prototype.start = function (when?: number) { tones[tones.length] = this.type; start.call(this, when); };
  }, `medusapos.scanner.${backend.trim().replace(/\/+$/, '')}`);
  const tones = () => page.evaluate(() => (window as Window & { __tones?: string[] }).__tones);
  await signIn(page);
  const search = page.getByPlaceholder('Search products', { exact: true });
  await search.focus();

  await wedgeScan(page, 'E2E-2', { enter: true });
  await expect(cartLineQuantity(page, 'E2E product 2')).toHaveText('1');
  await expect(search).toHaveValue('');
  expect(await tones()).toEqual(['sine']);

  // Enter takes the focus out of the box on the web.
  await search.focus();
  await wedgeScan(page, 'ZZZ-NOPE', { enter: true });
  await expect(page.getByTestId('scan-toast')).toContainText('Barcode not found');
  expect(await tones()).toEqual(['sine', 'square']);

  await search.fill('');
  await search.pressSequentially('E2E-2', { delay: 80 });
  await search.press('Enter');
  await expect(cartLineQuantity(page, 'E2E product 2')).toHaveText('2');
  expect(await tones()).toEqual(['sine', 'square']);
});

test('Enter in the sale search on a code that matches nothing shows Barcode not found and keeps the code', async ({ page }) => {
  await signIn(page);
  const search = page.getByPlaceholder('Search products', { exact: true });
  await search.fill('ZZZ-NOPE');
  await search.press('Enter');
  await expect(page.getByTestId('scan-toast')).toContainText('Barcode not found');
  await expect(page.getByTestId('scan-toast')).toContainText('ZZZ-NOPE — not in this store');
  await expect(search).toHaveValue('ZZZ-NOPE');
});

test('Enter in the sale search on a product name keeps the search without a miss toast', async ({ page }) => {
  await signIn(page);
  const search = page.getByPlaceholder('Search products', { exact: true });
  await search.fill('E2E product 2');
  await search.press('Enter');
  await expect(page.getByTestId('scan-toast')).toHaveCount(0);
  await expect(search).toHaveValue('E2E product 2');
});

// v2 puts a scan on Orders into the Orders search, never the cart. It never sells.
test('a keyboard-wedge scan on Orders fills Search Orders and adds nothing to the cart', async ({ page }) => {
  await signIn(page);
  await addE2E1(page);
  await expect(cartLineQuantity(page, 'E2E product 1')).toHaveText('1');

  await openArea(page, 'Orders');
  const search = page.getByTestId('orders-search');
  await expect(search).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await wedgeScan(page, 'E2E-2', { enter: true });
  await expect(search).toHaveValue('E2E-2');
  await test.info().attach('orders-scan-search.png', { body: await page.screenshot(), contentType: 'image/png' });

  await openArea(page, 'POS');
  await expect(cartLineQuantity(page, 'E2E product 1')).toHaveText('1');
  await expect(cartLine(page, 'E2E product 2')).toHaveCount(0);
});

// Row 02f.4: on a phone (below 600 px) the Products view takes a wedge scan as the Cart view does, and stays on
// Products. Never sells.
test.describe('phone Products view', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('a keyboard-wedge scan adds from the phone Products view after a tile tap, and an unknown code shows Barcode not found', async ({ page }) => {
    await signIn(page);
    await expect(productsTab(page)).toHaveAttribute('aria-selected', 'true');
    // The tapped tile keeps focus in Chromium and activates on Enter; the scan's Enter must not also press it.
    await page.getByTestId('product-tile-E2E product 1').click();
    await expect(cartTab(page)).toHaveAccessibleName(/^Cart, 1 item$/);
    await expect(productsTab(page)).toHaveAttribute('aria-selected', 'true');
    await wedgeScan(page, 'E2E-2', { enter: true });
    await expect(page.getByTestId('scan-toast')).toContainText('Added to cart');
    await expect(page.getByTestId('scan-toast')).toContainText('E2E product 2');
    await expect(cartTab(page)).toHaveAccessibleName(/^Cart, 2 items$/);
    await expect(productsTab(page)).toHaveAttribute('aria-selected', 'true');

    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await wedgeScan(page, 'ZZZ-NOPE', { enter: true });
    await expect(page.getByTestId('scan-toast')).toContainText('Barcode not found');
    await expect(page.getByTestId('scan-toast')).toContainText('ZZZ-NOPE — not in this store');
    await expect(cartTab(page)).toHaveAccessibleName(/^Cart, 2 items$/);

    await cartTab(page).click();
    await expect(cartTab(page)).toHaveAttribute('aria-selected', 'true');
    await expect(cartLineQuantity(page, 'E2E product 1')).toHaveText('1');
    await expect(cartLineQuantity(page, 'E2E product 2')).toHaveText('1');
  });
});

// The wedge scan helper's own proof (#881): CDP stamps reach KeyboardEvent.timeStamp, so the page sees gapMs gaps however
// slowly the keys are sent.
test('wedgeScan stamps each key gapMs apart even when the sends are slow', async ({ page }) => {
  await signIn(page);
  await page.evaluate(() => {
    const seen: { key: string; at: number }[] = [];
    (window as Window & { __wedgeKeys?: typeof seen }).__wedgeKeys = seen;
    window.addEventListener('keydown', (event) => seen.push({ key: event.key, at: event.timeStamp }), true);
  });
  await wedgeScan(page, 'E2E-2', { gapMs: 10, enter: true, sendPauseMs: 60 });
  const seen = await page.evaluate(() => (window as Window & { __wedgeKeys?: { key: string; at: number }[] }).__wedgeKeys ?? []);
  expect(seen.map((k) => k.key)).toEqual(['E', '2', 'E', '-', '2', 'Enter']);
  const gaps = seen.slice(1).map((k, i) => k.at - seen[i].at);
  test.info().annotations.push({ type: 'gaps', description: gaps.join(',') });
  console.log(`wedgeScan gaps: ${gaps.join(',')}`);
  for (const gap of gaps) expect(Math.abs(gap - 10)).toBeLessThanOrEqual(1);
});

// CI run 47158119691 made deterministic: slow sends, hardware-stamped keys, nothing focused on the Sale screen.
// The keys arrive slower than their 10 ms stamps, but within two real-time limits (#1080): each key must land under
// WEDGE_END_OF_SCAN_MS (150, TU wedge-detector.ts) after the last, as the settle timer runs on real time, and the
// whole scan plus the helper's 100 ms back-date must stay inside keyTimeMs's 1000 ms event-age window. A 20 ms pause
// after each keyDown and keyUp keeps keys ~40-50 ms apart and the 6-key scan near 300 ms.
test('a wedge scan sent with slow sends still reaches the cart', async ({ page }) => {
  await signIn(page);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await wedgeScan(page, 'E2E-2', { enter: true, sendPauseMs: 20 });
  await expect(cartLineQuantity(page, 'E2E product 2')).toHaveText('1');
  await expect(cartLine(page, 'E2E product 2')).toHaveCount(1);
});
