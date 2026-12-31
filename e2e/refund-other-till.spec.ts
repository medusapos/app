import { expect } from '@playwright/test';
import { adminToken, closeOrderDetail, expectSalesSynced, inventoryLevel, openArea, refundInModal, sellBySku, setInventoryLevel, signIn, test } from './helpers';

// Row 84: a till refunds a sale another till took, from the store order's sheet, through the same refund form (#569).
// Till B is a second browser context: fresh storage, so another device with no pos_orders of its own. E2E-1's stock
// (50) is shared across specs, so the test puts it back where it found it.
test.use({ viewport: { width: 1280, height: 800 } });

const minorOf = (text: string | null) => Number((text ?? '').replace(/\D/g, ''));

test("Another till's cash sale refunds in full from the store order's sheet; no second refund", async ({ page, browser, baseURL, storageState }) => {
  const token = await adminToken();
  const start = await inventoryLevel(token, 'E2E-1');
  const contextB = await browser.newContext({ baseURL, viewport: { width: 1280, height: 800 }, storageState });
  try {
    await signIn(page);
    const totalMinor = Math.round(await sellBySku(page, ['E2E-1'], 'exact') * 100);
    await expectSalesSynced(page);
    await expect.poll(async () => (await inventoryLevel(token, 'E2E-1')).stockedQuantity).toBe(start.stockedQuantity - 1);

    const tillB = await contextB.newPage();
    await signIn(tillB);
    await openArea(tillB, 'Orders');
    const newest = tillB.getByRole('button', { name: /^Open order / }).first();
    await newest.click();
    let sheet = tillB.getByTestId('store-order-detail-sheet');
    await expect(sheet.getByTestId('store-order-detail')).toBeVisible();
    await expect(tillB.getByTestId('order-detail-sheet')).toHaveCount(0);
    await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
    // The form offers what the till knows when it opens, so the read that says the sale was cash comes first.
    await expect(sheet.locator('[data-testid^="store-order-detail-payment-"]').first()).toContainText('Cash', { timeout: 15_000 });
    await sheet.getByTestId('order-detail-refund').click();
    await expect(tillB.getByTestId('refund-modal')).toBeVisible();
    await expect(tillB.getByTestId('refund-destination-original_method')).toHaveCount(0);
    const refunded = await refundInModal(tillB, { reason: "e2e refund another till's sale" });
    expect(refunded).toBe(totalMinor);
    await expect.poll(async () => (await inventoryLevel(token, 'E2E-1')).stockedQuantity).toBe(start.stockedQuantity);

    await closeOrderDetail(tillB, 'store');
    await newest.click();
    sheet = tillB.getByTestId('store-order-detail-sheet');
    await expect(sheet.getByTestId('store-order-detail')).toBeVisible();
    await expect.poll(async () => minorOf(await sheet.getByTestId('store-order-detail-refunded').textContent()), { timeout: 15_000 })
      .toBe(totalMinor);
    await expect(sheet.getByTestId('order-detail-refund')).toHaveCount(0);
  } finally {
    await contextB.close();
    const now = await inventoryLevel(token, 'E2E-1');
    if (now.stockedQuantity !== start.stockedQuantity) await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
  }
});
