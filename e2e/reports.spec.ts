import { readFile } from 'node:fs/promises';
import { expect, type Page } from '@playwright/test';
import { finishClose } from './capture/rows';
import { adminToken, backend, closeOrderDetail, credentials, expectSalesSynced, inventoryLevel, openArea, refundInModal, sellBySku, setInventoryLevel, signIn, test,
  variantIdBySku } from './helpers';

async function openNewestSale(page: Page) {
  await openArea(page, 'Orders');
  await page.getByRole('button', { name: /^Open order / }).first().click();
  const sheet = page.getByTestId('order-detail-sheet');
  await expect(sheet.getByTestId('order-detail')).toBeVisible();
  return sheet;
}

// A shown amount in minor units (the e2e store's currency has two decimals), whatever its symbol and separators.
const minorOf = (text: string | null) => Number((text ?? '').replace(/\D/g, ''));

// The Refunds card's amount and its panel's count; the card reads "None in this period" until there is a refund.
async function refundsShown(page: Page): Promise<{ count: number; amountMinor: number }> {
  const card = page.getByTestId('card-refunds');
  await expect(card).toBeVisible();
  if (await card.getByTestId('card-refunds-none').count() > 0) return { count: 0, amountMinor: 0 };
  const amountMinor = minorOf(await card.getByTestId('card-refunds-figure').textContent());
  await page.getByTestId('card-refunds-open').click();
  const sheet = page.getByTestId('report-sheet');
  const cells = sheet.getByTestId('report-sheet-row').getByRole('cell');
  const count = Number(await cells.nth(1).textContent());
  expect(minorOf(await cells.nth(2).textContent())).toBe(amountMinor);
  await sheet.getByTestId('report-sheet-close').click();
  await expect(sheet).toHaveCount(0);
  return { count, amountMinor };
}

// The Where sold sheet's Online amount once the store read is done (0 with no Online row).
async function onlineShown(page: Page): Promise<number> {
  await expect(page.getByTestId('card-refunds')).toBeVisible();
  await expect(page.getByTestId('reports-refunds-reading')).toHaveCount(0);
  await page.getByTestId('card-where-sold-open').click();
  const sheet = page.getByTestId('report-sheet');
  const rows = sheet.getByTestId('report-sheet-row');
  await expect(rows.first()).toBeVisible();
  const online = rows.filter({ has: page.getByRole('cell', { name: 'Online', exact: true }) });
  const amountMinor = await online.count() ? minorOf(await online.getByRole('cell').nth(2).textContent()) : 0;
  await sheet.getByTestId('report-sheet-close').click();
  await expect(sheet).toHaveCount(0);
  return amountMinor;
}

// A store-front order through Medusa's store API (the publishable key, Europe, in-store pickup, the system payment
// provider): a web order no till rang. Returns its id and gross in minor units.
async function placeWebOrder(token: string, sku: string): Promise<{ id: string; totalMinor: number }> {
  const admin = { headers: { Authorization: `Bearer ${token}` } };
  const { regions } = await (await fetch(`${backend}/admin/regions?limit=100&fields=id,name`, admin)).json();
  const regionId = regions.find((entry: { name: string }) => entry.name === 'Europe').id;
  const { api_keys } = await (await fetch(`${backend}/admin/api-keys?type=publishable&fields=token,revoked_at`, admin)).json();
  const key = api_keys.find((entry: { revoked_at: string | null }) => !entry.revoked_at).token;
  const store = async (path: string, body?: unknown) => {
    const response = await fetch(`${backend}/store${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', 'x-publishable-api-key': key }, body: body === undefined ? undefined : JSON.stringify(body) });
    expect(response.ok, await response.clone().text()).toBeTruthy();
    return response.json();
  };
  const { cart } = await store('/carts', { region_id: regionId, email: `web-${crypto.randomUUID()}@example.com`, shipping_address:
    { first_name: 'Web', last_name: 'Order', address_1: 'Nyhavn 1', city: 'Copenhagen', postal_code: '1051', country_code: 'dk' } });
  await store(`/carts/${cart.id}/line-items`, { variant_id: await variantIdBySku(token, sku), quantity: 1 });
  const { shipping_options } = await store(`/shipping-options?cart_id=${cart.id}`);
  await store(`/carts/${cart.id}/shipping-methods`, { option_id: shipping_options[0].id });
  const { payment_collection } = await store('/payment-collections', { cart_id: cart.id });
  await store(`/payment-collections/${payment_collection.id}/payment-sessions`, { provider_id: 'pp_system_default' });
  const completed = await store(`/carts/${cart.id}/complete`, {});
  expect(completed.type, JSON.stringify(completed)).toBe('order');
  return { id: completed.order.id, totalMinor: Math.round(completed.order.total * 100) };
}

// v2's Print summary: the button closes the Sales filter row and prints the period's figures through the print frame.
test.describe('at 1280 × 800', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('E1: a register recount appears in its closure panel', async ({ page }) => {
    await signIn(page);
    await finishClose(page);
    await openArea(page, 'Reports');
    await page.getByTestId('register-strip-open-closures').click();
    const newest = page.getByRole('row').filter({ has: page.getByTestId(/^closure-row-.+-title$/) }).first();
    const corrected = page.getByTestId(`${await newest.getAttribute('data-testid')}-corrected`);
    await expect(corrected).toHaveCount(0);
    await newest.getByRole('button', { name: /^Recount closure #/ }).click();
    await page.getByTestId('closure-panel-recount').click();
    await page.getByTestId('recount-tender-cash').fill('101.25');
    await page.getByTestId('recount-reason').fill('E2E recount');
    await page.getByTestId('recount-save').click();
    await expect(page.getByTestId(/^closure-panel-correction-\d+$/).filter({ hasText: 'E2E recount' })).toBeVisible();
    await expect(corrected).toHaveText('Corrected');
  });

  test('the cashier menu lists today\'s signed-in cashier and nobody on a day with no sales or sign-ins', async ({ page }) => {
    await signIn(page);
    await openArea(page, 'Reports');
    const cashier = page.getByTestId('sales-filter-cashier');
    const options = page.getByTestId(/^sales-filter-cashier-option-/);
    await cashier.click();
    await expect(options).toHaveCount(2);
    await expect(options.first()).toHaveAttribute('data-testid', 'sales-filter-cashier-option-all');
    await expect(options.last()).toHaveAttribute('data-testid', `sales-filter-cashier-option-${credentials.email}`);
    await expect(options.last()).not.toContainText('@');
    await cashier.click();
    await page.getByTestId('sales-filter-period').click();
    await page.getByTestId('sales-filter-period-yesterday').click();
    await cashier.click();
    await expect(options).toHaveCount(1);
    await expect(options).toHaveAttribute('data-testid', 'sales-filter-cashier-option-all');
  });

  test('the Categories card shows a sold product\'s category before and after reload', async ({ page }) => {
    const token = await adminToken();
    const start = await inventoryLevel(token, 'E2E-1');
    try {
      await signIn(page);
      await sellBySku(page, ['E2E-1'], 'exact');
      await expectSalesSynced(page);
      await openArea(page, 'Reports');
      const card = page.getByTestId('card-categories');
      await expect(card).toContainText('Drinks');
      await page.reload();
      await expect(card).toContainText('Drinks', { timeout: 15_000 });
    } finally {
      const now = await inventoryLevel(token, 'E2E-1');
      if (now.stockedQuantity !== start.stockedQuantity) await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
    }
  });

  test('Top products narrows a mixed sale to Food and returns to All categories', async ({ page }) => {
    const token = await adminToken();
    const skus = ['E2E-1', 'E2E-3'];
    const levels = await Promise.all(skus.map((sku) => inventoryLevel(token, sku)));
    try {
      await signIn(page);
      await sellBySku(page, skus, 'exact');
      await expectSalesSynced(page);
      await openArea(page, 'Reports');
      await page.getByTestId('card-products-open').click();
      const sheet = page.getByTestId('report-sheet');
      const rows = sheet.getByTestId('report-sheet-row');
      const drink = rows.getByRole('cell', { name: 'E2E product 1', exact: true });
      await expect(drink).toBeVisible();
      const trigger = sheet.getByTestId('report-sheet-category');
      await trigger.click();
      await page.getByRole('menuitem', { name: 'Food', exact: true }).click();
      await expect(trigger).toHaveText('Food');
      await expect(rows).toHaveCount(1);
      await expect(rows.getByRole('cell').first()).toHaveText('E2E product 3');
      await expect(sheet.getByTestId('report-sheet-status')).toContainText('order');
      await trigger.click();
      await page.getByTestId('report-sheet-category-all').click();
      await expect(drink).toBeVisible();
    } finally {
      for (const [index, sku] of skus.entries()) {
        const start = levels[index];
        const now = await inventoryLevel(token, sku);
        if (now.stockedQuantity !== start.stockedQuantity) await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
      }
    }
  });

  test('Print summary sits on the filter row and prints the sales summary', async ({ page }) => {
    await signIn(page);
    await openArea(page, 'Reports');
    const button = page.getByTestId('reports-print-summary');
    await expect(button).toBeVisible();
    const filters = await page.getByTestId('sales-filters').boundingBox();
    const box = await button.boundingBox();
    expect(filters && box).toBeTruthy();
    // Same row: the button's vertical range overlaps the filters' first row (the bar's top 44 px, one control high).
    expect(box!.y).toBeLessThan(filters!.y + 44);
    expect(box!.y + box!.height).toBeGreaterThan(filters!.y);
    await button.click();
    const frame = page.frameLocator('#closure-print-frame');
    await expect(frame.locator('h2')).toHaveText('Sales summary');
    // The frame is 0 × 0 (printed, never shown), so read its text rather than its visibility.
    await expect(frame.locator('table.total th')).toHaveText('Total sales');
    await expect(frame.locator('h3').filter({ hasText: /^Cashiers$/ })).toHaveCount(0);
    await expect(frame.locator('h3').filter({ hasText: /^Registers$/ })).toHaveCount(0);
    await expect(page.getByTestId('reports-print-summary-error')).toHaveCount(0);
  });

  test('a Sales card opens its report in the side sheet, which prints it', async ({ page }) => {
    await signIn(page);
    await openArea(page, 'Reports');
    await page.getByTestId('card-products-open').click();
    const sheet = page.getByTestId('report-sheet');
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId('report-sheet-title')).toHaveText('Top products');
    await expect(sheet.getByTestId('report-sheet-status')).toBeVisible();
    await expect(sheet.getByTestId('report-sheet-export')).toBeVisible();
    await expect(sheet.getByTestId('report-sheet-print')).toBeVisible();
    await sheet.getByTestId('report-sheet-print').click();
    // v2's print sheet: Template and Printer above a preview of the page it prints.
    const printSheet = page.getByTestId('receipt-dialog');
    await expect(printSheet).toBeVisible();
    await expect(printSheet.getByTestId('print-sheet-template')).toContainText('Report');
    await expect(printSheet.getByTestId('print-sheet-printer')).toContainText('Browser print dialog');
    await expect(page.frameLocator('[data-testid="report-print-preview"]').locator('h1')).toHaveText('Top products');
    await expect(printSheet.getByTestId('receipt-print-button')).toHaveText('Print report');
    await printSheet.getByTestId('receipt-print-button').click();
    await expect(page.frameLocator('#closure-print-frame').locator('h1')).toHaveText('Top products');
    await expect(page.getByTestId('report-print-error')).toHaveCount(0);
    await printSheet.getByTestId('receipt-close-button').click();
    await expect(printSheet).toHaveCount(0);
    await sheet.getByTestId('report-sheet-close').click();
    await expect(page.getByTestId('report-sheet')).toHaveCount(0);
  });

  test('leaving an order out removes one line from the downloaded CSV', async ({ page }) => {
    await signIn(page);
    await page.route('**/tally/v1/commands', route => route.abort());
    await sellBySku(page, ['E2E-2'], 'exact');
    await openArea(page, 'Reports');
    await page.getByTestId('card-orders-open').click();
    const sheet = page.getByTestId('report-sheet');
    const first = sheet.getByTestId('report-sheet-tick').first();
    await expect(first).toBeChecked();
    const csvLines = async () => {
      const [download] = await Promise.all([page.waitForEvent('download'), sheet.getByTestId('report-sheet-export').click()]);
      const csv = await readFile((await download.path())!, 'utf8');
      return csv.trimEnd().split(/\r?\n/).length;
    };
    const before = await csvLines();
    await first.click();
    await expect(sheet.getByTestId('report-sheet-left-out')).toContainText('1 left out');
    expect(await csvLines()).toBe(before - 1);
    await sheet.getByTestId('report-sheet-close').click();
    await expect(sheet).toHaveCount(0);
  });

  test('leaving an order out takes it out of the cards until × counts it again', async ({ page }) => {
    await signIn(page);
    await page.route('**/tally/v1/commands', route => route.abort());
    await sellBySku(page, ['E2E-2'], 'exact');
    await sellBySku(page, ['E2E-2'], 'exact');
    await openArea(page, 'Reports');
    const figure = page.getByTestId('card-orders-figure');
    await expect.poll(async () => Number(await figure.textContent())).toBeGreaterThanOrEqual(2);
    const count = Number(await figure.textContent());
    await page.getByTestId('card-orders-open').click();
    await page.getByTestId('report-sheet-tick').first().click();
    await page.getByTestId('report-sheet-close').click();
    await expect(figure).toHaveText(String(count - 1));
    await expect(page.getByTestId('reports-orders-left-out')).toHaveText('1 order left out');
    await page.getByTestId('reports-orders-left-out-clear').click();
    await expect(figure).toHaveText(String(count));
    await page.getByTestId('card-orders-open').click();
    await page.getByTestId('report-sheet-tick-all').click();
    await page.getByTestId('report-sheet-close').click();
    await expect(page.getByText('Every order is left out', { exact: true })).toBeVisible();
  });

  // The store's refunds of the till's own sales fill the Refunds card (AUDIT 17, 19); E2E-1's stock is put back.
  test('a refunded sale shows in the Refunds card', async ({ page }) => {
    const token = await adminToken();
    const start = await inventoryLevel(token, 'E2E-1');
    try {
      await signIn(page);
      await sellBySku(page, ['E2E-1', 'E2E-1'], 'exact');
      await expectSalesSynced(page);
      await openArea(page, 'Reports');
      const hero = page.getByTestId('hero-total');
      await expect.poll(async () => minorOf(await hero.textContent())).toBeGreaterThan(0);
      // This browser's till holds only the sale above, so the store's other refunds never count here.
      const grossBefore = await hero.textContent();
      const before = await refundsShown(page);

      const sheet = await openNewestSale(page);
      await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
      await sheet.getByTestId('order-detail-refund').click();
      const refundMinor = await refundInModal(page, { reason: 'e2e reports refund' });
      expect(refundMinor).toBeGreaterThan(0);
      await expect(sheet.getByTestId('order-detail-refunded')).toBeVisible();
      await closeOrderDetail(page);

      await openArea(page, 'Reports');
      await expect.poll(async () => minorOf(await page.getByTestId('card-refunds-figure').textContent()), { timeout: 15_000 })
        .toBe(before.amountMinor + refundMinor);
      expect(await refundsShown(page)).toEqual({ count: before.count + 1, amountMinor: before.amountMinor + refundMinor });
      await expect(hero).toHaveText(grossBefore ?? '');
    } finally {
      const now = await inventoryLevel(token, 'E2E-1');
      if (now.stockedQuantity !== start.stockedQuantity) await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
    }
  });

  // ar2: the store's web orders count as Online in Where sold only; the web order is cancelled and E2E-1's stock put back.
  test('a store-front web order shows as Online in the Where sold card', async ({ page }) => {
    const token = await adminToken();
    const start = await inventoryLevel(token, 'E2E-1');
    let webId: string | undefined;
    try {
      await signIn(page);
      await sellBySku(page, ['E2E-1'], 'exact');
      await expectSalesSynced(page);
      await openArea(page, 'Reports');
      const hero = page.getByTestId('hero-total');
      await expect.poll(async () => minorOf(await hero.textContent())).toBeGreaterThan(0);
      const grossBefore = await hero.textContent();
      const before = await onlineShown(page);
      const web = await placeWebOrder(token, 'E2E-1');
      webId = web.id;
      expect(web.totalMinor).toBeGreaterThan(0);
      await page.reload();
      await expect.poll(() => onlineShown(page), { timeout: 20_000 }).toBe(before + web.totalMinor);
      await expect(page.getByTestId('card-where-sold')).toContainText('Online');
      await expect(hero).toHaveText(grossBefore ?? '');
    } finally {
      if (webId) await fetch(`${backend}/admin/orders/${webId}/cancel`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
      const now = await inventoryLevel(token, 'E2E-1');
      if (now.stockedQuantity !== start.stockedQuantity) await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
    }
  });
});
