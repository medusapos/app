import { expect } from '@playwright/test';
import { adminToken, expectSalesSynced, inventoryLevel, openArea, sellBySku, setInventoryLevel, signIn, test } from './helpers';

test.use({ viewport: { width: 1280, height: 800 } });
// The Edit tab saves row by row, so leaving with text typed and not saved asks first. The sale's stock is put back.
test('closing an order with a typed note asks before it is lost', async ({ page }) => {
  const token = await adminToken();
  const start = await inventoryLevel(token, 'E2E-2');
  try {
    await signIn(page);
    await sellBySku(page, ['E2E-2'], 'exact');
    await expectSalesSynced(page);
    await openArea(page, 'Orders');
    const row = page.getByRole('button', { name: /^Open order / }).first();
    const sheet = page.getByTestId('order-detail-sheet'), question = page.getByTestId('order-edit-discard');
    const note = sheet.getByTestId('order-detail-edit-form-note-input');
    await row.click();
    await sheet.getByTestId('order-detail-tab-edit').click();
    await expect(note).toHaveValue('');
    await note.fill('Ring the side bell');
    const keepEditing = async () => {
      await expect(question).toContainText('Discard changes?');
      await question.getByRole('button', { name: 'Keep editing', exact: true }).click();
      await expect(question).toHaveCount(0);
      await expect(note).toHaveValue('Ring the side bell');
    };
    await page.mouse.click(100, 400); // Outside the sheet, which is at most 640 px wide on the right.
    await keepEditing();
    await page.keyboard.press('Escape');
    await keepEditing();
    await sheet.getByTestId('order-detail-tab-view').click();
    await keepEditing();
    await sheet.getByTestId('order-detail-dismiss').click();
    await question.getByRole('button', { name: 'Discard', exact: true }).click();
    await expect(question).toHaveCount(0);
    await expect(sheet).toHaveCount(0);
    await row.click();
    await sheet.getByTestId('order-detail-tab-edit').click();
    await expect(note).toHaveValue('');
  } finally {
    const now = await inventoryLevel(token, 'E2E-2');
    if (now.stockedQuantity !== start.stockedQuantity) await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
  }
});
