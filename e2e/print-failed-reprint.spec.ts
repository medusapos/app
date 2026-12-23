import { expect } from '@playwright/test';
import { productSearchPlaceholder, sellBySku, signIn, startTender, test } from './helpers';

// As in WCPOS v2, Reprint on the notice of a failed automatic print opens that sale's receipt over the next sale. The
// sales' commands are aborted, so they stay on the till and store stock is untouched.
test.use({ viewport: { width: 1280, height: 800 } });

test('Reprint opens the finished sale\'s receipt, and the sale in progress is still there afterwards', async ({ page }) => {
  await page.addInitScript(() => { window.print = () => { throw new Error('No printer'); }; });
  await signIn(page);
  await page.route('**/tally/v1/commands', route => route.abort());
  // An earlier sale, so that Orders has more than one to choose from.
  await sellBySku(page, ['E2E-2'], 'exact');
  await page.getByTestId('cart-settings-button').click();
  await page.getByTestId('cart-settings-auto-show-receipt').click();
  await page.getByTestId('cart-settings-auto-print-receipt').click();
  await page.getByTestId('cart-settings-close').click();

  const add = async () => {
    const search = page.getByPlaceholder(productSearchPlaceholder);
    await search.fill('E2E-2');
    await search.press('Enter');
    await expect(search).toHaveValue('');
  };
  await add();
  await startTender(page, 'cash');
  // Not tenderCash: with the receipt screen off, the paid screen is gone again before the helper can see it.
  await page.getByTestId('tender-quick-exact').click();
  await page.getByTestId('tender-take').click();
  const notice = page.getByTestId('print-failed-toast');
  const offline = page.getByTestId('tender-offline-confirm-confirm');
  await expect(notice.or(offline).first()).toBeVisible();
  if (await offline.isVisible()) await offline.click();
  await expect(notice).toBeVisible();
  await add();
  await expect(page.getByTestId('cart-empty')).toBeHidden();

  await notice.getByTestId('print-failed-reprint').click();
  await expect(page).toHaveURL(/\/orders\?.*view=receipt/);
  const receipt = page.getByTestId('order-detail-receipt-view');
  const reference = (await receipt.getByTestId('receipt-order').innerText()).match(/[0-9A-Za-z]{8}/)![0];
  const saleId = new URL(page.url()).searchParams.get('saleId')!;
  expect(saleId.endsWith(reference)).toBe(true);

  await page.goBack();
  await expect(notice).toBeHidden();
  await expect(page.getByTestId('cart-empty')).toBeHidden();
});
