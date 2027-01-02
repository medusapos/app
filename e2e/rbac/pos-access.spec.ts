import { expect, type Page } from '@playwright/test';
import { adminToken, backend, captureCommands, expectSalesSynced, inventoryLevel, openArea, placeWebOrder, sellBySku, setInventoryLevel, signIn, submitSignIn, test, variantIdBySku } from '../helpers';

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

// What the till asks of an order: the connector's ORDER_FIELDS, and the addresses and payment times of order-billing.ts.
const orderFields = [
  'id,display_id,status,created_at,currency_code,email,customer_id,metadata,total,subtotal,tax_total,discount_total,discount_tax_total,credit_line_total,*customer,*items,*items.tax_lines,*shipping_methods,*shipping_methods.tax_lines,*payment_collections,*payment_collections.payments,*payment_collections.payments.refunds,*billing_address,*shipping_address,*items.adjustments,*shipping_methods.adjustments',
  'id,billing_address.first_name,billing_address.address_1,billing_address.phone,shipping_address.first_name,shipping_address.address_1,metadata,payment_collections.payments.id,payment_collections.payments.canceled_at,payment_collections.payments.captured_at,updated_at,items.id,items.thumbnail,status,currency_code,summary,credit_lines.amount,items.title,items.product_title,items.detail.return_requested_quantity',
];

// Medusa's field filter leaves out what a role can't read and still answers 200, so compare with the owner's answer.
for (const [name, as] of [['cashier', cashier], ['manager', manager]] as const) {
  test(`a POS ${name} reads every product, tax, customer address and order field the owner reads, payments apart`, async () => {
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
    const { id } = await placeWebOrder(owner, 'E2E-3');
    for (const fields of orderFields) {
      for (const path of [`/admin/orders?id[]=${id}&fields=${fields}`, `/admin/orders/${id}?fields=${fields}`]) {
        const read = async (bearer: string) => {
          const response = await fetch(`${backend}${path}`, { headers: { Authorization: `Bearer ${bearer}` } });
          expect(response.status).toBe(200);
          const body = await response.json();
          return body.order ?? body.orders[0];
        };
        const { payment_collections, ...order } = await read(owner);
        expect(payment_collections[0].payments).toHaveLength(1);
        // With the filter on, a POS role gets no payments.
        const collections = payment_collections.map(({ payments, ...collection }: { payments: object[] }) => collection);
        expect(await read(token)).toEqual(process.env.MEDUSA_FF_RBAC_FILTER_FIELDS !== 'true' ? { ...order, payment_collections }
          : path.startsWith(`/admin/orders/${id}`) ? { ...order, payment_collections: collections } : order);
      }
    }
    for (const path of [...['changes', 'line-items'].flatMap(route => [route, `${route}?fields=id`]), 'shipping-options']) { // The till asks for none of these.
      const { status } = await fetch(`${backend}/admin/orders/${id}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
      expect([path, status]).toEqual([path, 403]);
    }
  });
}

test('a POS cashier sees an order this till did not make, opens it and its receipt, and the store refuses no order read', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { id } = await placeWebOrder(await adminToken(), 'E2E-3');
  const refused: string[] = [];
  page.on('response', response => { if (response.status() === 403) refused.push(`${response.request().method()} ${response.url()}`); });
  await signIn(page, 'Europe', true, cashier);
  await openArea(page, 'Orders');
  const row = page.getByTestId('orders-table').getByTestId(`orders-row-${id}`);
  await expect(row).toBeVisible();
  await expect(page.getByRole('main', { name: 'Orders' }).getByRole('alert')).toHaveCount(0);
  await row.getByRole('button', { name: /^Open order / }).click();
  const sheet = page.getByTestId('store-order-detail-sheet');
  await expect(sheet.getByTestId('store-order-detail')).toContainText('Nyhavn 1');
  await sheet.getByTestId('order-detail-receipt').click();
  await expect(sheet.getByTestId('store-order-receipt-view')).toBeVisible();
  expect(refused.filter(request => request.includes('/admin/orders')), 'order reads the store refused with 403').toEqual([]);
});

// Row 78: the store says a POS cashier may not edit prices (nor orders), so the Regular price stays plain text.
test('a POS cashier sees the Regular price and the barcode as plain text, not inputs', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const permissions = page.waitForResponse(response => new URL(response.url()).pathname === '/tally/v1/permissions'
    && response.request().method() === 'GET');
  await signIn(page, 'Europe', true, cashier);
  await openArea(page, 'Products');
  const answer = await permissions;
  expect(answer.status()).toBe(200);
  expect((await answer.json()).permissions).toEqual({ editProducts: false, editOrders: false, editVariants: false, editProductDetails: false });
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
      // The price and the count open a keypad, typed on a keyboard at a cashier's pace; the barcode is an input.
      if (field === 'product-edit-barcode') await input.fill(value);
      else await page.keyboard.type(value, { delay: 100 });
      await page.keyboard.press('Enter');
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

// AUDIT 30: the product sheet. Each test makes its own product once signed in, because signIn() counts the seeded five.
type OwnProduct = { id: string; title: string; sku: string; category: string };
type Admin = (path: string, method?: string, body?: unknown) => Promise<any>;
async function withOwnProduct(page: Page, run: (product: OwnProduct, admin: Admin) => Promise<void>) {
  const token = await adminToken();
  const admin: Admin = async (path, method = 'GET', body) => {
    const response = await fetch(`${backend}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    expect(response.ok, await response.clone().text()).toBeTruthy();
    return response.json();
  };
  const unique = crypto.randomUUID().slice(0, 8);
  const title = `Sheet product ${unique}`, sku = `SHEET-${unique}`;
  const { product_category: { id: category } } = await admin('/admin/product-categories', 'POST', { name: `Sheet ${unique}`, is_active: true });
  let id: string | undefined;
  try {
    const { shipping_profiles: [profile] } = await admin('/admin/shipping-profiles?type=default&order=created_at&limit=1');
    const { products: [seeded] } = await admin('/admin/products?handle=e2e-1&fields=sales_channels.id');
    const { product } = await admin('/admin/products', 'POST', {
      title, status: 'published', shipping_profile_id: profile.id, sales_channels: [{ id: seeded.sales_channels[0].id }],
      options: [{ title: 'Variant', values: ['Default'] }],
      variants: [{ title: 'Default', sku, manage_inventory: false, options: { Variant: 'Default' }, prices: [{ currency_code: 'eur', amount: 5 }] }],
    });
    id = product.id;
    await openArea(page, 'Products');
    await page.getByTestId('products-footer').getByTestId('catalogue-sync').click();
    await page.getByTestId('products-search').fill(sku);
    await page.getByTestId(`product-open-${product.variants[0].id}`).click();
    await expect(page.getByTestId('product-edit-sheet-row-name')).toBeVisible();
    await run({ id: product.id, title, sku, category }, admin);
  } finally {
    if (id) await admin(`/admin/products/${id}`, 'DELETE');
    await admin(`/admin/product-categories/${category}`, 'DELETE');
  }
}

test('a POS manager changes a name, a SKU, a category and a status in the product sheet, and the store refuses nothing', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const refused: string[] = [];
  page.on('response', response => { if (response.status() === 403) refused.push(`${response.request().method()} ${response.url()}`); });
  await signIn(page, 'Europe', true, manager);
  await withOwnProduct(page, async ({ id, title, sku, category }, admin) => {
    const sheet = (part: string) => page.getByTestId(`product-edit-sheet-${part}`);
    const stored = async () => (await admin(`/admin/products/${id}?fields=title,status,*categories,*variants`)).product;
    await sheet('input-name').fill(`${title} changed`);
    await sheet('save-name').click();
    await expect.poll(async () => (await stored()).title).toBe(`${title} changed`);
    await sheet('input-sku').fill(`${sku}-B`);
    await sheet('save-sku').click();
    await expect.poll(async () => (await stored()).variants[0].sku).toBe(`${sku}-B`);
    // The store has the SKU before the sheet has finished saving it; the next row is changed after that (#1997).
    await expect(sheet('busy')).toHaveCount(0);
    await sheet(`category-${category}`).click();
    await expect(sheet(`category-${category}`)).toHaveAttribute('aria-checked', 'true');
    await sheet('save-categories').click();
    await expect.poll(async () => (await stored()).categories.length).toBe(1);
    await sheet('status-select').click();
    await sheet('status-select-draft').click();
    await sheet('save-status').click();
    await expect.poll(async () => (await stored()).status).toBe('draft');
    expect(await stored()).toMatchObject({ title: `${title} changed`, status: 'draft', categories: [{ id: category }], variants: [{ sku: `${sku}-B` }] });
    expect(refused, 'requests the store refused with 403').toEqual([]);
  });
});

test('a POS cashier sees no input in the product sheet, and the store refuses their title change', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const permissions = page.waitForResponse(response => new URL(response.url()).pathname === '/tally/v1/permissions' && response.request().method() === 'GET');
  await signIn(page, 'Europe', true, cashier);
  await withOwnProduct(page, async ({ id, title }, admin) => {
    const sheet = page.getByTestId('product-edit-sheet');
    const inputs = sheet.locator('input, textarea, [role="combobox"], [role="checkbox"], [data-testid^="product-edit-sheet-save-"]');
    expect((await (await permissions).json()).permissions.editProductDetails).toBe(false);
    await expect(sheet.getByTestId('product-edit-sheet-readonly-name')).toContainText(title);
    for (const field of ['name', 'sku', 'categories']) {
      await expect(sheet.getByTestId(`product-edit-sheet-readonly-${field}`)).toContainText('Not editable from the till.');
    }
    // The status withOwnProduct creates, as text: only a login that may change it gets the select.
    await expect(sheet.getByTestId('product-edit-sheet-row-status')).toHaveCount(1);
    await expect(sheet.getByTestId('product-edit-sheet-readonly-status')).toContainText('Published');
    await expect(inputs).toHaveCount(0);
    const login = await fetch(`${backend}/auth/user/emailpass`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cashier),
    });
    const { token } = await login.json();
    const change = await fetch(`${backend}/admin/products/${id}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Changed' }),
    });
    expect(change.status).toBe(403);
    expect((await admin(`/admin/products/${id}?fields=title`)).product.title).toBe(title);
    await expect(inputs).toHaveCount(0);
  });
});

for (const [name, as] of [['cashier', cashier], ['manager', manager]] as const) {
  test(`a POS ${name} changes a customer's five fields and address, and the store refuses them a group and metadata`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const refused: string[] = [];
    page.on('response', response => { if (response.status() === 403) refused.push(`${response.request().method()} ${response.url()}`); });
    const call = async (token: string, path: string, body?: object) => {
      const response = await fetch(`${backend}${path}`, {
        method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };
    const owner = await adminToken();
    const stamp = `${name}${Date.now()}`;
    const { body: { customer: { id } } } = await call(owner, '/admin/customers', { first_name: 'Before', last_name: stamp, email: `${stamp}@tally.test` });
    const { body: { customer_group: group } } = await call(owner, '/admin/customer-groups', { name: stamp });
    const stored = async () => (await call(owner, `/admin/customers/${id}?fields=first_name,last_name,email,phone,company_name,metadata,*addresses,*groups`)).body.customer;

    await signIn(page, 'Europe', true, as);
    await openArea(page, 'Customers');
    const field = (label: string | RegExp) => page.getByTestId('customer-editor').getByRole('textbox', { name: label, exact: true });
    const open = async (first: string) => {
      await page.getByTestId('customers-search').fill(stamp);
      await page.getByRole('button', { name: `Open customer ${first} ${stamp}`, exact: true }).click();
      await expect(field('First name')).toHaveValue(first);
    };
    await open('Before');
    await field('First name').fill('After');
    await field('Last name').fill(`${stamp}b`);
    await field(/^E-?mail/i).fill(`after-${stamp}@tally.test`);
    await field('Phone number').fill('+45 12 34 56 78');
    await page.getByTestId('customer-add-company').click();
    // The Company field has a visible label but no accessible name.
    await page.getByTestId('customer-editor').getByText('Company', { exact: true }).locator('..').getByRole('textbox').fill('Tally Test');
    await page.getByTestId('customer-add-billing').click();
    await field('Address line 1').fill('Main Street 1');
    await field('City').fill('Odense');
    await page.getByTestId('customer-save').click();
    await expect(page.getByTestId('customer-editor')).toHaveCount(0);
    await expect.poll(stored).toMatchObject({
      first_name: 'After', last_name: `${stamp}b`, email: `after-${stamp}@tally.test`, phone: '+45 12 34 56 78', company_name: 'Tally Test',
      addresses: [{ address_1: 'Main Street 1', city: 'Odense' }],
    });
    // The second save changes the address the store already has.
    await page.getByRole('button', { name: `Open customer After ${stamp}b`, exact: true }).click();
    await expect(field('City')).toHaveValue('Odense');
    await field('City').fill('Aarhus');
    await page.getByTestId('customer-save').click();
    await expect(page.getByTestId('customer-editor')).toHaveCount(0);
    await expect.poll(async () => (await stored()).addresses.map(({ city }: { city: string }) => city)).toEqual(['Aarhus']);
    expect(refused, 'requests the store refused with 403').toEqual([]);

    const login = await fetch(`${backend}/auth/user/emailpass`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(as),
    });
    const { token } = await login.json();
    expect((await call(token, `/admin/customers/${id}`, { metadata: { changed: true } })).status).toBe(403);
    expect((await call(token, `/admin/customers/${id}/customer-groups`, { add: [group.id] })).status).toBe(403);
    expect((await call(token, `/admin/customer-groups/${group.id}/customers`, { add: [id] })).status).toBe(403);
    expect(await stored()).toMatchObject({ first_name: 'After', metadata: null, groups: [] });
  });
}
