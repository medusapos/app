import { expect, type Page } from '@playwright/test';
import { addE2E1, adminToken, captureCommands, createAdminCustomer, expectSalesSynced, inventoryLevel, openArea,
  ordersByClientId, setInventoryLevel, signIn, tenderCash, test, type PostedCommand } from './helpers';

const taxIds = [{ type: 'eu_vat', value: 'DE123456789', country: 'DE' }];
type Sale = { clientOrderId: string; customer: { customerId: string; taxIds?: typeof taxIds } };
test.use({ viewport: { width: 1280, height: 800 } });

let token: string;
let level: Awaited<ReturnType<typeof inventoryLevel>>;
let commands: PostedCommand<Sale>[];
test.beforeEach(async ({ page }) => {
  token = await adminToken();
  level = await inventoryLevel(token, 'E2E-1');
  commands = captureCommands<Sale>(page);
});
test.afterEach(async () => {
  try {
    await expect.poll(() => commands.every(({ status }) => status === 'applied')).toBe(true);
  } finally {
    await setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity);
  }
});

async function pickCustomer(page: Page) {
  const email = `tax-id-${crypto.randomUUID()}@example.com`;
  const id = await createAdminCustomer(token, email, 'Ada', 'Lovelace');
  await signIn(page);
  await addE2E1(page);
  await page.getByRole('button', { name: 'Customer: Guest', exact: true }).click();
  await page.getByTestId('customer-dropdown-search').fill(email);
  await page.getByLabel(`Ada Lovelace, ${email}`, { exact: true }).click();
  await expect(page.getByRole('button', { name: 'Customer: Ada Lovelace', exact: true })).toBeVisible();
  return id;
}

async function enterTaxId(page: Page) {
  await page.getByRole('button', { name: 'Edit Customer Address', exact: true }).click();
  await page.getByTestId('customer-form-tax-ids-add').click();
  await page.getByTestId('customer-form-tax-ids-0-type').click();
  await page.getByTestId('customer-form-tax-ids-0-type-eu_vat').click();
  await page.getByTestId('customer-form-tax-ids-0-value').fill('DE123456789');
  const country = page.getByTestId('customer-form-tax-ids-0-country');
  await country.fill('DE');
  await country.press('Tab');
}

async function payCashExact(page: Page) {
  await page.getByTestId('cart-checkout').click();
  await tenderCash(page, 'exact');
  await page.getByRole('button', { name: 'Complete sale', exact: true }).click();
  await expect(page.getByRole('button', { name: 'New sale', exact: true })).toBeVisible();
}

async function metadata(clientId: string) {
  return (await ordersByClientId(token)).find(order => order.metadata.tally_client_id === clientId)?.metadata;
}

async function expectStoredTaxId() {
  await expect.poll(() => commands.length).toBeGreaterThan(0);
  const [{ version, payload }] = commands;
  expect(version).toBe(12);
  expect(payload.customer.taxIds).toEqual(taxIds);
  await expect.poll(() => metadata(payload.clientOrderId), { timeout: 30_000 }).toHaveProperty('tally_customer_tax_ids', taxIds);
  return payload.clientOrderId;
}

test("the cart's Edit customer sheet sends the sale's Tax ID on the order and the receipt prints it", async ({ page }) => {
  await pickCustomer(page);
  await enterTaxId(page);
  const dialog = page.getByTestId('customer-address-dialog');
  await dialog.getByLabel('City', { exact: true }).fill('Berlin');
  await dialog.getByTestId('customer-save').click();
  await expect(dialog).toBeHidden();
  await payCashExact(page);
  await expect(page.getByTestId('paid-receipt').getByText('VAT ID: DE123456789', { exact: true })).toBeVisible();
  const clientId = await expectStoredTaxId();
  await page.getByRole('button', { name: 'New sale', exact: true }).click();
  await openArea(page, 'Orders');
  await page.getByTestId(`orders-row-${clientId}`).getByRole('button', { name: /^Open order / }).click();
  await page.getByTestId('order-detail-receipt').click();
  await expect(page.getByTestId('order-detail-receipt-view').getByText('VAT ID: DE123456789', { exact: true })).toBeVisible();
});

test('an offline sale keeps its Tax ID through the outbox', async ({ page, context }) => {
  test.setTimeout(5 * 60_000);
  await pickCustomer(page);
  await enterTaxId(page);
  await page.getByTestId('customer-address-close').click();
  await context.setOffline(true);
  await payCashExact(page);
  await page.getByRole('button', { name: 'New sale', exact: true }).click();
  await expect(page.getByLabel('1 sale waiting to sync', { exact: true })).toHaveText('1 sale waiting to sync');
  await context.setOffline(false);
  await expectSalesSynced(page, { timeout: 3 * 60_000 });
  await expectStoredTaxId();
});

test('a customer sale with no Tax ID writes no tally_customer_tax_ids', async ({ page }) => {
  const id = await pickCustomer(page);
  await payCashExact(page);
  await expect.poll(() => commands.length).toBeGreaterThan(0);
  const { customer, clientOrderId } = commands[0].payload;
  expect(customer.customerId).toBe(id);
  expect(customer).not.toHaveProperty('taxIds');
  await expect.poll(async () => {
    const stored = await metadata(clientOrderId);
    return stored !== undefined && !Object.hasOwn(stored, 'tally_customer_tax_ids');
  }, { timeout: 30_000 }).toBe(true);
});
