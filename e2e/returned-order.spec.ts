import { expect, type Locator, type Page } from '@playwright/test';
import { adminToken, backend, closeOrderDetail, expectSalesSynced, fulfilWebOrder, inventoryLevel, openArea, placeWebOrder, refundInModal, sellBySku,
  setInventoryLevel, signIn, test } from './helpers';

// TallyUI 6.62.0: an order read from Medusa after a return shows what was sold, on the sheet, on its reprint and in Reports.
// Medusa's own line totals cover only the units not returned, so before that a returned order read 0.00. E2E-1 is €2.00;
// Denmark's rate is 25 %: €2.50 with the tax added, and €2.00 (€0.40 of it tax) with the tax in the price. Each test puts
// the price preferences and E2E-1's stock back.
test.use({ viewport: { width: 1280, height: 800 } });

type Preference = { id: string; attribute: string; value: string; is_tax_inclusive: boolean };
const minorOf = (text: string | null) => Number((text ?? '').replace(/\D/g, ''));

async function adminFetch(token: string, path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(`${backend}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body) });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  return response.json();
}

/** Sets the euro's and Europe's price preference; the returned function puts both back as they were. */
async function setTaxInPrice(token: string, inclusive: boolean): Promise<() => Promise<void>> {
  const { regions } = await adminFetch(token, '/admin/regions?limit=100&fields=id,name');
  const europe = (regions as { id: string; name: string }[]).find(({ name }) => name === 'Europe')!.id;
  const { price_preferences: all } = await adminFetch(token, '/admin/price-preferences?limit=200') as { price_preferences: Preference[] };
  const undo: (() => Promise<unknown>)[] = [];
  for (const [attribute, value] of [['currency_code', 'eur'], ['region_id', europe]]) {
    const stored = all.find((entry) => entry.attribute === attribute && entry.value === value);
    if (stored) {
      await adminFetch(token, `/admin/price-preferences/${stored.id}`, { is_tax_inclusive: inclusive });
      undo.push(() => adminFetch(token, `/admin/price-preferences/${stored.id}`, { is_tax_inclusive: stored.is_tax_inclusive }));
    } else {
      const { price_preference } = await adminFetch(token, '/admin/price-preferences', { attribute, value, is_tax_inclusive: inclusive });
      undo.push(() => adminFetch(token, `/admin/price-preferences/${price_preference.id}`, undefined, 'DELETE'));
    }
  }
  return async () => { for (const put of undo) await put(); };
}

async function openNewestStoreOrder(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: /^Open order / }).first().click();
  const sheet = page.getByTestId('store-order-detail-sheet');
  await expect(sheet.getByTestId('store-order-detail')).toBeVisible();
  return sheet;
}

/** The sheet and the reprint name the whole sale; the refund stands beside it. */
async function expectSoldFigures(page: Page, sheet: Locator, sold: { total: string; tax: string; refunded: number }) {
  await expect.poll(async () => minorOf(await sheet.getByTestId('store-order-detail-refunded').textContent()), { timeout: 15_000 }).toBe(sold.refunded);
  await expect(sheet.getByTestId('order-detail-line-0')).toContainText('3');
  // Three of €2.00: with the tax added a line shows its net, and the Tax row stands beside it.
  await expect(sheet.getByTestId('order-detail-line-total-0')).toHaveText('€6.00');
  await expect(sheet.getByTestId('order-detail-total')).toContainText(sold.total);
  await expect(sheet.getByTestId('order-detail-tax')).toContainText(sold.tax);
  await sheet.getByTestId('order-detail-receipt').click();
  const receipt = page.getByTestId('store-order-receipt-view');
  await expect(receipt.getByLabel(/^Total: /)).toHaveAttribute('aria-label', `Total: ${sold.total}`);
  await expect(receipt).toContainText(sold.tax);
  await test.info().attach(`reprint-${sold.total}-refunded-${sold.refunded}`, { body: await page.screenshot(), contentType: 'image/png' });
  await sheet.getByRole('button', { name: /^Back/ }).first().click();
  await expect(receipt).toHaveCount(0);
}

/** The Online amount and count of the Where sold sheet, once the store's orders are read. */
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

for (const { name, inclusive, unit, total, tax } of [
  { name: 'tax added to the price', inclusive: false, unit: 250, total: '€7.50', tax: '€1.50' },
  { name: 'tax in the price', inclusive: true, unit: 200, total: '€6.00', tax: '€1.20' },
]) test.describe(name, () => {
  let token: string;
  let start: Awaited<ReturnType<typeof inventoryLevel>>;
  let putBack: (() => Promise<void>) | undefined;
  test.beforeEach(async () => {
    token = await adminToken();
    start = await inventoryLevel(token, 'E2E-1');
    putBack = await setTaxInPrice(token, inclusive);
  });
  test.afterEach(async () => {
    await putBack?.();
    putBack = undefined;
    await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
  });

  test('a partly and then fully returned sale shows as sold on another till and on its reprint', async ({ page, browser, baseURL, storageState }) => {
    const contextB = await browser.newContext({ baseURL, viewport: { width: 1280, height: 800 }, storageState });
    try {
      await signIn(page);
      expect(Math.round(await sellBySku(page, ['E2E-1', 'E2E-1', 'E2E-1'], 'exact') * 100)).toBe(3 * unit);
      await expectSalesSynced(page);

      const tillB = await contextB.newPage();
      await signIn(tillB);
      await openArea(tillB, 'Orders');
      let sheet = await openNewestStoreOrder(tillB);
      for (const { units, refunded } of [{ units: 1, refunded: unit }, { units: undefined, refunded: 3 * unit }]) {
        await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
        await sheet.getByTestId('order-detail-refund').click();
        await refundInModal(tillB, { units, reason: `e2e returned order, ${name}` });
        await closeOrderDetail(tillB, 'store');
        sheet = await openNewestStoreOrder(tillB);
        await expectSoldFigures(tillB, sheet, { total, tax, refunded });
      }
    } finally {
      await contextB.close();
    }
  });

  test('a returned web order counts in Reports as it was sold', async ({ page }) => {
    await signIn(page);
    await sellBySku(page, ['E2E-1'], 'exact');
    await expectSalesSynced(page);
    await openArea(page, 'Reports');
    const hero = page.getByTestId('hero-total');
    await expect.poll(async () => minorOf(await hero.textContent())).toBeGreaterThan(0);
    const heroBefore = await hero.textContent();
    const before = await onlineShown(page);

    const web = await placeWebOrder(token, 'E2E-1', 2);
    await fulfilWebOrder(token, web.id);
    const { order } = await adminFetch(token, `/admin/orders/${web.id}?fields=display_id,payment_collections.payments.id`);
    await adminFetch(token, `/admin/payments/${order.payment_collections[0].payments[0].id}/capture`, {});
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: `Open order #${order.display_id}`, exact: true }).click();
    const sheet = page.getByTestId('store-order-detail-sheet');
    await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
    await sheet.getByTestId('order-detail-refund').click();
    expect(await refundInModal(page, { units: 1, reason: `e2e returned web order, ${name}` })).toBe(unit);
    await closeOrderDetail(page, 'store');

    await openArea(page, 'Reports');
    await page.reload();
    await expect.poll(() => onlineShown(page), { timeout: 20_000 }).toBe(before + web.totalMinor);
    // The till's own figures stay: no web order counts among them.
    await expect(hero).toHaveText(heroBefore ?? '');
  });
});
