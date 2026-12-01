import { expect } from '@playwright/test';
import { addE2E1, adminToken, appliedResponse, backend, captureCommands, inventoryLevel, ordersByClientId,
  setInventoryLevel, signIn, tenderCash, test } from './helpers';

type Sale = { clientOrderId: string; totalMinor: number;
  lines: { unitPriceMinor: number; quantity: number }[];
  fees?: { clientFeeId: string; name: string; amountMinor: number; taxStatus: string; taxMinor: number }[] };

let token: string;
let level: Awaited<ReturnType<typeof inventoryLevel>>;
test.beforeEach(async () => {
  token = await adminToken();
  level = await inventoryLevel(token, 'E2E-1');
});
test.afterEach(async () => {
  await setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity);
});

test("a 10% fee reaches Medusa once, as its amount, at the till's total", async ({ page }) => {
  const commands = captureCommands<Sale>(page);
  await signIn(page);
  await addE2E1(page);
  await page.getByTestId('cart-add-menu').click();
  await page.getByRole('menuitem', { name: 'Add Fee', exact: true }).click();
  const form = page.getByTestId('charge-form');
  await form.getByTestId('charge-form-unit-percent').click();
  await form.getByLabel('Name', { exact: true }).fill('Service');
  await form.getByLabel('Amount', { exact: true }).fill('10');
  await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
  const checkout = page.getByTestId('cart-checkout');
  const totalMinor = Math.round(Number((await checkout.textContent())!.match(/(\d+\.\d{2})\D*$/)![1]) * 100);
  await checkout.click();
  await tenderCash(page, totalMinor / 100);
  const applied = appliedResponse(page);
  await page.getByRole('button', { name: 'Complete sale', exact: true }).click();
  await applied;
  await page.getByRole('button', { name: 'New sale', exact: true }).click();
  await page.reload();
  await expect(page.getByText('Sales are up to date.', { exact: true })).toBeVisible();

  expect(commands).toHaveLength(1);
  const [{ version, payload }] = commands;
  expect(version).toBeGreaterThanOrEqual(5);
  expect(payload.totalMinor).toBe(totalMinor);
  expect(payload.lines).toHaveLength(1);
  const [line] = payload.lines;
  const amountMinor = Math.round(line.unitPriceMinor * line.quantity / 10);
  expect(payload.fees).toEqual([{ clientFeeId: expect.any(String), name: 'Service', amountMinor,
    taxStatus: 'taxable', taxMinor: expect.any(Number) }]);

  const orders = (await ordersByClientId(token)).filter(order => order.metadata.tally_client_id === payload.clientOrderId);
  expect(orders).toHaveLength(1);
  expect(Math.round(orders[0].total * 100)).toBe(totalMinor);
  const response = await fetch(`${backend}/admin/orders/${orders[0].id}?fields=id,items.title,items.unit_price`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  const { order } = await response.json() as { order: { items: { title: string; unit_price: number }[] } };
  const fees = order.items.filter(item => item.title === 'Service');
  expect(fees).toHaveLength(1);
  expect(Math.round(fees[0].unit_price * 100)).toBe(amountMinor);
});
