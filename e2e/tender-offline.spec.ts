import { expect } from '@playwright/test';
import { completeSale, expectSalesSynced, signIn, startTender, test } from './helpers';

// v2's offline tender (docs getting-started/offline off-2/off-3): the tiles say the take is sent when back online, and a take asks first.
test('an offline take asks first; Cancel takes nothing, confirm takes and the sale is sent when the store is back', async ({ page, context }) => {
  test.setTimeout(5 * 60_000);
  await signIn(page);
  // E2E-2: other specs depend on E2E-1's stock.
  const search = page.getByPlaceholder('Search products', { exact: true });
  await search.fill('E2E-2');
  await search.press('Enter');
  await expect(search).toHaveValue('');
  await context.setOffline(true);
  await startTender(page, 'cash');
  await page.getByTestId('tender-quick-exact').click();
  await expect(page.getByTestId('tender-method-cash-sent-later')).toBeVisible();
  await expect(page.getByTestId('tender-method-external-sent-later')).toBeVisible();

  const dialog = page.getByTestId('tender-offline-confirm');
  await page.getByTestId('tender-take').click();
  await expect(dialog.getByText(/^Take .+ in Cash while offline\?$/)).toBeVisible();
  await page.getByTestId('tender-offline-confirm-cancel').click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId(/^tender-leg-/)).toHaveCount(0);
  await expect(page.getByTestId('tender-complete')).toBeDisabled();

  await page.getByTestId('tender-take').click();
  await page.getByTestId('tender-offline-confirm-confirm').click();
  await completeSale(page);
  // (a) Confirmation shows the paid amount while the sale awaits the store.
  await expect(page.getByTestId('paid-awaiting-figure')).toHaveText(/^Paid /);
  await expect(page.getByTestId('paid-awaiting-status')).toHaveText('Awaiting store · Cash');

  await context.setOffline(false);
  // As paid-awaiting.spec: the outbox's next attempt after reconnecting sends the sale.
  await expect(page.getByTestId('paid-awaiting')).toBeHidden({ timeout: 3 * 60_000 });
  await page.getByRole('button', { name: 'New sale', exact: true }).click();
  await expectSalesSynced(page, { timeout: 60_000 });
});
