import { expect, type Page } from '@playwright/test';
import { adminToken, backend, captureCommands, closeOrderDetail, discount, addE2E1, expectSalesSynced, inventoryLevel, refundInModal, openArea, openRegisterPanel, ordersByClientId, setInventoryLevel, signIn, startTender, test } from './helpers';

// AUDIT 11 (ADR-094): with the Europe region's tally_cash_rounding_increment at "0.05", a cash sale whose exact total
// is not a multiple of €0.05 is tendered at the nearest multiple; the till posts the rounded total and the signed
// rounding, and Medusa captures the exact total. Restores the region's metadata and E2E-1's stock in `finally`.

type CashSale = {
  clientOrderId: string; totalMinor: number;
  payments: { clientPaymentId: string; method: string; amountMinor: number }[];
  cashRoundings?: { paymentId: string; minor: number }[];
};

// The e2e store's EUR as the till shows it, with a minus for a negative amount.
const eur = (minor: number) => `${minor < 0 ? '-' : ''}€${(Math.abs(minor) / 100).toFixed(2)}`;
const minorOf = (text: string | null) => Number((text ?? '').replace(/\D/g, ''));

async function adminFetch(token: string, path: string, body?: unknown) {
  const response = await fetch(`${backend}${path}`, { method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  return response.json();
}

async function shot(page: Page, name: string) {
  const path = test.info().outputPath(name);
  await page.screenshot({ path });
  await test.info().attach(name, { path, contentType: 'image/png' });
}

test.use({ viewport: { width: 1280, height: 800 } });

test('a cash sale rounds to the nearest €0.05; Medusa captures the exact total; receipt, Z report and Reports carry the rounding', async ({ page }) => {
  const token = await adminToken();
  const { regions } = await adminFetch(token, '/admin/regions?limit=100&fields=id,name,metadata');
  const region = (regions as { id: string; name: string; metadata: Record<string, unknown> | null }[]).find(({ name }) => name === 'Europe')!;
  const before = region.metadata?.tally_cash_rounding_increment;
  // Medusa drops a metadata key set to "" (order-create-cash-rounding.spec.ts:131), so "" restores its absence.
  const restoreIncrement = typeof before === 'string' ? before : '';
  const level = await inventoryLevel(token, 'E2E-1');
  try {
    await adminFetch(token, `/admin/regions/${region.id}`, { metadata: { tally_cash_rounding_increment: '0.05' } });
    const sales = captureCommands<CashSale>(page);
    await signIn(page);

    // Settings › Store: the region's increment, read-only, and its Admin link to Medusa's regions page.
    await openArea(page, 'Settings');
    await expect(page.getByTestId('settings-store-cash-rounding')).toHaveText('Nearest 0.05');
    // The link opens with window.open (no href on web); a stub records the URL instead of opening a tab.
    await page.evaluate(() => {
      const w = window as Window & { __opened?: string[]; __open?: typeof window.open };
      w.__opened = []; w.__open = w.open;
      w.open = ((url?: string | URL) => { w.__opened!.push(String(url)); return null; }) as typeof window.open;
    });
    await page.getByTestId('settings-store-cash-rounding-admin').click();
    expect(await page.evaluate(() => (window as Window & { __opened?: string[] }).__opened)).toEqual([`${backend}/app/settings/regions`]);
    await page.evaluate(() => { const w = window as Window & { __open?: typeof window.open }; w.open = w.__open!; });
    await openArea(page, 'POS');

    // E2E-1 is €2.00 ex 25% VAT; €0.02 off the order leaves an exact total that is not a multiple of €0.05.
    await addE2E1(page);
    await discount(page, 'order', 'Amount', '0.02');
    // TallyUI 5's cart foot has no Total row: Checkout names the exact total, read once the discount row shows.
    await expect(page.getByTestId('order-discount-row-0')).toHaveText(/^Order discount−€0\.02$/);
    await expect(page.getByTestId('cart-checkout')).toHaveText(/^Checkout €\d+\.\d{2}$/);
    const exact = minorOf(await page.getByTestId('cart-checkout').textContent());
    expect(exact % 5, `exact total ${exact} must not be a multiple of 5 minor units`).not.toBe(0);
    // Nearest multiple of 5 (halves away from zero; a whole-cent total has no half at an increment of 5).
    const rounded = Math.round(exact / 5) * 5;
    const rounding = rounded - exact;

    // The cash tender: due is the rounded amount, "Rounded from" the exact one; Exact takes the rounded leg.
    await startTender(page, 'cash');
    const pane = page.getByTestId('tender-pane');
    await expect(pane.getByTestId('tender-balance')).toHaveText(eur(exact));
    await expect(pane.getByTestId('tender-entry-amount')).toHaveText(eur(rounded));
    await expect(pane.getByText(`Rounded from ${eur(exact)}`, { exact: true })).toBeVisible();
    await expect(pane.getByTestId('tender-quick-exact')).toHaveText(`Exact ${eur(rounded)}`);
    await shot(page, 'cash-rounding-tender.png');
    await pane.getByTestId('tender-quick-exact').click();
    await pane.getByTestId('tender-take').click();
    const roundingRow = page.locator('[data-testid^="tender-rounding-"]');
    await expect(roundingRow).toHaveCount(1);
    // The till's own leg id; the posted payment carries its own client id (clientPaymentId).
    const legId = (await roundingRow.getAttribute('data-testid'))!.slice('tender-rounding-'.length);
    await expect(roundingRow.getByText(eur(rounding), { exact: true })).toBeVisible();
    await expect(roundingRow.locator('xpath=following::*[@data-testid="tender-ledger-totals"]')).toBeVisible();
    await expect(page.getByTestId(`tender-leg-${legId}`).getByText(eur(rounded), { exact: true })).toBeVisible();
    await expect(page.getByTestId('tender-complete')).toBeEnabled();
    await page.getByTestId('tender-complete').click();

    // The posted sale: the rounded total and one signed rounding on the cash payment, applied.
    await expect.poll(() => sales.map(({ status }) => status)).toEqual(['applied']);
    const { payload } = sales[0];
    expect(payload.totalMinor).toBe(rounded);
    expect(payload.payments.map(({ method, amountMinor }) => ({ method, amountMinor }))).toEqual([{ method: 'cash', amountMinor: rounded }]);
    expect(payload.cashRoundings).toEqual([{ paymentId: payload.payments[0].clientPaymentId, minor: rounding }]);

    // The receipt: a signed Rounding row, and cash tendered at the rounded total with no change.
    await expect(page.getByRole('button', { name: 'New sale', exact: true })).toBeVisible();
    await expect(page.getByLabel(`Rounding: ${eur(rounding)}`, { exact: true })).toBeVisible();
    const paidRounding = page.getByTestId('paid-summary-rounding');
    await expect(paidRounding.getByText(eur(rounding), { exact: true })).toBeVisible();
    await expect(paidRounding.locator('xpath=following::*[@data-testid="summary-total"]')).toBeVisible();
    await expect(page.getByLabel(`Cash tendered: ${eur(rounded)}`, { exact: true })).toBeVisible();
    await expect(page.getByLabel(`Change: ${eur(0)}`, { exact: true })).toBeVisible();
    await shot(page, 'cash-rounding-receipt.png');

    // Medusa: the order and its capture at the exact total; the rounding in its metadata.
    const order = (await ordersByClientId(token)).find(({ metadata }) => metadata.tally_client_id === payload.clientOrderId)!;
    // Medusa keeps tax unrounded (discount.spec.ts:74): €1.98 at 25% is €2.475, so its total is compared in minor units.
    expect(Math.round(order.total * 100)).toBe(exact);
    const { order: detail } = await adminFetch(token, `/admin/orders/${order.id}?fields=metadata,payment_collections.amount,payment_collections.captured_amount`);
    expect((detail.payment_collections as { amount: number; captured_amount: number }[])
      .map(({ amount, captured_amount }) => [Number(amount), Number(captured_amount)])).toEqual([[exact / 100, exact / 100]]);
    expect(detail.metadata.tally_cash_roundings).toEqual(payload.cashRoundings);
    expect(detail.metadata.tally_pos_totals.settlement.cashRoundingMinor).toBe(rounding);
    await page.getByRole('button', { name: 'New sale', exact: true }).click();

    // Close Register 1: the drawer holds the float and the rounded cash; the Z report's Cash rounding row follows Net sales (Sales minus Refunds, v2's closure-document net_sales).
    await openRegisterPanel(page);
    const panel = page.getByTestId('register-panel');
    await expect(panel.getByTestId('register-panel-expected').getByText(/\d/)).toHaveText(eur(10000 + rounded));
    await panel.getByTestId('register-panel-close').click();
    const count = page.getByTestId('register-count');
    await count.getByTestId('count-amount').fill(((10000 + rounded) / 100).toFixed(2));
    await count.getByTestId('count-close').click();
    const closureSheet = page.getByTestId('closure-sheet');
    await expect(closureSheet.getByTestId('closure-title')).toHaveText(/^Closure #\d+ written$/);
    await closureSheet.getByTestId('closure-print').click();
    // Tender sections repeat the Sales row, so the first one is the period's; with no refunds, Net sales comes next.
    const frame = page.frameLocator('#closure-print-frame');
    const afterSales = frame.locator('xpath=(//tr[th[normalize-space()="Sales"]])[1]/following-sibling::tr[1]');
    await expect(afterSales.locator('th')).toHaveText('Net sales');
    const afterNet = frame.locator('xpath=(//tr[th[normalize-space()="Net sales"]])[1]/following-sibling::tr[1]');
    await expect(afterNet.locator('th')).toHaveText('Cash rounding');
    await expect(afterNet.locator('td')).toHaveText(eur(rounding));
    await closureSheet.getByTestId('closure-done').click();
    await expect(closureSheet).toHaveCount(0);

    // Reports: this fresh till's one sale is the period's only order, so the Taxes card's Rounding is exactly this sale's.
    await openArea(page, 'Reports');
    const taxes = page.getByTestId('card-taxes');
    const stat = (label: string) => taxes.getByText(label, { exact: true }).locator('..').locator(':scope > *').nth(1);
    await expect(stat('Rounding')).toHaveText(eur(rounding));
    await expect(stat('Gross')).toHaveText(eur(rounded));
  } finally {
    await adminFetch(token, `/admin/regions/${region.id}`, { metadata: { tally_cash_rounding_increment: restoreIncrement } });
    await setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity);
    // Soft, so a failed restore is reported without hiding the test's own failure.
    const { region: restored } = await adminFetch(token, `/admin/regions/${region.id}?fields=metadata`);
    expect.soft(restored.metadata?.tally_cash_rounding_increment, 'region metadata restored').toBe(before);
  }
});

async function openNewestSale(page: Page) {
  await openArea(page, 'Orders');
  await page.getByRole('button', { name: /^Open order / }).first().click();
  const sheet = page.getByTestId('order-detail-sheet');
  await expect(sheet.getByTestId('order-detail')).toBeVisible();
  return sheet;
}

type RefundPayload = { totalMinor: number; adjustmentMinor: number; cashRoundingMinor?: number };

test('a v2 emptying refund of a rounded cash sale with a line remainder hands back the rounding and Medusa refunds the exact money', async ({ page }) => {
  const token = await adminToken();
  const { regions } = await adminFetch(token, '/admin/regions?limit=100&fields=id,name,metadata');
  const region = (regions as { id: string; name: string; metadata: Record<string, unknown> | null }[]).find(({ name }) => name === 'Europe')!;
  const before = region.metadata?.tally_cash_rounding_increment;
  const restoreIncrement = typeof before === 'string' ? before : '';
  // E2E-2 (€3.50) and 3 × E2E-3 (3 × €4.25) ex 25% VAT: the lines' tax is €0.875 and €3.1875, so the per-line sold
  // figures (€4.38 + €15.94) exceed the paid €20.3125 by a cent (the line remainder), and €20.31 rounds to €20.30.
  const cart = ['E2E-2', 'E2E-3', 'E2E-3', 'E2E-3'];
  const levels = await Promise.all(['E2E-2', 'E2E-3'].map(sku => inventoryLevel(token, sku)));
  try {
    await adminFetch(token, `/admin/regions/${region.id}`, { metadata: { tally_cash_rounding_increment: '0.05' } });
    const sales = captureCommands<CashSale>(page);
    const refunds = captureCommands<RefundPayload>(page, 'order.refund');
    await signIn(page);
    const search = page.getByPlaceholder('Search products', { exact: true });
    for (const sku of cart) {
      await search.fill(sku);
      await search.press('Enter');
      await expect(search).toHaveValue('');
    }
    await expect(page.getByTestId('cart-checkout')).toHaveText(/^Checkout €\d+\.\d{2}$/);
    const exact = minorOf(await page.getByTestId('cart-checkout').textContent());
    const rounded = Math.round(exact / 5) * 5;
    await startTender(page, 'cash');
    const pane = page.getByTestId('tender-pane');
    await expect(pane.getByTestId('tender-quick-exact')).toHaveText(`Exact ${eur(rounded)}`);
    await pane.getByTestId('tender-quick-exact').click();
    await pane.getByTestId('tender-take').click();
    await expect(page.getByTestId('tender-complete')).toBeEnabled();
    await page.getByTestId('tender-complete').click();

    // 1. The sale: one signed rounding R ≠ 0 on the cash payment.
    await expect.poll(() => sales.map(({ status }) => status)).toEqual(['applied']);
    const { payload } = sales[0];
    const sale = `cart ${cart.join(', ')}; exact ${exact}, rounded ${rounded}, R ${payload.cashRoundings?.[0]?.minor}`;
    expect(payload.cashRoundings, sale).toHaveLength(1);
    const R = payload.cashRoundings![0].minor;
    expect(R, sale).toBe(rounded - exact);
    expect(R, sale).not.toBe(0);
    await page.getByRole('button', { name: 'New sale', exact: true }).click();
    await expectSalesSynced(page);

    // 2. Since contract 28, the store's quote includes the remainder in the lines, so the Rounding row shows the sale's R alone.
    let sheet = await openNewestSale(page);
    await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
    await sheet.getByTestId('order-detail-refund').click();
    const modal = page.getByTestId('refund-modal');
    await expect(modal).toBeVisible();
    const steppers = modal.locator('[data-testid^="refund-qty-"]');
    const formTotalText = modal.getByTestId('refund-total');
    const cashStep = modal.getByTestId('refund-cash-step');
    // 2a. One unit of a line whose cash total is off the €0.05 step shows the cash-step notice (#769), then goes back to 0.
    const totalsSeen: string[] = [];
    let offStep: { lineId: string; total: string; notice: string } | undefined;
    for (let index = 0; index < await steppers.count() && !offStep; index++) {
      const stepper = steppers.nth(index);
      const lineId = ((await stepper.getAttribute('data-testid')) ?? '').slice('refund-qty-'.length);
      await stepper.getByText('+', { exact: true }).click();
      await expect(formTotalText).not.toHaveText(eur(0));
      const total = (await formTotalText.textContent()) ?? '';
      totalsSeen.push(`${lineId} ${total}`);
      if (minorOf(total) % 5 !== 0) {
        await expect(cashStep).toBeVisible();
        await expect(cashStep).toContainText('The smallest cash step is €0.05.');
        offStep = { lineId, total, notice: (await cashStep.textContent()) ?? '' };
      } else await expect(cashStep).toHaveCount(0);
      await stepper.getByText('−', { exact: true }).click();
      await expect(formTotalText).toHaveText(eur(0));
    }
    expect(offStep, `no single line gives a refund total off the €0.05 step; totals seen: ${totalsSeen.join(', ')}`).toBeDefined();
    console.log(`refund cash step: line ${offStep!.lineId}, form total ${offStep!.total}, notice "${offStep!.notice}"`);
    await expect(cashStep).toHaveCount(0);
    for (let index = 0; index < await steppers.count(); index++) {
      const stepper = steppers.nth(index);
      const lineId = ((await stepper.getAttribute('data-testid')) ?? '').slice('refund-qty-'.length);
      const remaining = Number(await modal.getByTestId(`refund-remaining-${lineId}`).textContent());
      for (let press = 0; press < remaining; press++) await stepper.getByText('+', { exact: true }).click();
    }
    // The emptying total is the rounded sale, a multiple of €0.05: no notice.
    await expect(cashStep).toHaveCount(0);
    const row = modal.getByTestId('refund-rounding');
    await expect(row).toBeVisible();
    const rowText = (await row.textContent())!;
    const rowMinor = (/[-−]/.test(rowText) ? -1 : 1) * minorOf(rowText);
    expect(rowMinor, `${sale}; Rounding row ${rowText}`).toBe(R);
    await expect(formTotalText).toHaveText(eur(rounded));
    const formTotal = await refundInModal(page, { units: 0, reason: 'e2e v2 emptying refund with a remainder' });

    // 3. The captured order.refund: v2, R as cashRoundingMinor, no goodwill, the form's total, applied.
    await expect.poll(() => refunds.length > 0 && refunds.every(({ status }) => status !== undefined)).toBe(true);
    expect(refunds, sale).toHaveLength(1);
    const [refund] = refunds;
    expect(refund.version).toBe(2);
    expect(refund.payload.cashRoundingMinor).toBe(R);
    expect(refund.payload.adjustmentMinor).toBe(0);
    expect(refund.payload.totalMinor).toBe(formTotal);
    expect(refund.status, `code ${refund.code}; ${JSON.stringify(refund.payload)}`).toBe('applied');

    // 4. Medusa refunds the exact money: the refund total less the sale's rounding.
    const order = (await ordersByClientId(token)).find(({ metadata }) => metadata.tally_client_id === payload.clientOrderId)!;
    const { order: detail } = await adminFetch(token, `/admin/orders/${order.id}?fields=payment_collections.payments.refunds.amount`);
    const refunded = (detail.payment_collections as { payments: { refunds: { amount: number }[] }[] }[])
      .flatMap(({ payments }) => payments.flatMap(({ refunds: entries }) => entries.map(({ amount }) => Math.round(Number(amount) * 100))));
    expect(refunded.reduce((total, amount) => total + amount, 0)).toBe(refund.payload.totalMinor - R);

    // 5. Nothing is left to refund.
    await closeOrderDetail(page);
    sheet = await openNewestSale(page);
    await expect(sheet.getByTestId('order-detail-refunded')).toBeVisible({ timeout: 15_000 });
    await expect(sheet.getByTestId('order-detail-refund')).toHaveCount(0);
    // Paid and refunded are both on Medusa's exact basis, so an emptied rounded sale nets to zero (#855).
    await expect(sheet.getByTestId('order-detail-net-payment')).toHaveText(eur(0));
    await closeOrderDetail(page);

    // 6. The drawer: the float, the rounded sale, less the refund's cash (its total, R included).
    await openArea(page, 'POS');
    await openRegisterPanel(page);
    await expect(page.getByTestId('register-panel').getByTestId('register-panel-expected').getByText(/\d/))
      .toHaveText(eur(10000 + rounded - refund.payload.totalMinor));
  } finally {
    await adminFetch(token, `/admin/regions/${region.id}`, { metadata: { tally_cash_rounding_increment: restoreIncrement } });
    for (const level of levels) await setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity);
    const { region: restored } = await adminFetch(token, `/admin/regions/${region.id}?fields=metadata`);
    expect.soft(restored.metadata?.tally_cash_rounding_increment, 'region metadata restored').toBe(before);
  }
});
