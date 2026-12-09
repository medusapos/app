import { expect, type Page } from '@playwright/test';
import { adminToken, backend, closeOrderDetail, fulfilWebOrder, inventoryLevel, openArea, placeWebOrder, refundInModal, setInventoryLevel, signIn, test } from './helpers';

// ae13 (AUDIT row 19): a web order on the till's own sales channel refunds from the store order's sheet to its own
// payment only (TallyUI 6.20.0's RefundForm `originalMethod.only`, plugin contract 20). E2E-1's stock (50) is shared
// across specs, so each test puts it back where it found it and cancels the web order it placed.
test.use({ viewport: { width: 1280, height: 800 } });

const admin = (token: string) => ({ Authorization: `Bearer ${token}` });

async function adminOrder(token: string, id: string, fields: string) {
  const response = await fetch(`${backend}/admin/orders/${id}?fields=${fields}`, { headers: admin(token) });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  return (await response.json()).order;
}

// The money Medusa has refunded on the order's payments, in minor units.
async function refundedMinor(token: string, id: string): Promise<number> {
  const order = await adminOrder(token, id, 'payment_collections.payments.refunds.amount');
  const refunds = (order.payment_collections ?? []).flatMap((collection: { payments?: { refunds?: { amount: number }[] }[] }) =>
    (collection.payments ?? []).flatMap((payment) => payment.refunds ?? []));
  return refunds.reduce((sum: number, refund: { amount: number }) => sum + Math.round(Number(refund.amount) * 100), 0);
}

async function openWebOrder(page: Page, displayId: number) {
  await page.getByRole('button', { name: `Open order #${displayId}`, exact: true }).click();
  const sheet = page.getByTestId('store-order-detail-sheet');
  await expect(sheet.getByTestId('store-order-detail')).toBeVisible();
  return sheet;
}

async function cleanUp(token: string, webId: string | undefined, start: Awaited<ReturnType<typeof inventoryLevel>>) {
  if (webId) await fetch(`${backend}/admin/orders/${webId}/cancel`, { method: 'POST', headers: admin(token) });
  const now = await inventoryLevel(token, 'E2E-1');
  if (now.stockedQuantity !== start.stockedQuantity) await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
}

test('a captured web order refunds one unit, then the other, to its own payment; then Refund is gone', async ({ page }) => {
  const token = await adminToken();
  const start = await inventoryLevel(token, 'E2E-1');
  let webId: string | undefined;
  try {
    const web = await placeWebOrder(token, 'E2E-1', 2);
    webId = web.id;
    await fulfilWebOrder(token, web.id);
    const order = await adminOrder(token, web.id, 'display_id,payment_collections.payments.id');
    const paymentId = order.payment_collections[0].payments[0].id;
    const capture = await fetch(`${backend}/admin/payments/${paymentId}/capture`, { method: 'POST', headers: { ...admin(token), 'Content-Type': 'application/json' },
      body: '{}' });
    expect(capture.ok, await capture.clone().text()).toBeTruthy();

    await signIn(page);
    await openArea(page, 'Orders');
    let sheet = await openWebOrder(page, order.display_id);
    await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
    await sheet.getByTestId('order-detail-refund').click();
    const modal = page.getByTestId('refund-modal');
    await expect(modal.getByTestId('refund-destination-only')).toContainText('Refund to');
    await expect(modal.getByTestId('refund-destination-cash')).toHaveCount(0);
    const first = await refundInModal(page, { units: 1, reason: 'e2e web order, first unit' });
    await expect.poll(() => refundedMinor(token, web.id), { timeout: 15_000 }).toBe(first);

    await closeOrderDetail(page, 'store');
    sheet = await openWebOrder(page, order.display_id);
    await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
    await sheet.getByTestId('order-detail-refund').click();
    await refundInModal(page, { reason: 'e2e web order, the rest' });
    await expect.poll(() => refundedMinor(token, web.id), { timeout: 15_000 }).toBe(web.totalMinor);

    await closeOrderDetail(page, 'store');
    sheet = await openWebOrder(page, order.display_id);
    await expect(sheet.getByTestId('order-detail-refund')).toHaveCount(0);
  } finally {
    await cleanUp(token, webId, start);
  }
});

test("an uncaptured web order's refund shows the store's sentence and moves no money", async ({ page }) => {
  const token = await adminToken();
  const start = await inventoryLevel(token, 'E2E-1');
  let webId: string | undefined;
  try {
    const web = await placeWebOrder(token, 'E2E-1');
    webId = web.id;
    const order = await adminOrder(token, web.id, 'display_id');

    await signIn(page);
    await openArea(page, 'Orders');
    const sheet = await openWebOrder(page, order.display_id);
    await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
    await sheet.getByTestId('order-detail-refund').click();
    const modal = page.getByTestId('refund-modal');
    await modal.locator('[data-testid^="refund-qty-"]').first().getByText('+', { exact: true }).click();
    await modal.getByTestId('refund-reason').fill('e2e uncaptured web order');
    await modal.getByTestId('refund-submit').click();
    await modal.getByTestId('refund-confirm').click();
    await expect(modal.getByTestId('refund-error')).toHaveText("This order's payment has no captured money to refund.", { timeout: 15_000 });
    expect(await refundedMinor(token, web.id)).toBe(0);
  } finally {
    await cleanUp(token, webId, start);
  }
});

test("a captured web order not yet handed over is refused with the store's sentence, and nothing is parked", async ({ page }) => {
  const token = await adminToken();
  const start = await inventoryLevel(token, 'E2E-1');
  let webId: string | undefined;
  try {
    const web = await placeWebOrder(token, 'E2E-1');
    webId = web.id;
    const order = await adminOrder(token, web.id, 'display_id,payment_collections.payments.id');
    const paymentId = order.payment_collections[0].payments[0].id;
    const capture = await fetch(`${backend}/admin/payments/${paymentId}/capture`, { method: 'POST', headers: { ...admin(token), 'Content-Type': 'application/json' },
      body: '{}' });
    expect(capture.ok, await capture.clone().text()).toBeTruthy();

    await signIn(page);
    await openArea(page, 'Orders');
    let sheet = await openWebOrder(page, order.display_id);
    await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
    await sheet.getByTestId('order-detail-refund').click();
    const modal = page.getByTestId('refund-modal');
    await modal.locator('[data-testid^="refund-qty-"]').first().getByText('+', { exact: true }).click();
    await modal.getByTestId('refund-reason').fill('e2e unfulfilled web order');
    await modal.getByTestId('refund-submit').click();
    await modal.getByTestId('refund-confirm').click();
    await expect(modal.getByTestId('refund-error')).toHaveText(
      "This order's items haven't been handed over yet, so the till can't take them back. Refund it in Medusa Admin.", { timeout: 15_000 });
    expect(await refundedMinor(token, web.id)).toBe(0);

    await modal.getByTestId('refund-cancel').click();
    await expect(modal).toHaveCount(0);
    await closeOrderDetail(page, 'store');
    sheet = await openWebOrder(page, order.display_id);
    await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
  } finally {
    await cleanUp(token, webId, start);
  }
});
