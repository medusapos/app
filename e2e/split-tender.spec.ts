import { expect } from '@playwright/test';
import { addE2E1, adminToken, appliedResponse, backend, captureCommands, cartTab, completeSale, expectSalesSynced, ordersByClientId, signIn, test } from './helpers';

type Sale = { clientOrderId: string; totalMinor: number;
  payments: { method: string; amountMinor: number; tenderedMinor?: number; changeMinor?: number }[] };

test('a split card-and-cash sale reaches Medusa once at the till\'s total, with both payments, and the receipt lists both', async ({ page }) => {
  const token = await adminToken();
  const commands = captureCommands<Sale>(page);
  await signIn(page);
  await addE2E1(page);
  await addE2E1(page);
  const tillTotal = page.getByTestId('cart-checkout');
  await expect(tillTotal).toHaveText(/Checkout\D*5\.00$/);
  const totalMinor = Math.round(Number((await tillTotal.textContent())!.match(/(\d+\.\d{2})\D*$/)![1]) * 100);
  await page.getByTestId('cart-checkout').click();
  await expect(page.getByTestId('tender-pane')).toBeVisible();
  // TallyUI 3.14.0's tender pane takes split legs itself: pick a method, key the leg in (digits shift in from the right), Take.
  const keypad = page.getByTestId('tender-keypad');
  const key = async (amount: string) => {
    await keypad.getByRole('button', { name: 'Clear', exact: true }).click();
    for (const digit of amount.replace(/\D/g, '')) await keypad.getByRole('button', { name: digit, exact: true }).click();
  };
  await page.getByTestId('tender-method-external').click();
  await key('2.00');
  await page.getByTestId('tender-take').click();
  // TallyUI 4.0.0's headline captions "Remaining" (with its Split chip and "€2.00 of €5.00 paid"); the balance is the
  // large entry figure, pre-typed with it, so no separate tender-balance is drawn.
  await expect(page.getByTestId('tender-headline')).toHaveText(/^Remaining/);
  await expect(page.getByTestId('tender-balance')).toHaveCount(0);
  await expect(page.getByTestId('tender-entry-amount')).toHaveText('€3.00');
  await page.getByTestId('tender-method-cash').click();
  await key('5.00');
  const applied = appliedResponse(page);
  await page.getByTestId('tender-take').click();
  await completeSale(page);
  // (a) The last leg opens the paid screen with the change due.
  await expect(page.getByTestId('paid-change-figure')).toHaveText('Change €2.00');
  await expect(page.getByLabel(/^Total: \D*5\.00$/)).toBeVisible();
  await expect(page.getByLabel(/^Card terminal: \D*2\.00$/)).toBeVisible();
  await expect(page.getByLabel(/^Cash: \D*3\.00$/)).toBeVisible();
  await expect(page.getByLabel(/^Tendered: \D*5\.00$/)).toBeVisible();
  await expect(page.getByLabel(/^Change: \D*2\.00$/)).toBeVisible();
  const { results } = await (await applied).json();
  await page.getByRole('button', { name: 'New sale', exact: true }).click();
  await page.reload();
  await expectSalesSynced(page);
  expect(commands).toHaveLength(1);
  const [{ id, payload }] = commands;
  expect(results.filter((result: { id: string }) => result.id === id)).toEqual([
    expect.objectContaining({ status: 'applied', serverRefs: expect.objectContaining({ totalMinor }) }),
  ]);
  expect(payload.totalMinor).toBe(totalMinor);
  expect(payload.payments).toEqual([
    expect.objectContaining({ method: 'external', amountMinor: 200 }),
    expect.objectContaining({ method: 'cash', amountMinor: 300, tenderedMinor: 500, changeMinor: 200 }),
  ]);
  const orders = (await ordersByClientId(token)).filter((order) => order.metadata.tally_client_id === payload.clientOrderId);
  expect(orders).toHaveLength(1);
  expect(Math.round(orders[0].total * 100)).toBe(totalMinor);
  expect(orders[0].payment_status).toBe('captured');
  expect(orders[0].metadata).toHaveProperty('tally_payments', expect.any(Array));
  expect((orders[0].metadata as { tally_payments: unknown[] }).tally_payments).toHaveLength(2);
});

// as7, v2's Pay by item: Split, pick one of the line's two units on the bill, Take by card, then the rest in cash.
test('a picked unit by card and the rest in cash reach Medusa once at the till\'s total, the first payment the picked unit\'s money', async ({ page }) => {
  const token = await adminToken();
  const commands = captureCommands<Sale>(page);
  await signIn(page);
  await addE2E1(page);
  await addE2E1(page);
  const tillTotal = page.getByTestId('cart-checkout');
  await expect(tillTotal).toHaveText(/Checkout\D*5\.00$/);
  const totalMinor = Math.round(Number((await tillTotal.textContent())!.match(/(\d+\.\d{2})\D*$/)![1]) * 100);
  await tillTotal.click();
  await page.getByTestId('tender-split-chip').click();
  await page.getByTestId('tender-method-external').click();
  const bill = page.getByTestId('tender-order-summary');
  await bill.locator('[data-testid$="-pick-plus"]').click();
  await expect(bill.locator('[data-testid$="-pick-units"]')).toHaveText('1 of 2');
  const take = page.getByTestId('tender-take');
  await expect(take).toHaveText(/^Take \D*2\.50 in Card terminal$/);
  const pickedMinor = Math.round(Number((await take.textContent())!.match(/(\d+\.\d{2})/)![1]) * 100);
  await take.click();
  await expect(page.getByTestId('tender-entry-amount')).toHaveText(/2\.50$/);
  await page.getByTestId('tender-method-cash').click();
  const applied = appliedResponse(page);
  await take.click();
  await completeSale(page);
  await expect(page.getByLabel(/^Total: \D*5\.00$/)).toBeVisible();
  const { results } = await (await applied).json();
  await page.getByRole('button', { name: 'New sale', exact: true }).click();
  await page.reload();
  await expectSalesSynced(page);
  expect(commands).toHaveLength(1);
  const [{ id, payload }] = commands;
  expect(results.filter((result: { id: string }) => result.id === id)).toEqual([
    expect.objectContaining({ status: 'applied', serverRefs: expect.objectContaining({ totalMinor }) }),
  ]);
  expect(payload.totalMinor).toBe(totalMinor);
  expect(payload.payments).toEqual([
    expect.objectContaining({ method: 'external', amountMinor: pickedMinor }),
    expect.objectContaining({ method: 'cash', amountMinor: totalMinor - pickedMinor }),
  ]);
  const orders = (await ordersByClientId(token)).filter((order) => order.metadata.tally_client_id === payload.clientOrderId);
  expect(orders).toHaveLength(1);
  expect(Math.round(orders[0].total * 100)).toBe(totalMinor);
  expect(orders[0].payment_status).toBe('captured');
  expect((orders[0].metadata as { tally_payments: unknown[] }).tally_payments).toHaveLength(2);
});

// Phone Pay by item: on a phone the pane itself offers Pick items (TallyUI's pickList), swapping its keypad for the bill.
// The page starts at phone width (as parked-sales.spec.ts does): resizing after sign-in swapped the till's layout while
// the scans arrived, and one of the two E2E-1 adds was dropped now and then.
test.describe('at 390 × 844', () => {
  test.use({ viewport: { width: 390, height: 844 } });

test('on a phone, a unit picked through Pick items by card and the rest in cash reach Medusa once at the till\'s total', async ({ page }) => {
  const token = await adminToken();
  const commands = captureCommands<Sale>(page);
  await signIn(page);
  await addE2E1(page);
  await addE2E1(page);
  await cartTab(page).click();
  const tillTotal = page.getByTestId('cart-checkout');
  await expect(tillTotal).toHaveText(/Checkout\D*5\.00$/);
  const totalMinor = Math.round(Number((await tillTotal.textContent())!.match(/(\d+\.\d{2})\D*$/)![1]) * 100);
  await tillTotal.click();
  await page.getByTestId('tender-split-chip').click();
  await page.getByTestId('tender-method-external').click();
  const toggle = page.getByTestId('tender-pick-items');
  await expect(toggle).toHaveText('Pick items');
  await toggle.click();
  await expect(toggle).toHaveText('Back to keypad');
  await expect(page.getByTestId('tender-keypad')).toHaveCount(0);
  const list = page.getByTestId('tender-pick-list');
  await list.locator('[data-testid$="-pick-plus"]').click();
  await expect(list.locator('[data-testid$="-pick-units"]')).toHaveText('1 of 2');
  const take = page.getByTestId('tender-take');
  await expect(take).toHaveText(/^Take \D*2\.50 in Card terminal$/);
  const pickedMinor = Math.round(Number((await take.textContent())!.match(/(\d+\.\d{2})/)![1]) * 100);
  await take.click();
  await expect(page.getByTestId('tender-entry-amount')).toHaveText(/2\.50$/);
  await page.getByTestId('tender-method-cash').click();
  const applied = appliedResponse(page);
  await take.click();
  await completeSale(page);
  await expect(page.getByLabel(/^Total: \D*5\.00$/)).toBeVisible();
  const { results } = await (await applied).json();
  await page.getByRole('button', { name: 'New sale', exact: true }).click();
  await page.reload();
  await expectSalesSynced(page);
  expect(commands).toHaveLength(1);
  const [{ id, payload }] = commands;
  expect(results.filter((result: { id: string }) => result.id === id)).toEqual([
    expect.objectContaining({ status: 'applied', serverRefs: expect.objectContaining({ totalMinor }) }),
  ]);
  expect(payload.totalMinor).toBe(totalMinor);
  expect(payload.payments).toEqual([
    expect.objectContaining({ method: 'external', amountMinor: pickedMinor }),
    expect.objectContaining({ method: 'cash', amountMinor: totalMinor - pickedMinor }),
  ]);
  const orders = (await ordersByClientId(token)).filter((order) => order.metadata.tally_client_id === payload.clientOrderId);
  expect(orders).toHaveLength(1);
  expect(Math.round(orders[0].total * 100)).toBe(totalMinor);
  expect(orders[0].payment_status).toBe('captured');
  expect((orders[0].metadata as { tally_payments: unknown[] }).tally_payments).toHaveLength(2);
});
});

// ADR 0027 row 2: with the store's Stripe reader on (/info `terminal`, contract 22; the terminal routes answered here, as in
// card-reader.spec.ts), a cash leg stays manual and the card leg collects only the rest on the reader.
test('flag on: a split cash and card sale collects only the card part on the reader', async ({ page }) => {
  const collects: { clientPaymentId: string; amountMinor: number; readerId: string }[] = [];
  await page.route((url) => url.pathname.endsWith('/tally/v1/info'), async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), pluginContract: 22, terminal: { provider: 'stripe', currency: ['eur'] } } });
  });
  await page.route((url) => url.pathname.includes('/tally/v1/terminal/'), async (route) => {
    const path = new URL(route.request().url()).pathname.split('/tally/v1/terminal/')[1];
    if (path === 'readers') return route.fulfill({ json: { readers: [{ id: 'tmr_front', label: 'Front counter', status: 'online', default: true }], defaultReader: 'tmr_front', lockToDefault: false } });
    if (path === 'collect') collects.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, paymentIntentId: 'pi_e2e_split', state: path === 'collect' ? 'pending' : 'authorized' } });
  });
  const commands = captureCommands<Sale & { payments: { clientPaymentId?: string; reference?: string }[] }>(page);
  await signIn(page);
  await addE2E1(page);
  await addE2E1(page);
  await addE2E1(page);
  await expect(page.getByTestId('cart-checkout')).toHaveText(/Checkout\D*7\.50$/);
  await page.getByTestId('cart-checkout').click();
  const keypad = page.getByTestId('tender-keypad');
  await page.getByTestId('tender-method-cash').click();
  await keypad.getByRole('button', { name: 'Clear', exact: true }).click();
  for (const digit of '400') await keypad.getByRole('button', { name: digit, exact: true }).click();
  await page.getByTestId('tender-take').click();
  await expect(page.getByTestId('tender-entry-amount')).toHaveText('€3.50');
  await page.getByTestId('tender-method-external').click();
  await expect(page.getByTestId('reader-connection-status')).toHaveText(/(?:^| · )Connected(?:$| · )/);
  const applied = appliedResponse(page);
  await page.getByTestId('tender-take').click();
  await completeSale(page);
  await applied;
  expect(collects).toEqual([expect.objectContaining({ amountMinor: 350, readerId: 'tmr_front' })]);
  await expect.poll(() => commands.length).toBe(1);
  expect(commands[0].payload.payments).toEqual([
    expect.objectContaining({ method: 'cash', amountMinor: 400 }),
    expect.objectContaining({ method: 'external', amountMinor: 350, clientPaymentId: collects[0].clientPaymentId, reference: 'pi_e2e_split' }),
  ]);
});
