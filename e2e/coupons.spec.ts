import { expect, type Page, type Response } from '@playwright/test';
import { addE2E1, adminToken, backend, captureCommands, cartTab, cartTaxRow, cartTotalRow, expectSalesSynced, inventoryLevel, openArea, ordersByClientId, setInventoryLevel, signIn, tenderCash, test } from './helpers';
import { appliedResponse, saleResults } from './helpers';

// Till coupons (ADR 0025, parity row 7): the till prices a Medusa promotion code through POST /tally/v1/promotions/preview
// and a coupon sale goes out as order.create v9 (v6 before #781 rung 9a); the plugin writes the coupon as an item adjustment carrying the promotion.
type Sale = {
  clientOrderId: string;
  lines: { clientLineId: string }[];
  coupons?: {
    code: string; couponId: string; discountMinor: number; discountTaxMinor: number;
    lines?: { clientLineId: string; discountMinor: number; discountTaxMinor: number }[];
  }[];
};
type Adjustment = { amount: number; promotion_id: string | null; code: string | null };

// A manual, fixed promotion of `amount` EUR across the items, as an admin creates it; the code is stored upper case.
async function createPromotion(token: string, { code, amount }: { code: string; amount: number }): Promise<{ id: string; code: string }> {
  const response = await fetch(`${backend}/admin/promotions`, { method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, type: 'standard', status: 'active', is_automatic: false, is_tax_inclusive: false,
      application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: amount, currency_code: 'eur' } }) });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  return (await response.json()).promotion;
}
const uniqueCode = (prefix: string) => `${prefix}-${Date.now()}`;

const sheet = (page: Page) => page.getByTestId('cart-add-discount-sheet');
const couponRows = (page: Page) => page.locator('[data-testid^="coupon-row-"]');
async function applyCode(page: Page, code: string) {
  await page.getByTestId('cart-add-menu').click();
  await page.getByRole('menuitem', { name: 'Add Discount' }).click();
  await page.getByTestId('add-discount-kind-coupon').click();
  await page.getByTestId('add-coupon-combobox').click();
  await page.getByTestId('add-coupon-search-input').fill(code);
  await page.getByTestId('add-coupon-combobox').click();
  await page.getByTestId('add-coupon-submit').click();
}

test.describe('phone coupon layout', () => {
  test.use({ viewport: { width: 360, height: 740 } });

  test('at 360 px a long code shortens in its chip and the amount and ✕ stay on the row', async ({ page }) => {
    const promotion = await createPromotion(await adminToken(), { code: uniqueCode('E2E-MUCH-LONGER-CODE-X'), amount: 1 });
    await signIn(page);
    await addE2E1(page);
    await cartTab(page).click();
    await applyCode(page, promotion.code);
    await expect(sheet(page)).toHaveCount(0);
    const row = page.getByTestId(`coupon-row-${promotion.code.toLowerCase()}`);
    await expect(row).toBeVisible();
    const rowBox = (await row.boundingBox())!;
    const chip = (await row.getByTestId('discount-chip').boundingBox())!;
    const amount = (await row.getByText('−€1.00', { exact: true }).boundingBox())!;
    const remove = (await row.getByRole('button', { name: `Remove coupon ${promotion.code}`, exact: true }).boundingBox())!;
    const rowRight = rowBox.x + rowBox.width;
    for (const box of [amount, remove]) {
      expect(box.x).toBeGreaterThanOrEqual(rowBox.x - 1);
      expect(box.x + box.width).toBeLessThanOrEqual(rowRight + 1);
    }
    expect(chip.x + chip.width).toBeLessThanOrEqual(amount.x + 1);
    expect(amount.height).toBeLessThan(chip.height);
    expect(rowRight).toBeLessThanOrEqual(360);
  });
});

test('a listed coupon applies from the Add Discount Coupon tab', async ({ page }) => {
  const promotion = await createPromotion(await adminToken(), { code: uniqueCode('E2E-LIST'), amount: 1 });
  await signIn(page);
  await addE2E1(page);
  await page.getByTestId('cart-add-menu').click();
  await page.getByRole('menuitem', { name: 'Add Discount' }).click();
  await page.getByTestId('add-discount-kind-coupon').click();
  await page.getByTestId('add-coupon-combobox').click();
  await page.getByTestId('add-coupon-search-input').fill(promotion.code);
  await page.getByTestId(`add-coupon-option-${promotion.code}`).click();
  await page.getByTestId('add-coupon-submit').click();
  await expect(page.getByTestId('cart-add-discount-sheet')).toHaveCount(0);
  await expect(couponRows(page)).toHaveCount(1);
  await expect(couponRows(page)).toContainText(promotion.code);
});

test('with no store list (older plugin) the Coupon tab still applies a typed code that is not listed', async ({ page }) => {
  const promotion = await createPromotion(await adminToken(), { code: uniqueCode('E2E-NOLIST'), amount: 1 });
  const listPath = (url: URL) => url.pathname === '/tally/v1/promotions';
  await page.route(listPath, async route => {
    if (route.request().method() !== 'GET') return route.continue();
    await route.fulfill({ response: await route.fetch(), status: 404, body: '{}' });
  });
  await signIn(page);
  await addE2E1(page);
  await page.getByTestId('cart-add-menu').click();
  await Promise.all([page.waitForResponse(response => listPath(new URL(response.url())) && response.request().method() === 'GET' && response.status() === 404),
    page.getByRole('menuitem', { name: 'Add Discount' }).click()]);
  await page.getByTestId('add-discount-kind-coupon').click();
  await page.getByTestId('add-coupon-combobox').click();
  await expect(page.getByText('No coupons found')).toBeVisible();
  await expect(page.getByTestId(`add-coupon-option-${promotion.code}`)).toHaveCount(0);
  await page.getByTestId('add-coupon-search-input').fill(promotion.code);
  await page.getByTestId('add-coupon-combobox').click();
  await page.getByTestId('add-coupon-submit').click();
  await expect(page.getByTestId(`coupon-row-${promotion.code.toLowerCase()}`)).toBeVisible();
  await expect(sheet(page)).toHaveCount(0);
  await expect(page.getByTestId('cart-checkout')).toHaveText(/^Checkout\D*1\.25$/);
});

test('a €1.00 coupon typed in lower case prices the cart at €3.75, and Medusa writes the same order with the promotion\'s adjustment', async ({ page }) => {
  const token = await adminToken();
  // The suite shares E2E-1 stock (as order-note.spec.ts does): read its level before this test sells anything, and give
  // it back once the sale has applied, also when the test fails.
  const level = await inventoryLevel(token, 'E2E-1');
  let saleApplied: Promise<Response> | undefined;
  try {
    const promotion = await createPromotion(token, { code: uniqueCode('E2E-SAVE'), amount: 1 });
    const commands = captureCommands<Sale>(page);
    await signIn(page);
    await addE2E1(page);
    await addE2E1(page);
    await applyCode(page, promotion.code.toLowerCase());
    const row = page.getByTestId(`coupon-row-${promotion.code.toLowerCase()}`);
    await expect(row).toContainText(promotion.code);
    await expect(row).toContainText(/−\D*1\.00/);
    await expect(sheet(page)).toHaveCount(0);
    // 2 × €2.00 less the €1.00 coupon is €3.00 net, plus 25% VAT (€0.75) = €3.75.
    await expect(page.getByTestId('cart-checkout')).toHaveText(/^Checkout\D*3\.75$/);
    await expect(cartTotalRow(page, 'Subtotal')).toHaveText(/^Subtotal\D*4\.00$/);
    await expect(cartTaxRow(page)).toHaveText(/^VAT 25%Excluding tax\D*0\.75$/);
    // The coupon reads on its own row, never again as a cart Discount.
    await expect(cartTotalRow(page, 'Discount').filter({ hasText: /1\.00/ })).toHaveCount(0);
    const applied = saleApplied = appliedResponse(page);
    await page.getByTestId('cart-checkout').click();
    await tenderCash(page, 'exact');
    await page.getByRole('button', { name: 'Complete sale', exact: true }).click();
    await expect(page.getByLabel(/^Total: /)).toHaveAttribute('aria-label', /^Total: \D*3\.75$/);
    await page.getByRole('button', { name: 'New sale', exact: true }).click();
    const results = await saleResults(await applied);
    expect(results).toEqual([expect.objectContaining({ status: 'applied' })]);
    expect(results[0].warnings).toBeUndefined();
    expect(commands).toHaveLength(1);
    const [{ version, payload }] = commands;
    // The plugin advertises version 9 (#781), so a coupon sale carries per-line shares.
    expect(version).toBe(9);
    expect(payload.coupons).toEqual([expect.objectContaining({ couponId: promotion.id, discountMinor: 100 })]);
    const shares = payload.coupons![0].lines;
    expect(shares?.map(share => share.clientLineId).sort()).toEqual(payload.lines.map(line => line.clientLineId).sort());
    expect(shares?.reduce((sum, share) => sum + share.discountMinor, 0)).toBe(100);
    expect(shares?.reduce((sum, share) => sum + share.discountTaxMinor, 0)).toBe(25);
    expect(results[0].serverRefs.totalMinor).toBe(375);
    const [order] = (await ordersByClientId(token)).filter((entry) => entry.metadata.tally_client_id === payload.clientOrderId);
    expect(Math.round(order.total * 100)).toBe(375);
    const response = await fetch(`${backend}/admin/orders/${order.id}?fields=items.adjustments.*`, { headers: { Authorization: `Bearer ${token}` } });
    expect(response.ok, await response.clone().text()).toBeTruthy();
    const { order: { items } } = await response.json();
    const adjustments = (items as { adjustments: Adjustment[] }[]).flatMap((item) => item.adjustments).filter((adjustment) => adjustment.promotion_id);
    expect(adjustments.length).toBeGreaterThan(0);
    for (const adjustment of adjustments) expect(adjustment).toMatchObject({ promotion_id: promotion.id, code: promotion.code });
    expect(Math.round(adjustments.reduce((sum, adjustment) => sum + Number(adjustment.amount), 0) * 100)).toBe(100);
  } finally {
    await saleApplied?.catch(() => undefined);
    await setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity);
  }
});

// A8 (TallyUI#1674 stopgap): another device has none of this till's pos_orders, so the sale opens there as a store order.
test('a store order opened on another device shows its coupon code in the Discount chip', async ({ page, browser, baseURL }) => {
  const token = await adminToken();
  const level = await inventoryLevel(token, 'E2E-1');
  const contextB = await browser.newContext({ baseURL, viewport: { width: 1280, height: 800 } });
  try {
    const promotion = await createPromotion(token, { code: uniqueCode('E2E-STORE'), amount: 1 });
    const commands = captureCommands<Sale>(page);
    await signIn(page);
    await addE2E1(page);
    await applyCode(page, promotion.code.toLowerCase());
    await expect(sheet(page)).toHaveCount(0);
    await page.getByTestId('cart-checkout').click();
    await tenderCash(page, 'exact');
    await page.getByRole('button', { name: 'Complete sale', exact: true }).click();
    await page.getByRole('button', { name: 'New sale', exact: true }).click();
    await expectSalesSynced(page);
    const [order] = (await ordersByClientId(token)).filter((entry) => entry.metadata.tally_client_id === commands[0].payload.clientOrderId);
    await contextB.addInitScript(() => { localStorage['medusapos.scale'] ??= 'regular'; });
    const tillB = await contextB.newPage();
    await signIn(tillB);
    await openArea(tillB, 'Orders');
    await tillB.getByRole('button', { name: new RegExp(`^Open order (.* · )?#${order.display_id}$`) }).click();
    const detail = tillB.getByTestId('store-order-detail-sheet').getByTestId('store-order-detail');
    await expect(detail).toBeVisible();
    await expect(tillB.getByTestId('order-detail-sheet')).toHaveCount(0);
    await expect(detail.getByText(promotion.code.toUpperCase(), { exact: true })).toBeVisible({ timeout: 15_000 });
  } finally {
    await contextB.close();
    await setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity);
  }
});

test('removing an applied coupon takes its row away and puts the Total back to €2.50', async ({ page }) => {
  const promotion = await createPromotion(await adminToken(), { code: uniqueCode('E2E-REMOVE'), amount: 1 });
  await signIn(page);
  await addE2E1(page);
  await expect(page.getByTestId('cart-checkout')).toHaveText(/^Checkout\D*2\.50$/);
  await applyCode(page, promotion.code);
  await expect(sheet(page)).toHaveCount(0);
  const row = page.getByTestId(`coupon-row-${promotion.code.toLowerCase()}`);
  await expect(row).toBeVisible();
  // €2.00 − €1.00 = €1.00 net, plus 25% VAT.
  await expect(page.getByTestId('cart-checkout')).toHaveText(/^Checkout\D*1\.25$/);
  await page.getByRole('button', { name: `Remove coupon ${promotion.code}`, exact: true }).click();
  await expect(couponRows(page)).toHaveCount(0);
  await expect(page.getByTestId('cart-checkout')).toHaveText(/^Checkout\D*2\.50$/);
});

test('an unknown code shows the store\'s refusal in the open sheet and adds no row', async ({ page }) => {
  const code = uniqueCode('NO-SUCH-CODE');
  await signIn(page);
  await addE2E1(page);
  await applyCode(page, code);
  // The plugin's not_found sentence (packages/medusa-plugin/src/workflows/tally-coupons/price-coupons.ts).
  await expect(sheet(page).getByRole('alert')).toHaveText("This coupon code isn't known to the store.");
  await expect(couponRows(page)).toHaveCount(0);
  await expect(sheet(page)).toBeVisible();
  await expect(page.getByTestId('cart-checkout')).toHaveText(/^Checkout\D*2\.50$/);
});

test('with the preview unreachable Apply says coupons need a connection; once it is back the coupon applies', async ({ page }) => {
  const promotion = await createPromotion(await adminToken(), { code: uniqueCode('E2E-OFFLINE'), amount: 1 });
  await signIn(page);
  await addE2E1(page);
  const preview = '**/tally/v1/promotions/preview';
  await page.route(preview, (route) => route.abort());
  await applyCode(page, promotion.code);
  await expect(sheet(page).getByRole('alert')).toHaveText('Coupons need a connection to the store');
  await expect(couponRows(page)).toHaveCount(0);
  await page.unroute(preview);
  await sheet(page).getByTestId('add-coupon-submit').click();
  await expect(page.getByTestId(`coupon-row-${promotion.code.toLowerCase()}`)).toBeVisible();
  await expect(sheet(page)).toHaveCount(0);
  await expect(page.getByTestId('cart-checkout')).toHaveText(/^Checkout\D*1\.25$/);
});
