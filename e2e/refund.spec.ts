import { expect, type Page } from '@playwright/test';
import { adminToken, captureCommands, chooseRefundQuantity, closeOrderDetail, confirmRefund, credentials, expectSalesSynced, inventoryLevel, openArea, refundInModal, sellBySku, setInventoryLevel, signIn, test } from './helpers';

// Partial refunds (#569): order.refund v1 for this till's synced sale, from the Orders sheet's refund form. E2E-1's stock
// (50) is shared across specs, so each test puts it back where it found it.
test.use({ viewport: { width: 1280, height: 800 } });

const minorOf = (text: string | null) => Number((text ?? '').replace(/\D/g, ''));

async function openNewestSale(page: Page) {
  await openArea(page, 'Orders');
  await page.getByRole('button', { name: /^Open order / }).first().click();
  const sheet = page.getByTestId('order-detail-sheet');
  await expect(sheet.getByTestId('order-detail')).toBeVisible();
  return sheet;
}

async function reopenNewestSale(page: Page) {
  const sheet = page.getByTestId('order-detail-sheet');
  await closeOrderDetail(page);
  await page.getByRole('button', { name: /^Open order / }).first().click();
  await expect(sheet.getByTestId('order-detail')).toBeVisible();
  return sheet;
}

test('Two refunds on a cash sale: one unit, then the last unit, restocking each; no third refund', async ({ page }) => {
  const token = await adminToken();
  const start = await inventoryLevel(token, 'E2E-1');
  try {
    await signIn(page);
    const totalMinor = Math.round(await sellBySku(page, ['E2E-1', 'E2E-1'], 'exact') * 100);
    await expectSalesSynced(page);
    await expect.poll(async () => (await inventoryLevel(token, 'E2E-1')).stockedQuantity).toBe(start.stockedQuantity - 2);

    let sheet = await openNewestSale(page);
    await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
    await sheet.getByTestId('order-detail-refund').click();
    await expect(page.getByTestId('refund-previously-refunded')).toHaveCount(0);
    const first = await refundInModal(page, { units: 1, reason: 'e2e refund one unit' });
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(totalMinor);
    const processed = page.getByTestId('order-refund-processed-toast');
    await expect(processed).toBeVisible();
    const box = (await processed.boundingBox())!;
    expect(await page.evaluate(({ x, y, width, height }) =>
      document.elementFromPoint(x + width - 8, y + height / 2)
        ?.closest('[data-testid="order-refund-processed-toast"]')?.getAttribute('data-testid') ?? null, box)).not.toBeNull();
    await expect(processed).toHaveText(/^Refund of .+ processed$/);
    expect(minorOf(await processed.textContent())).toBe(first);
    await expect(sheet.getByTestId('order-detail-refunded')).toBeVisible();
    // v2's Refunds section and Net Payment (AUDIT 19): one refund, and the exact cash payment less it.
    await expect(sheet.getByTestId('order-refunds-summary')).toHaveText(/^1 refund · −/);
    await expect(sheet.getByTestId('order-detail-net-payment')).toBeVisible();
    expect(minorOf(await sheet.getByTestId('order-detail-net-payment').textContent())).toBe(totalMinor - first);
    await expect.poll(async () => (await inventoryLevel(token, 'E2E-1')).stockedQuantity).toBe(start.stockedQuantity - 1);

    // Refund comes back once the store's copy carries the first refund, with what is left of the line.
    sheet = await reopenNewestSale(page);
    await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
    await sheet.getByTestId('order-detail-refund').click();
    await expect(page.getByTestId('refund-previously-refunded')).toBeVisible();
    const second = await refundInModal(page, { reason: 'e2e refund the rest' });
    expect(first + second).toBe(totalMinor);
    await expect.poll(async () => (await inventoryLevel(token, 'E2E-1')).stockedQuantity).toBe(start.stockedQuantity);

    sheet = await reopenNewestSale(page);
    await expect.poll(async () => minorOf(await sheet.getByTestId('order-detail-refunded').textContent()), { timeout: 15_000 })
      .toBe(totalMinor);
    await expect(sheet.getByTestId('order-detail-refund')).toHaveCount(0);
  } finally {
    const now = await inventoryLevel(token, 'E2E-1');
    if (now.stockedQuantity !== start.stockedQuantity) await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
  }
});

// #644: a refund with no lines (here an adjustment only) used to lock the order: the next refund read lines_unknown.
test('A refund with no lines, then the last units: Refund is offered again; no third refund', async ({ page }) => {
  const token = await adminToken();
  const start = await inventoryLevel(token, 'E2E-1');
  const refunds = captureCommands<{ totalMinor: number }>(page, 'order.refund');
  try {
    await signIn(page);
    const totalMinor = Math.round(await sellBySku(page, ['E2E-1', 'E2E-1'], 'exact') * 100);
    await expectSalesSynced(page);
    await expect.poll(async () => (await inventoryLevel(token, 'E2E-1')).stockedQuantity).toBe(start.stockedQuantity - 2);

    let sheet = await openNewestSale(page);
    await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
    await sheet.getByTestId('order-detail-refund').click();
    const first = await refundInModal(page, { units: 0, adjustment: '1.00', reason: 'e2e adjustment only' });
    expect(first).toBe(100);
    await expect(sheet.getByTestId('order-detail-refunded')).toBeVisible();

    sheet = await reopenNewestSale(page);
    await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
    await sheet.getByTestId('order-detail-refund').click();
    await expect(page.getByTestId('refund-previously-refunded')).toBeVisible();
    // C10 (#636) From contract 28, the store prices the last units at what is left after the earlier goodwill, so the cashier enters nothing back.
    const modal = page.getByTestId('refund-modal');
    const stepper = modal.locator('[data-testid^="refund-qty-"]').first();
    const lineId = ((await stepper.getAttribute('data-testid')) ?? '').slice('refund-qty-'.length);
    const remaining = Number(await modal.getByTestId(`refund-remaining-${lineId}`).textContent());
    expect(remaining).toBe(2);
    await chooseRefundQuantity(stepper, remaining);
    await modal.getByTestId('refund-reason').fill('e2e refund the rest');
    await expect(modal.getByTestId('refund-estimate-label')).toHaveCount(0, { timeout: 15_000 });
    const second = minorOf(await modal.getByTestId('refund-total').textContent());
    expect(second).toBe(totalMinor - 100);
    await expect(modal.getByTestId('refund-invalid')).toHaveCount(0);
    await expect(modal.getByTestId('refund-submit')).toBeEnabled();
    await modal.getByTestId('refund-submit').click();
    await confirmRefund(modal);
    await expect(modal).toHaveCount(0, { timeout: 15_000 });
    expect(refunds[1].payload.totalMinor).toBe(totalMinor - 100);
    expect(first + second).toBe(totalMinor);
    await expect.poll(async () => (await inventoryLevel(token, 'E2E-1')).stockedQuantity).toBe(start.stockedQuantity);

    sheet = await reopenNewestSale(page);
    await expect.poll(async () => minorOf(await sheet.getByTestId('order-detail-refunded').textContent()), { timeout: 15_000 })
      .toBe(totalMinor);
    await expect(sheet.getByTestId('order-detail-refund')).toHaveCount(0);
  } finally {
    const now = await inventoryLevel(token, 'E2E-1');
    if (now.stockedQuantity !== start.stockedQuantity) await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
  }
});

test('A card sale offers Refund to Card (label only)', async ({ page }) => {
  const token = await adminToken();
  const start = await inventoryLevel(token, 'E2E-1');
  try {
    await signIn(page);
    await sellBySku(page, ['E2E-1'], 'external');
    await expectSalesSynced(page);
    const sheet = await openNewestSale(page);
    await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
    await sheet.getByTestId('order-detail-refund').click();
    const modal = page.getByTestId('refund-modal');
    await expect(modal.getByTestId('refund-destination-original_method')).toHaveText(/^Refund to Card/);
    await modal.getByTestId('refund-cancel').click();
    await expect(modal).toHaveCount(0);
  } finally {
    const now = await inventoryLevel(token, 'E2E-1');
    if (now.stockedQuantity !== start.stockedQuantity) await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
  }
});

// #1958 (TallyUI#3250): a parked refund holds its order until a manager releases it. The store's parked answer is routed;
// the approval and the refund after it go to the real store. The manager sign-in opens over TallyUI's release dialog.
for (const [label, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`a manager releases a parked refund and the next one is paid (${label})`, async ({ page }) => {
    const token = await adminToken();
    const start = await inventoryLevel(token, 'E2E-1');
    try {
      await signIn(page);
      await sellBySku(page, ['E2E-1'], 'exact');
      await expectSalesSynced(page);
      let sheet = await openNewestSale(page);
      await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
      await page.setViewportSize(viewport);
      const refunds = captureCommands<{ clientRefundId: string }>(page, 'order.refund');
      await page.route('**/tally/v1/commands', async (route) => {
        const [command] = (route.request().postDataJSON() as { commands: { id: string; type: string }[] }).commands;
        if (command.type !== 'order.refund') return route.continue();
        return route.fulfill({ status: 409, json: { code: 'needs_admin', id: command.id, reason: 'money_unconfirmed', message: 'Check the payment in Admin.' } });
      });
      await sheet.getByTestId('order-detail-refund').click();
      await refundInModal(page, { units: 1, reason: 'e2e parked refund' });
      await expect(page.getByTestId('refund-needs-admin-message')).toHaveText('Check the payment in Admin.');
      await page.unrouteAll({ behavior: 'wait' });

      await page.getByTestId('refund-needs-admin-release').click();
      const release = page.getByTestId('refund-release-dialog');
      await release.getByTestId('refund-release-dialog-reason').fill('No refund was paid.');
      await release.getByTestId('refund-release-dialog-confirm').click();
      const approval = page.getByTestId('approval-dialog');
      await expect(approval.getByTestId('approval-context')).toHaveText("A manager's admin login approves the release.");
      // Real clicks and keys: each lands on the sign-in only while it is on top.
      await approval.getByTestId('approval-email').click();
      await page.keyboard.type(credentials.email);
      await approval.getByTestId('approval-password').click();
      await page.keyboard.type(credentials.password);
      await approval.getByTestId('approval-approve').click();
      await expect(approval).toHaveCount(0);
      await expect(release).toHaveCount(0);

      // The held refund never reached the store, so the whole line is still there to refund, under a new id.
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
      await sheet.getByTestId('order-detail-refund').click();
      await refundInModal(page, { units: 1, reason: 'e2e refund after a release' });
      sheet = page.getByTestId('order-detail-sheet');
      await expect(sheet.getByTestId('order-detail-refunded')).toBeVisible();
      await expect.poll(async () => (await inventoryLevel(token, 'E2E-1')).stockedQuantity).toBe(start.stockedQuantity);
      expect(new Set(refunds.map((command) => command.payload.clientRefundId)).size).toBe(2);
    } finally {
      const now = await inventoryLevel(token, 'E2E-1');
      if (now.stockedQuantity !== start.stockedQuantity) await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
    }
  });
}
