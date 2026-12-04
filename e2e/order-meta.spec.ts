import { expect, type Page } from '@playwright/test';
import { addE2E1, adminToken, captureCommands, inventoryLevel, ordersByClientId, setInventoryLevel, signIn, tenderCash, test,
  type PostedCommand } from './helpers';

type Sale = { clientOrderId: string; meta?: { key: string; value: string }[] };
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

async function payCashExact(page: Page) {
  await page.getByTestId('cart-checkout').click();
  await tenderCash(page, 'exact');
  await page.getByRole('button', { name: 'Complete sale', exact: true }).click();
  await expect(page.getByRole('button', { name: 'New sale', exact: true })).toBeVisible();
}

test('custom fields reach the Medusa order as metadata', async ({ page }) => {
  const meta = [{ key: 'table_number', value: '12' }];
  await signIn(page);
  await addE2E1(page);
  await page.getByTestId('cart-foot-more').click();
  await page.getByTestId('cart-foot-menu').getByRole('menuitem', { name: 'Order details', exact: true }).click();
  await page.getByTestId('order-custom-field-add').click();
  await page.getByTestId('order-custom-field-new-key').fill(meta[0].key);
  await page.getByTestId('order-custom-field-new-value').fill(meta[0].value);
  await page.getByTestId('order-custom-field-new-save').click();
  await page.getByTestId('cart-note-close').click();
  await payCashExact(page);
  await expect.poll(() => commands.length).toBeGreaterThan(0);
  const [{ version, payload }] = commands;
  expect(version).toBe(12);
  expect(payload.meta).toEqual(meta);
  await expect.poll(async () => (await ordersByClientId(token))
    .find((order) => order.metadata.tally_client_id === payload.clientOrderId)?.metadata.tally_order_meta, { timeout: 30_000 })
    .toEqual(meta);
});
