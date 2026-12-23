import { expect } from '@playwright/test';
import { openArea, sellBySku, signIn, test } from './helpers';

// As in WCPOS v2, the receipt opened in Orders has its own address, so a reload shows it again. The sale's command is
// aborted, so it stays on the till and store stock is untouched.
test.use({ viewport: { width: 1280, height: 800 } });

test('a reload brings back the receipt, and Back leaves the order details for the next reload', async ({ page }) => {
  await signIn(page);
  await page.route('**/tally/v1/commands', route => route.abort());
  await sellBySku(page, ['E2E-2'], 'exact');
  await openArea(page, 'Orders');
  await page.getByRole('button', { name: /^Open order / }).first().click();
  const sheet = page.getByTestId('order-detail-sheet');
  await sheet.getByTestId('order-detail-receipt').click();
  const receipt = page.getByTestId('order-detail-receipt-view');
  const reference = await receipt.getByTestId('receipt-order').innerText();
  await expect(page).toHaveURL(/[?&]view=receipt/);

  await page.reload();
  await expect(receipt.getByTestId('receipt-order')).toHaveText(reference);

  await receipt.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(receipt).toBeHidden();
  await expect(sheet.getByTestId('order-detail-receipt')).toBeVisible();
  await expect(page).not.toHaveURL(/view=/);
  await page.reload();
  await expect(sheet.getByTestId('order-detail-receipt')).toBeVisible();
  await expect(receipt).toBeHidden();
});
