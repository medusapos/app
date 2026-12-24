import { expect, type Page } from '@playwright/test';
import { adminToken, backend, captureCommands, expectSalesSynced, inventoryLevel, openArea, sellBySku, setInventoryLevel, signIn, submitSignIn, test, variantIdBySku } from '../helpers';

// ADR 0023, "Who may use the POS", on a store with RBAC on: the users come from seed-e2e-rbac and the
// roles from the plugin's tally-pos-roles, as a store owner would create them.
const cashier = { email: 'pos-cashier@tally.test', password: 'e2e-password' };
const manager = { email: 'pos-manager@tally.test', password: 'e2e-password' };
const noPos = { email: 'no-pos@tally.test', password: 'e2e-password' };

// Signs in as `as`, syncs the catalogue, opens the register (openRegister asserts the store applied it)
// and sells E2E-1 for cash. The store must apply the sale, and no request the till made may answer 403.
// The till, Medusa's order and its payment must agree on 2.00 plus 25 % tax: with Medusa's field filter on, a role
// that can't read the tax rates sold at 2.00 (#1951).
async function signInAndSell(page: Page, as?: typeof cashier) {
  const refused: string[] = [];
  page.on('response', response => { if (response.status() === 403) refused.push(`${response.request().method()} ${response.url()}`); });
  const sales = captureCommands<{ totalMinor: number; taxMinor: number }>(page);
  await signIn(page, 'Europe', true, as);
  await sellBySku(page, ['E2E-1'], 'exact');
  await expectSalesSynced(page);
  expect(new Set(sales.map(({ id }) => id)).size).toBe(1);
  await expect.poll(() => sales.at(-1)?.status).toBe('applied');
  expect(refused, 'requests the store refused with 403').toEqual([]);
  expect(sales.at(-1)!.payload).toMatchObject({ totalMinor: 250, taxMinor: 50 });
  const response = await fetch(`${backend}/admin/orders?limit=1&order=-created_at&fields=total,tax_total,*payment_collections`, {
    headers: { Authorization: `Bearer ${await adminToken()}` },
  });
  const { orders: [order] } = await response.json();
  expect({ total: order.total, tax: order.tax_total, paid: order.payment_collections[0].captured_amount }).toEqual({ total: 2.5, tax: 0.5, paid: 2.5 });
}

// Refused by the /tally/v1/info probe, before any session: a later 403 (the store-settings read) would sign the
// till out with the same words, so the screen alone can't tell a refused sign-in from an admitted one.
test('a user with no POS role is refused at sign-in', async ({ page }) => {
  const admin: string[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/admin/')) admin.push(request.url()); });
  const info = page.waitForResponse(response => new URL(response.url()).pathname === '/tally/v1/info' && response.request().method() === 'GET');
  await submitSignIn(page, noPos);
  expect((await info).status()).toBe(403);
  await expect(page.getByText("This account can't use the POS. Ask the store owner for POS access.", { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page.getByText('Set up this till', { exact: true })).toHaveCount(0);
  expect(admin, 'requests after a refused sign-in').toEqual([]);
});

test('a POS cashier signs in, opens the register and sells', async ({ page }) => {
  await signInAndSell(page, cashier);
});

test('a POS manager signs in, opens the register and sells', async ({ page }) => {
  await signInAndSell(page, manager);
});

test('a super admin still signs in and sells', async ({ page }) => {
  await signInAndSell(page);
});

// Medusa's field filter leaves out what a role can't read and still answers 200, so compare with the owner's answer.
for (const [name, as] of [['cashier', cashier], ['manager', manager]] as const) {
  test(`a POS ${name} reads every product, tax and customer address field the owner reads`, async () => {
    const login = await fetch(`${backend}/auth/user/emailpass`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(as),
    });
    const { token } = await login.json();
    const owner = await adminToken();
    const post = async (path: string, body: object) => {
      const response = await fetch(`${backend}${path}`, {
        method: 'POST', headers: { Authorization: `Bearer ${owner}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    const { customer } = await post('/admin/customers', { email: `address-${name}-${Date.now()}@tally.test` });
    await post(`/admin/customers/${customer.id}/addresses`, { first_name: 'Ada', address_1: 'Main Street 1', city: 'Odense', country_code: 'dk' });
    for (const path of [
      '/admin/products?limit=5&order=id&fields=id,title,*variants,*variants.prices,*variants.options,*options,*options.values,*categories,*tags,*collection,*type',
      '/admin/tax-regions?limit=5&order=id&fields=*tax_rates,*tax_rates.rules',
      `/admin/customers/${customer.id}?fields=id,email,*addresses`,
    ]) {
      const read = async (bearer: string) => {
        const response = await fetch(`${backend}${path}`, { headers: { Authorization: `Bearer ${bearer}` } });
        expect(response.status).toBe(200);
        return response.json();
      };
      expect(await read(token)).toEqual(await read(owner));
    }
  });
}

// Row 78: the store says a POS cashier may not edit prices (nor orders), so the Regular price stays plain text.
test('a POS cashier sees the Regular price and the barcode as plain text, not inputs', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const permissions = page.waitForResponse(response => new URL(response.url()).pathname === '/tally/v1/permissions'
    && response.request().method() === 'GET');
  await signIn(page, 'Europe', true, cashier);
  await openArea(page, 'Products');
  const answer = await permissions;
  expect(answer.status()).toBe(200);
  expect((await answer.json()).permissions).toEqual({ editProducts: false, editOrders: false, editVariants: false });
  await page.getByTestId('products-settings-button').click();
  await expect(page.getByTestId('products-settings-column-regularPrice')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('products-settings-column-barcode').click();
  await page.getByTestId('products-settings-close').click();
  await expect(page.locator('[data-testid^="product-regular-price-"]').first()).toBeVisible();
  await expect(page.locator('[data-testid^="product-edit-basePrice-"]')).toHaveCount(0);
  // AUDIT 30: nor a variant's barcode.
  await expect(page.getByRole('main', { name: 'Products' }).getByText('2000000000011', { exact: true })).toBeVisible();
  await expect(page.getByTestId('product-edit-barcode')).toHaveCount(0);
});

// AUDIT 30: the plugin's "POS manager" role carries every permission the edits need, the till's own reads included.
test('a POS manager changes a price, a barcode and a stock count, and the store refuses nothing', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const token = await adminToken();
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const id = await variantIdBySku(token, 'E2E-4B');
  const stored = async (): Promise<{ product_id: string; barcode: string | null; prices: { id: string; amount: number; currency_code: string }[] }> => {
    const response = await fetch(`${backend}/admin/product-variants?id[]=${id}&fields=id,product_id,barcode,*prices`, { headers });
    expect(response.ok, await response.clone().text()).toBeTruthy();
    return (await response.json()).variants[0];
  };
  const before = await stored(), level = await inventoryLevel(token, 'E2E-4B');
  const base = before.prices.find(price => price.currency_code === 'eur')!;
  const refused: string[] = [];
  page.on('response', response => { if (response.status() === 403) refused.push(`${response.request().method()} ${response.url()}`); });
  try {
    await signIn(page, 'Europe', true, manager);
    await openArea(page, 'Products');
    await page.getByTestId('products-settings-button').click();
    await page.getByTestId('products-settings-column-barcode').click();
    await page.getByTestId('products-settings-close').click();
    await page.getByTestId('products-search').fill('E2E-4B');
    const row = page.getByTestId(`product-row-${id}`);
    const edit = async (field: string, busy: string, value: string) => {
      const input = row.getByTestId(field);
      await input.click();
      await expect(row.getByTestId(busy)).toHaveCount(0);
      await input.fill(value);
      await input.press('Enter');
    };
    await edit(`product-edit-basePrice-${id}`, `product-edit-busy-${id}`, (base.amount + 1).toFixed(2));
    await expect.poll(async () => (await stored()).prices.find(price => price.id === base.id)?.amount).toBe(base.amount + 1);
    await edit('product-edit-barcode', 'product-edit-busy', '2000000000998');
    await expect.poll(async () => (await stored()).barcode).toBe('2000000000998');
    await edit(`product-edit-stockOnHand-${id}`, `product-edit-stock-busy-${id}`, String(level.stockedQuantity + 1));
    await expect.poll(async () => (await inventoryLevel(token, 'E2E-4B')).stockedQuantity).toBe(level.stockedQuantity + 1);
    expect(refused, 'requests the store refused with 403').toEqual([]);
  } finally {
    // The stock first: a refused product write below must not leave the count changed.
    await setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity);
    const restored = await fetch(`${backend}/admin/products/${before.product_id}/variants/${id}`, { method: 'POST', headers,
      body: JSON.stringify({ barcode: before.barcode, prices: before.prices.map(price => ({ id: price.id, currency_code: price.currency_code, amount: price.amount })) }) });
    expect(restored.ok, await restored.clone().text()).toBeTruthy();
  }
});
