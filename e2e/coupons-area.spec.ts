import { expect } from '@playwright/test';
import { adminToken, backend, signIn, test } from './helpers';

// The read-only Coupons area (AUDIT 32): the rail's Coupons lists GET /tally/v1/promotions; Medusa Admin makes the codes.
async function createPromotion(token: string, code: string, amount: number, status: 'active' | 'inactive' = 'active'): Promise<{ code: string }> {
  const response = await fetch(`${backend}/admin/promotions`, { method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, type: 'standard', status, is_automatic: false, is_tax_inclusive: false,
      application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: amount, currency_code: 'eur' } }) });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  return (await response.json()).promotion;
}

test('the Coupons area lists a store code from the rail and finds it by search', async ({ page }) => {
  const { code } = await createPromotion(await adminToken(), `E2E-AREA-${Date.now()}`, 1);
  await signIn(page);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Coupons', exact: true }).click();
  await expect(page).toHaveURL(/\/coupons$/);
  const row = page.getByTestId(`coupon-row-${code}`);
  await expect(row).toBeVisible();
  await expect(page.getByTestId(`coupon-cell-${code}-amount`)).toHaveText('€1.00');
  await expect(page.getByTestId(`coupon-cell-${code}-type`)).toHaveText('Fixed amount');
  await expect(page.getByTestId(`coupon-cell-${code}-active`)).toHaveText('Active');
  await expect(page.getByTestId('coupons-admin-note')).toHaveText('Coupons are created and edited in Medusa Admin.');
  await page.getByTestId('coupons-search').fill(code);
  await expect(page.locator('[data-testid^="coupon-row-"]')).toHaveCount(1);
  await expect(row).toBeVisible();
  await expect(page.getByTestId('coupons-count')).toHaveText(/^Showing 1 of \d+\+?$/);
});

test('the Coupons area lists an inactive code as Inactive and opens it in Medusa Admin', async ({ page }) => {
  const { code } = await createPromotion(await adminToken(), `E2E-AREA-${Date.now()}`, 1, 'inactive');
  await signIn(page);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Coupons', exact: true }).click();
  await page.getByTestId('coupons-search').fill(code);
  await expect(page.getByTestId(`coupon-cell-${code}-active`)).toHaveText('Inactive');
  await expect(page.getByTestId(`coupon-open-${code}`)).toBeVisible();
});
