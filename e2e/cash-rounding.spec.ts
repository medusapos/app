import { expect, type Page } from '@playwright/test';
import { adminToken, backend, captureCommands, cartTotalRow, discount, addE2E1, inventoryLevel, openArea, openRegisterPanel, ordersByClientId, setInventoryLevel, signIn, startTender, test } from './helpers';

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
    await expect(cartTotalRow(page, 'Discount').getByText('−€0.02', { exact: true })).toBeVisible();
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

    // Close Register 1: the drawer holds the float and the rounded cash; the Z report's Cash rounding row follows Sales.
    await openRegisterPanel(page);
    const panel = page.getByTestId('register-panel');
    await expect(panel.getByTestId('register-panel-expected').getByText(/\d/)).toHaveText(eur(10000 + rounded));
    await panel.getByTestId('register-panel-close').click();
    const count = page.getByTestId('register-count');
    await count.getByTestId('count-amount').fill(((10000 + rounded) / 100).toFixed(2));
    await count.getByTestId('count-close').click();
    const closureSheet = page.getByTestId('closure-sheet');
    await expect(closureSheet.getByTestId('closure-number')).toHaveText(/^Closure #\d+$/);
    await closureSheet.getByTestId('closure-print').click();
    const afterSales = page.frameLocator('#closure-print-frame').locator('xpath=//tr[th[normalize-space()="Sales"]]/following-sibling::tr[1]');
    await expect(afterSales.locator('th')).toHaveText('Cash rounding');
    await expect(afterSales.locator('td')).toHaveText(eur(rounding));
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
