import { expect, type Page } from '@playwright/test';
import { addE2E1, adminToken, backend, captureCommands, cartLine, cartTab, discount, completeSale, expectSalesSynced, inventoryLevel, openRegisterPanel, ordersByClientId, productsTab, credentials, sellBySku, setInventoryLevel, signIn, storeRegister, test } from './helpers';
import { appliedResponse } from './helpers';

type Sale = { clientOrderId: string; totalMinor: number;
  lines: { quantity: number; unitPriceMinor: number; discountMinor?: number }[] };
// Each open sale's name in the strip: the blank cart is the "+" tab, so with one sale parked there is one.
const saleTabs = (page: Page) => page.getByTestId(/^open-sale-tab-.*-who$/);

test('park a sale, sell another, resume the first and complete it: both orders reach Medusa once at the till\'s figures', async ({ page }) => {
  const token = await adminToken();
  const commands = captureCommands<Sale>(page);
  await signIn(page);
  await addE2E1(page);
  await addE2E1(page);
  await page.getByTestId('new-sale-tab').click();
  await expect(saleTabs(page)).toHaveCount(1);
  await expect(page.getByTestId('cart-empty')).toBeVisible();
  expect(commands).toHaveLength(0);
  await page.reload();
  await expect(saleTabs(page)).toHaveCount(1);
  const secondApplied = appliedResponse(page);
  expect(await sellBySku(page, ['E2E-1'], 'exact')).toBe(2.5);
  const second = (await (await secondApplied).json()).results;
  await expect(saleTabs(page)).toHaveCount(1);
  await saleTabs(page).click();
  await expect(page.getByTestId('cart-checkout')).toContainText('5.00');
  await expect(page.getByTestId('open-orders-count')).toHaveCount(0);
  const firstApplied = appliedResponse(page);
  expect(await sellBySku(page, [], 'exact')).toBe(5);
  const first = (await (await firstApplied).json()).results;
  // A reload before the till has stored the answer sends the sale again (same id).
  await expectSalesSynced(page);
  await page.reload();
  await expectSalesSynced(page);
  expect(commands).toHaveLength(2);
  expect(new Set(commands.map(({ payload }) => payload.clientOrderId)).size).toBe(2);
  const orders = await ordersByClientId(token);
  for (const [index, totalMinor] of [250, 500].entries()) {
    const { id, payload } = commands[index];
    expect(payload.totalMinor).toBe(totalMinor);
    expect(payload.lines).toEqual([expect.objectContaining({ unitPriceMinor: 200, quantity: index + 1 })]);
    const result = [...second, ...first].filter((entry: { id: string }) => entry.id === id);
    expect(result).toEqual([expect.objectContaining({ status: 'applied', serverRefs: expect.objectContaining({ totalMinor }) })]);
    expect(result[0].warnings).toBeUndefined();
    const matching = orders.filter((order) => order.metadata.tally_client_id === payload.clientOrderId);
    expect(matching).toHaveLength(1);
    expect(Math.round(matching[0].total * 100)).toBe(totalMinor);
  }
});

test('a part-paid sale is set aside with its cash, survives a reload, and is finished later as one order (#1947)', async ({ page }, testInfo) => {
  const token = await adminToken();
  const level = await inventoryLevel(token, 'E2E-1');
  const commands = captureCommands<Sale & { payments: { method: string; amountMinor: number }[] }>(page);
  try {
    await signIn(page);
    await addE2E1(page);
    await addE2E1(page);
    await page.getByTestId('cart-checkout').click();
    await page.getByTestId('tender-method-cash').click();
    const keypad = page.getByTestId('tender-keypad');
    await keypad.getByRole('button', { name: 'Clear', exact: true }).click();
    for (const digit of '200') await keypad.getByRole('button', { name: digit, exact: true }).click();
    await page.getByTestId('tender-take').click();
    await expect(page.getByTestId('tender-headline')).toHaveText(/^Remaining/);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('tender-pane')).toHaveCount(0);

    await page.getByTestId('new-sale-tab').click();
    await expect(page.getByTestId('cart-empty')).toBeVisible();
    await expect(page.getByTestId('open-sale-refusal')).toHaveCount(0);
    await expect(saleTabs(page)).toHaveCount(1);
    const shot = testInfo.outputPath('part-paid-parked.png');
    await page.screenshot({ path: shot });
    await testInfo.attach('part-paid-parked.png', { path: shot, contentType: 'image/png' });
    // The register count warns of it; the cashier goes back to selling.
    await openRegisterPanel(page);
    await page.getByTestId('register-panel-close').click();
    await expect(page.getByTestId('count-partly-paid')).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId('count-open-carts')).toBeVisible();
    const countShot = testInfo.outputPath('part-paid-count.png');
    await page.screenshot({ path: countShot });
    await testInfo.attach('part-paid-count.png', { path: countShot, contentType: 'image/png' });
    await page.getByTestId('count-cancel').click();
    await expect(page.getByTestId('cart-empty')).toBeVisible();
    await page.reload();
    await expect(saleTabs(page)).toHaveCount(1);
    // The next customer is served in between.
    const nextApplied = appliedResponse(page);
    expect(await sellBySku(page, ['E2E-1'], 'exact')).toBe(2.5);
    await nextApplied;

    await saleTabs(page).click();
    await page.getByTestId('cart-checkout').click();
    await expect(page.getByTestId('tender-headline')).toHaveText(/^Remaining/);
    await expect(page.getByTestId('tender-entry-amount')).toHaveText('€3.00');
    await page.getByTestId('tender-method-cash').click();
    await page.getByTestId('tender-quick-exact').click();
    const applied = appliedResponse(page);
    await page.getByTestId('tender-take').click();
    await completeSale(page);
    await applied;

    expect(commands).toHaveLength(2);
    const { payload } = commands[1];
    expect(payload.totalMinor).toBe(500);
    expect(payload.payments).toEqual([
      expect.objectContaining({ method: 'cash', amountMinor: 200 }),
      expect.objectContaining({ method: 'cash', amountMinor: 300 }),
    ]);
    const orders = (await ordersByClientId(token)).filter((order) => order.metadata.tally_client_id === payload.clientOrderId);
    expect(orders).toHaveLength(1);
    expect(orders[0].total).toBe(5);
    // The drawer holds the float and both sales, once each: 100.00 + 2.50 + 5.00.
    await openRegisterPanel(page);
    await expect(page.getByTestId('register-panel-expected')).toContainText('€107.50');
  } finally {
    await setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity);
  }
});

const ROW_DISCARD = /^parked-discard-(?!confirm|cancel)/;
// The store answers with its other price mode from here on, so a fee parked before has other figures (TallyUI#3203).
async function flipPriceMode(page: Page) {
  await page.route('**/admin/price-preferences*', async (route) => {
    const response = await route.fetch();
    const body = await response.json() as { price_preferences: { is_tax_inclusive: boolean }[] };
    await route.fulfill({ response, json: { ...body, price_preferences: body.price_preferences.map((entry) => ({ ...entry, is_tax_inclusive: !entry.is_tax_inclusive })) } });
  });
  // The first load reads the setting and keeps it; the second starts with it.
  for (let load = 0; load < 2; load++) {
    const read = page.waitForResponse((response) => response.url().includes('/admin/price-preferences'));
    await page.reload();
    await (await read).finished();
    await expect(page.getByText(/Up to date · 5 products/)).toBeVisible();
  }
}

// Parks E2E-1 and a fee with 10.00 cash on it, and opens the discard panel's cash question once the store's price mode moved.
async function refusedWithCash(page: Page) {
  await addE2E1(page);
  await page.getByTestId('cart-add-menu').click();
  await page.getByRole('menuitem', { name: 'Add Fee', exact: true }).click();
  const form = page.getByTestId('charge-form');
  await form.getByLabel('Fee Name', { exact: true }).fill('Gift wrap');
  await form.getByLabel('Amount', { exact: true }).fill('20.00');
  await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
  await page.getByTestId('cart-checkout').click();
  await page.getByTestId('tender-method-cash').click();
  const keypad = page.getByTestId('tender-keypad');
  await keypad.getByRole('button', { name: 'Clear', exact: true }).click();
  for (const digit of '1000') await keypad.getByRole('button', { name: digit, exact: true }).click();
  await page.getByTestId('tender-take').click();
  await expect(page.getByTestId('tender-headline')).toHaveText(/^Remaining/);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('tender-pane')).toHaveCount(0);
  await page.getByTestId('new-sale-tab').click();
  await expect(page.getByTestId('cart-empty')).toBeVisible();
  await flipPriceMode(page);
  await saleTabs(page).click();
  await expect(page.getByTestId('open-sale-refusal')).toContainText('was not opened');
  const button = page.getByTestId('open-sale-discard');
  await expect(button).toHaveText('Discard sale');
  expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await attach(page, 'refused');
  await button.click();
  await page.getByTestId(ROW_DISCARD).click();
  await expect(page.getByTestId(/^parked-discard-confirm-/)).toBeDisabled();
  await attach(page, 'question');
}
async function attach(page: Page, state: string) {
  const path = test.info().outputPath(`parked-discard-${state}.png`);
  await page.screenshot({ path });
  await test.info().attach(`parked-discard-${state}.png`, { path, contentType: 'image/png' });
}

for (const { answer, testID, context, expected, report } of [
  { answer: 'kept', testID: /^parked-cash-kept-/, context: 'The cash of €10.00 stays in the drawer.', expected: 11000, report: /^closure-discarded-.*-kept$/ },
  { answer: 'given back', testID: /^parked-cash-given-back-/, context: 'The cash of €10.00 was given back.', expected: 10000, report: /^closure-discarded-.*-given-back$/ },
]) {
  test(`a parked sale that no longer opens is discarded with its cash ${answer}, and the store takes the close at variance 0`, async ({ page }) => {
    const closures = captureCommands<unknown>(page, 'register.closure.submit');
    await signIn(page);
    const { session } = await storeRegister();
    await refusedWithCash(page);
    await page.getByTestId(testID).click();
    const confirm = page.getByTestId(/^parked-discard-confirm-/);
    await confirm.click();
    const dialog = page.getByTestId('approval-dialog');
    await expect(dialog.getByTestId('approval-context')).toContainText(`Paid on it: €10.00. ${context}`);
    // Escape leaves the manager's dialog only: the sale stays in the panel, and its question is asked again.
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('parked-sales')).toBeVisible();
    await expect(page.getByTestId('parked-sales-error')).toHaveCount(0);
    await page.getByTestId(ROW_DISCARD).click();
    await page.getByTestId(testID).click();
    await confirm.click();
    await dialog.getByTestId('approval-email').fill(credentials.email);
    await dialog.getByTestId('approval-password').fill(credentials.password);
    await attach(page, 'approval');
    await dialog.getByTestId('approval-approve').click();
    await expect(page.getByTestId('parked-sales')).toHaveCount(0);
    await expect(saleTabs(page)).toHaveCount(0);
    await expect(page.getByTestId('open-sale-refusal')).toHaveCount(0);
    await expect(page.getByTestId('open-sale-discard')).toHaveCount(0);

    await openRegisterPanel(page);
    await page.getByTestId('register-panel-close').click();
    const count = page.getByTestId('register-count');
    await expect(count).toBeVisible();
    await expect(page.getByTestId('count-partly-paid')).toHaveCount(0);
    await expect(page.getByTestId('count-open-carts')).toHaveCount(0);
    await count.getByTestId('count-amount').fill((expected / 100).toFixed(2));
    await expect(count.getByTestId('count-result-word')).toHaveText('Exact');
    await count.getByTestId('count-close').click();
    // The closing report names the discarded sale, what became of its cash, and the manager.
    const sheet = page.getByTestId('closure-sheet');
    await expect(sheet.getByTestId(report)).toContainText('€10.00');
    await expect(sheet.getByText(`Approved by ${credentials.email}`)).toBeVisible();
    await expect.poll(() => closures.map(({ status }) => status), { timeout: 30_000 }).toEqual(['applied']);
    const response = await fetch(`${backend}/tally/v1/registers/register-1/closures`, { headers: { Authorization: `Bearer ${await adminToken()}` } });
    const stored = ((await response.json()).closures as { sessionId: string }[]).find(({ sessionId }) => sessionId === session!.id);
    expect(stored).toMatchObject({ expected: { cash: expected }, counted: { cash: expected }, variance: { cash: 0 } });
  });
}

test('an edited unit price settles in Medusa at the till\'s total with no warnings', async ({ page }) => {
  const token = await adminToken();
  const commands = captureCommands<Sale>(page);
  await signIn(page);
  await addE2E1(page);
  await addE2E1(page);
  await discount(page, 'line', 'Percent', '10');
  // v2's price popover: tap the line's price, key the new one in, Done.
  await cartLine(page, 'E2E product 1').getByTestId('price-popover-trigger').click();
  for (const key of ['3', 'decimal', '2', '0']) await page.getByTestId(`price-popover-keypad-key-${key}`).click();
  await page.getByTestId('price-popover-done').click();
  await expect(page.getByTestId('cart-checkout')).toContainText('7.20');
  const applied = appliedResponse(page);
  expect(await sellBySku(page, [], 'exact')).toBe(7.2);
  const { results } = await (await applied).json();
  // A reload before the till has stored the answer sends the sale again (same id).
  await expectSalesSynced(page);
  await page.reload();
  await expectSalesSynced(page);
  expect(commands).toHaveLength(1);
  const [{ id, payload }] = commands;
  expect(payload.totalMinor).toBe(720);
  expect(payload.lines).toEqual([expect.objectContaining({ unitPriceMinor: 320, quantity: 2, discountMinor: 64 })]);
  const result = results.find((entry: { id: string }) => entry.id === id);
  expect(result).toMatchObject({ status: 'applied', serverRefs: { totalMinor: 720 } });
  expect(result.warnings).toBeUndefined();
  const orders = (await ordersByClientId(token)).filter((order) => order.metadata.tally_client_id === payload.clientOrderId);
  expect(orders).toHaveLength(1);
  expect(Math.round(orders[0].total * 100)).toBe(720);
});

// The store's price of E2E-1 is 2.00 net. Going back to a sale takes up the store's current prices, but not over a price typed on the till.
test('a typed price stays when the cashier goes to another sale and back, and the store takes the order at it', async ({ page }) => {
  const token = await adminToken();
  const commands = captureCommands<Sale>(page);
  await signIn(page);
  await addE2E1(page);
  const price = cartLine(page, 'E2E product 1').getByTestId('price-popover-trigger');
  await price.click();
  for (const key of ['3', 'decimal', '2', '0']) await page.getByTestId(`price-popover-keypad-key-${key}`).click();
  await page.getByTestId('price-popover-done').click();
  await expect(price).toHaveText('€3.20');
  await page.getByTestId('new-sale-tab').click();
  await expect(page.getByTestId('cart-empty')).toBeVisible();
  await saleTabs(page).click();
  await expect(price).toHaveText('€3.20');
  await expect(page.getByTestId('cart-checkout')).toContainText('4.00');
  const applied = appliedResponse(page);
  expect(await sellBySku(page, [], 'exact')).toBe(4);
  await applied;
  await expectSalesSynced(page);
  expect(commands).toHaveLength(1);
  const { payload } = commands[0];
  expect(payload.lines).toEqual([expect.objectContaining({ unitPriceMinor: 320, quantity: 1 })]);
  const orders = (await ordersByClientId(token)).filter((order) => order.metadata.tally_client_id === payload.clientOrderId);
  expect(orders.map((order) => Math.round(order.total * 100))).toEqual([400]);
});

// v2's Open orders (row 08.4): the count shows at the strip's start only once the tabs overflow it; it opens the list in
// the cart's place, and a row switches to its sale. Adds E2E-1 to carts only (no stock moves) and completes no sale.
for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test.describe(`at ${viewport.width} × ${viewport.height}`, () => {
    test.use({ viewport });
    const phone = viewport.width < 600;
    // On a phone the cart, and so the strip, shows in the cart view, which the Cart tab opens (order-note.spec.ts's openCart).
    const openCart = async (page: Page) => { if (phone) await cartTab(page).click(); };
    const overflowing = (page: Page) => page.getByTestId('open-sale-tabs').getByRole('tablist')
      .evaluate((el) => el.scrollWidth > el.clientWidth + 1);

    test('with more open sales than the strip fits, the count opens Open orders and a row switches to that sale', async ({ page }) => {
      await signIn(page);
      const count = page.getByTestId('open-orders-count');
      let open = 0;
      let over = false;
      for (let round = 1; round <= 10 && !over; round++) {
        if (phone && round > 1) await productsTab(page).click();
        await addE2E1(page);
        await openCart(page);
        await page.getByTestId('new-sale-tab').click();
        await expect(page.getByTestId('cart-empty')).toBeVisible();
        open = round;
        await expect(saleTabs(page)).toHaveCount(open);
        if (!phone && open === 2) await expect(count).toHaveCount(0);
        over = await overflowing(page);
        // The count follows the strip: hidden while every tab fits, shown once they overflow.
        await expect(count).toHaveCount(over ? 1 : 0);
      }
      expect(over, 'the strip overflows within 10 open sales').toBe(true);
      await expect(count).toBeVisible();
      await count.click();
      const list = page.getByTestId('open-orders-list');
      await expect(list).toBeVisible();
      await expect(list.getByTestId(/^open-orders-row-.*-who$/)).toHaveCount(open);
      await expect(list.getByTestId(/^open-orders-row-.*-state$/)).toHaveText(Array(open).fill('Parked'));
      await expect(list.getByTestId(/^open-orders-row-.*-age$/).first()).toHaveText(/^(now|\d+ min)$/);
      await expect(page.getByTestId('cart-empty')).toBeHidden();
      const first = list.getByTestId(/^open-orders-row-.*-total$/).first();
      const total = (await first.textContent())!;
      await first.click();
      await expect(list).toHaveCount(0);
      await expect(page.getByTestId('cart-checkout')).toContainText(total);
      // The list is gone and nothing held the focus: the tab of the sale on screen has it.
      const current = page.getByTestId('open-sale-tabs').getByRole('tab', { selected: true });
      await expect(current).toHaveCount(1);
      await expect(current).toBeFocused();
      // The same after closing it with the keyboard.
      await count.focus();
      await page.keyboard.press('Enter');
      await expect(list).toBeVisible();
      await page.getByTestId('open-orders-close').focus();
      await page.keyboard.press('Enter');
      await expect(list).toHaveCount(0);
      await expect(current).toBeFocused();
    });
  });
}
