import { expect } from '@playwright/test';
import { signIn, startTender, tenderCash, test } from './helpers';

for (const status of [200, 400]) {
  test(status === 200 ? 'queued offline receipt is sent when online' : 'queued offline receipt shows the store refusal when online', async ({ page, context }) => {
    test.setTimeout(5 * 60_000);
    const requests: string[] = [];
    await page.route('**/receipt-email', route => {
      requests.push(route.request().url());
      return route.fulfill({ status, contentType: 'application/json', body: status === 200 ? '{}' : '{"message":"Invalid email address."}',
        headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' } });
    });
    await signIn(page);
    await context.setOffline(true);
    const search = page.getByPlaceholder('Search or scan barcode / SKU', { exact: true });
    await search.fill('E2E-2');
    await search.press('Enter');
    await expect(search).toHaveValue('');
    await startTender(page, 'cash');
    await tenderCash(page, 'exact');
    await page.getByRole('button', { name: 'Complete sale', exact: true }).click();
    await expect(page.getByTestId('paid-awaiting-status')).toHaveText('Awaiting store · Cash');

    await page.getByTestId('receipt-email-open').click();
    await page.getByTestId('receipt-email-field').fill('queued@example.com');
    await expect(page.getByTestId('receipt-email-send')).toHaveText('Send when online');
    await page.getByTestId('receipt-email-send').click();
    await expect(page.getByTestId('receipt-email-dialog')).toHaveCount(0);
    await expect(page.getByTestId('receipt-email-queued')).toHaveText('Receipt to queued@example.com is queued and sent when the till is online.');
    expect(requests).toEqual([]);

    await context.setOffline(false);
    if (status === 200) {
      await expect(page.getByTestId('receipt-email-sent')).toHaveText('Receipt sent to queued@example.com.', { timeout: 3 * 60_000 });
    } else {
      await expect(page.getByTestId('receipt-email-failed')).toHaveText("Couldn't send the receipt to queued@example.com: Invalid email address.", { timeout: 3 * 60_000 });
    }
    expect(requests).toHaveLength(1);
    expect(new URL(requests[0]).pathname).toMatch(/\/tally\/v1\/orders\/order_[^/]+\/receipt-email$/);
    await expect(page.getByTestId('receipt-email-queued')).toHaveCount(0);
    await page.getByRole('button', { name: 'New sale', exact: true }).click();
  });
}
