import { expect } from '@playwright/test';
import { adminToken, chooseRefundQuantity, closeOrderDetail, expectSalesSynced, inventoryLevel, openArea, productSearchPlaceholder, sellBySku, setInventoryLevel, signIn, test } from './helpers';

test.use({ viewport: { width: 1280, height: 800 } });
// As in WCPOS v2, an order opened from the list has its own step in the browser's history. The sale's command is
// aborted, so it stays on the till and store stock is untouched.
test("the browser's Back closes an open order and leaves the list as it was", async ({ page }) => {
  await signIn(page);
  await page.route('**/tally/v1/commands', route => route.abort());
  await sellBySku(page, ['E2E-2'], 'exact');
  await openArea(page, 'Orders');
  const label = (await page.getByRole('button', { name: /^Open order / }).first().getAttribute('aria-label'))!;
  // The open dialog hides the screen behind it from label queries, so the search is found by its placeholder.
  const search = page.getByPlaceholder('Search Orders', { exact: true });
  const query = label.replace(/^Open order #?/, '');
  await search.fill(query);
  const sheet = page.getByTestId('order-detail-sheet');
  const open = async () => {
    await page.getByRole('button', { name: label, exact: true }).first().click();
    await expect(sheet).toBeVisible();
  };
  const closed = async () => {
    await expect(sheet).toHaveCount(0);
    await expect(page).toHaveURL(/\/orders$/);
  };
  await open();
  await page.goBack();
  await closed();
  await expect(search).toHaveValue(query);
  await page.goForward();
  await expect(sheet).toBeVisible();
  await closeOrderDetail(page);
  await closed();
  // Lets the close take its step back before the next Back; both steps read /orders, so nothing on the screen tells.
  await page.waitForTimeout(500);
  await page.goBack();
  await expect(page.getByPlaceholder(productSearchPlaceholder)).toBeVisible();
  await openArea(page, 'Orders');
  await open();
  await page.reload();
  await expect(sheet).toBeVisible();
  await page.goBack();
  await closed();
});

// As in WCPOS v2, Refund is a step of its own over the order. Nothing is refunded; the sale's stock is put back.
test("the browser's Back closes an unsent refund and shows the same order", async ({ page }) => {
  const token = await adminToken();
  const start = await inventoryLevel(token, 'E2E-2');
  try {
    await signIn(page);
    await sellBySku(page, ['E2E-2'], 'exact');
    await expectSalesSynced(page);
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    const sheet = page.getByTestId('order-detail-sheet'), modal = page.getByTestId('refund-modal');
    const refund = sheet.getByTestId('order-detail-refund');
    const quantity = modal.locator('[data-testid^="refund-qty-"]').first();
    await expect(refund).toBeVisible({ timeout: 15_000 });
    await refund.click();
    await chooseRefundQuantity(quantity, 1);
    await page.goBack();
    await expect(modal).toHaveCount(0);
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId('order-detail-refunded')).toHaveCount(0);
    await refund.click();
    await expect(quantity.getByText('0', { exact: true })).toBeVisible();
    await modal.getByTestId('refund-modal-dismiss').click();
    await expect(modal).toHaveCount(0);
    await page.waitForTimeout(500); // Lets the close take its step back, as above.
    await expect(sheet).toBeVisible();
    await page.goBack();
    await expect(sheet).toHaveCount(0);
    await expect(page).toHaveURL(/\/orders$/);
  } finally {
    const now = await inventoryLevel(token, 'E2E-2');
    if (now.stockedQuantity !== start.stockedQuantity) await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
  }
});

// Unsaved text and a receipt over its order each have a step of their own while they show. Only a note is typed, and it is
// never saved; the sale's stock is put back.
test("the browser's Back asks before a typed note is lost, and leaves a receipt for its order", async ({ page }) => {
  const token = await adminToken();
  const start = await inventoryLevel(token, 'E2E-2');
  try {
    await signIn(page);
    await sellBySku(page, ['E2E-2'], 'exact');
    await expectSalesSynced(page);
    await openArea(page, 'Orders');
    const row = page.getByRole('button', { name: /^Open order / }).first();
    const sheet = page.getByTestId('order-detail-sheet'), question = page.getByTestId('order-edit-discard');
    const note = sheet.getByTestId('order-detail-edit-form-note-input'), receipt = sheet.getByTestId('order-detail-receipt-view');
    const settle = () => page.waitForTimeout(500); // Lets the app take its steps back, as above.
    const onList = async () => {
      await expect(sheet).toHaveCount(0);
      await expect(page).toHaveURL(/\/orders$/);
    };
    const leavesList = async () => {
      await page.goBack();
      await expect(page.getByPlaceholder(productSearchPlaceholder)).toBeVisible();
    };
    const asks = async () => {
      await page.goBack();
      await settle();
      await expect(question).toContainText('Discard changes?');
      await expect(note).toHaveValue('Ring the side bell');
      await expect(page).toHaveURL(/\/orders\?saleId=[^&]+$/);
    };
    await row.click();
    await sheet.getByTestId('order-detail-tab-edit').click();
    await note.fill('Ring the side bell');
    await asks();
    await asks();
    await question.getByRole('button', { name: 'Keep editing', exact: true }).click();
    await expect(question).toHaveCount(0);
    await asks();
    await question.getByRole('button', { name: 'Discard', exact: true }).click();
    await settle();
    await onList();
    await leavesList();
    await openArea(page, 'Orders');
    await row.click();
    for (const leave of [() => page.goBack(), () => sheet.getByTestId('order-detail-dismiss').click(), () => page.goBack()]) {
      await sheet.getByTestId('order-detail-receipt').click();
      await expect(receipt).toBeVisible();
      await expect(page).toHaveURL(/&view=receipt$/);
      await leave();
      await settle();
      await expect(receipt).toHaveCount(0);
      await expect(sheet.getByTestId('order-detail-receipt')).toBeVisible();
      await expect(page).toHaveURL(/\/orders\?saleId=[^&]+$/);
    }
    await page.goBack();
    await onList();
    await leavesList();
  } finally {
    const now = await inventoryLevel(token, 'E2E-2');
    if (now.stockedQuantity !== start.stockedQuantity) await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
  }
});
