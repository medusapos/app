import { expect, type Page } from '@playwright/test';
import { addE2E1, adminToken, appliedResponse, backend, captureSales, cartTaxRow, completeSale, inventoryLevel, ordersByClientId, saleResults, setInventoryLevel, signIn, startTender, tenderCash, test } from './helpers';

// The owner changes the Danish default rate in Medusa while the till is open. The till reads its rates again at the end
// of each sale, so the sale after that charges the new rate; a sale paid at the old one says that the store's total is
// different. E2E-1 is €2.00 before tax: €2.50 at 25 %, €2.20 at 10 %. Restores the rate and E2E-1's stock in `finally`.

type TaxRate = { id: string; rate: number; is_default: boolean };
type TaxRegion = { country_code: string; province_code: string | null; tax_rates: TaxRate[] };

async function adminFetch(token: string, path: string, body?: unknown) {
  const response = await fetch(`${backend}${path}`, { method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  return response.json();
}

async function danishRate(token: string): Promise<TaxRate> {
  const { tax_regions } = await adminFetch(token, '/admin/tax-regions?limit=100&order=id&fields=*tax_rates,*tax_rates.rules');
  const denmark = (tax_regions as TaxRegion[]).find((region) => region.country_code === 'dk' && region.province_code === null)!;
  return denmark.tax_rates.find((rate) => rate.is_default)!;
}

/** The till's own read of the Danish rates (the connector's; Settings' has no parent_id). */
const ratesRead = (page: Page) => page.waitForResponse((response) => response.request().method() === 'GET' && response.ok()
  && response.url().includes('/admin/tax-regions?country_code=dk') && response.url().includes('parent_id'));

/** Pays the open cart in cash; the store's answer to it, and the till's read of the rates at its end. */
async function pay(page: Page) {
  const applied = appliedResponse(page);
  const read = ratesRead(page);
  await startTender(page, 'cash');
  await tenderCash(page, 'exact');
  await completeSale(page);
  const [response] = await Promise.all([applied, read]);
  const [result] = await saleResults(response);
  return result as { warnings?: { code: string; serverMinor?: number }[] };
}

const newSale = (page: Page) => page.getByRole('button', { name: 'New sale', exact: true }).click();
const mismatch = (warnings: { code: string }[] = []) => warnings.filter(({ code }) => code === 'total_mismatch');

test.use({ viewport: { width: 1280, height: 800 } });

let token: string;
let rate: TaxRate;
let level: Awaited<ReturnType<typeof inventoryLevel>>;
test.beforeEach(async () => {
  token = await adminToken();
  rate = await danishRate(token);
  expect(rate.rate).toBe(25);
  level = await inventoryLevel(token, 'E2E-1');
});
const setRate = (value: number) => adminFetch(token, `/admin/tax-rates/${rate.id}`, { rate: value });
async function restore() {
  await setRate(rate.rate);
  await setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity);
  expect.soft((await danishRate(token)).rate, 'Danish rate restored').toBe(rate.rate);
}

test('the end of a sale reads the changed rate, and the next sale charges what the store does', async ({ page }) => {
  try {
    const sales = captureSales(page);
    await signIn(page);
    await addE2E1(page);
    await expect(page.getByTestId('cart-checkout')).toHaveText('Checkout €2.50');
    expect(mismatch((await pay(page)).warnings)).toEqual([]);
    await newSale(page);

    // Nothing is pressed in the till: the second sale still has the old rate, and its end reads the new one.
    await setRate(10);
    await addE2E1(page);
    await expect(page.getByTestId('cart-checkout')).toHaveText('Checkout €2.50');
    expect(mismatch((await pay(page)).warnings)).toHaveLength(1);
    await page.getByTestId('total-differs-close').click();
    await newSale(page);

    await addE2E1(page);
    await expect(page.getByTestId('cart-checkout')).toHaveText('Checkout €2.20');
    await expect(cartTaxRow(page)).toContainText('10%');
    await expect(cartTaxRow(page)).toContainText('€0.20');
    expect(mismatch((await pay(page)).warnings)).toEqual([]);
    await expect(page.getByTestId('total-differs-toast')).toHaveCount(0);

    const payloads = [...sales.values()];
    expect(payloads.map(({ totalMinor, taxMinor }) => [totalMinor, taxMinor])).toEqual([[250, 50], [250, 50], [220, 20]]);
    const order = (await ordersByClientId(token)).find(({ metadata }) => metadata.tally_client_id === payloads[2].clientOrderId)!;
    expect(Math.round(order.total * 100)).toBe(220);
  } finally {
    await restore();
  }
});

test('a rate changed under an open cart: the sale keeps its total, and the till names both totals', async ({ page }) => {
  try {
    const sales = captureSales(page);
    await signIn(page);
    await addE2E1(page);
    await setRate(10);
    await expect(page.getByTestId('cart-checkout')).toHaveText('Checkout €2.50');
    expect(mismatch((await pay(page)).warnings)).toMatchObject([{ serverMinor: 220 }]);

    const [payload] = [...sales.values()];
    const order = (await ordersByClientId(token)).find(({ metadata }) => metadata.tally_client_id === payload.clientOrderId)!;
    const toast = page.getByTestId('total-differs-toast');
    await expect(toast).toContainText(`Order #${order.display_id}: the customer paid €2.50, the store's total is €2.20.`);
    await newSale(page);
    await expect(toast).toBeVisible();
    await page.getByTestId('total-differs-open').click();
    await expect(page.getByTestId('order-detail-sheet').getByTestId('order-detail')).toBeVisible();
    await expect(toast).toHaveCount(0);
  } finally {
    await restore();
  }
});
