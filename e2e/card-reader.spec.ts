import { expect, type Page, type Request } from '@playwright/test';
import { addE2E1, adminToken, appliedResponse, backend, captureCommands, completeSale, inventoryLevel, openArea,
  setInventoryLevel, signIn, tenderCash, test } from './helpers';

// ADR 0027 PR 4: on plugin contract 22 with `terminal` on /info for the till's currency, the card method collects on the
// store's Stripe reader through /tally/v1/terminal/{collect,status,cancel,readers}. The e2e dev store has no terminal
// option, so /info is the real answer with `terminal` added, and the four terminal routes are answered here. order.create
// goes to the real store, which records the leg as a plain card leg (it holds no terminal row for it).

type Leg = { method: string; amountMinor: number; clientPaymentId?: string; reference?: string };
type Sale = { clientOrderId: string; totalMinor: number; payments: Leg[] };
type Collect = { clientPaymentId: string; amountMinor: number; currency: string; readerId: string };
type Mock = { collects: Collect[]; statuses: URLSearchParams[]; cancels: { clientPaymentId: string; paymentIntentId: string }[]; requests: string[];
  lockToDefault: boolean; undo: () => Promise<void> };

let token: string;
let level: Awaited<ReturnType<typeof inventoryLevel>>;
test.beforeEach(async () => {
  token = await adminToken();
  level = await inventoryLevel(token, 'E2E-1');
});
test.afterEach(async () => {
  await setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity);
});

const readers = {
  readers: [
    { id: 'tmr_front', label: 'Front counter', status: 'online', default: true },
    { id: 'tmr_back', label: 'Back counter', status: 'online', default: false },
  ],
  defaultReader: 'tmr_front', lockToDefault: false,
};

// Mocks /info and the terminal routes. `hold` keeps every status pending until the till cancels.
async function storeTerminal(page: Page, { currency = ['eur'], lockToDefault = false, hold = false } = {}): Promise<Mock> {
  const info = (url: URL) => url.pathname.endsWith('/tally/v1/info');
  const terminal = (url: URL) => url.pathname.includes('/tally/v1/terminal/');
  const mock: Mock = { collects: [], statuses: [], cancels: [], requests: [], lockToDefault,
    // unroute would auto-continue /info during route.fetch(), so the later route.fulfill() would throw (#1229).
    undo: async () => { await page.unrouteAll({ behavior: 'wait' }); } };
  await page.route(info, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, pluginContract: 22, terminal: { provider: 'stripe', currency } } });
  });
  await page.route(terminal, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.split('/tally/v1/terminal/')[1];
    mock.requests.push(path);
    const intent = 'pi_e2e_1';
    if (path === 'readers') return route.fulfill({ json: { ...readers, lockToDefault: mock.lockToDefault } });
    if (path === 'collect') {
      mock.collects.push(request.postDataJSON() as Collect);
      return route.fulfill({ json: { ok: true, paymentIntentId: intent, state: 'pending' } });
    }
    if (path === 'cancel') {
      mock.cancels.push(request.postDataJSON());
      return route.fulfill({ json: { ok: true, paymentIntentId: intent, state: 'cancelled' } });
    }
    mock.statuses.push(url.searchParams);
    const state = mock.cancels.length > 0 ? 'cancelled' : hold ? 'pending' : 'authorized';
    return route.fulfill({ json: { ok: true, paymentIntentId: intent, state } });
  });
  return mock;
}

async function cardReaders(page: Page) {
  await openArea(page, 'Settings');
  await page.getByTestId('settings-nav-card-readers').click();
  await expect(page.getByTestId('settings-card-readers')).toBeVisible();
}

async function sendCard(page: Page, partial = false) {
  await page.getByTestId('cart-checkout').click();
  await page.getByTestId('tender-method-external').click();
  await expect(page.getByTestId('reader-connection-status')).toHaveText(/(?:^| · )Connected(?:$| · )/);
  if (partial) {
    const keypad = page.getByTestId('tender-keypad');
    for (const name of ['Clear', '2', '0', '0']) await keypad.getByRole('button', { name, exact: true }).click();
  }
  await page.getByTestId('tender-take').click();
}

test('flag on: a card sale collects on the chosen reader and order.create carries its intent', async ({ page }) => {
  const mock = await storeTerminal(page);
  const commands = captureCommands<Sale>(page);
  await signIn(page);
  await cardReaders(page);
  await page.getByTestId('settings-card-reader-tmr_back-use').click();
  await expect(page.getByTestId('settings-card-reader-tmr_back-state')).toHaveText('Selected');
  await openArea(page, 'POS');
  await addE2E1(page);
  await addE2E1(page);
  await expect(page.getByTestId('cart-checkout')).toHaveText(/Checkout\D*5\.00$/);
  const applied = appliedResponse(page);
  await sendCard(page);
  await expect.poll(() => mock.statuses.length).toBeGreaterThan(0);
  await completeSale(page);
  await applied;
  expect(mock.collects).toHaveLength(1);
  const [collect] = mock.collects;
  expect(collect).toEqual(expect.objectContaining({ amountMinor: 500, readerId: 'tmr_back' }));
  expect(collect.currency.toLowerCase()).toBe('eur');
  expect(mock.statuses[0].get('clientPaymentId')).toBe(collect.clientPaymentId);
  expect(mock.statuses[0].get('paymentIntentId')).toBe('pi_e2e_1');
  await expect.poll(() => commands.length).toBe(1);
  expect(commands[0].payload.payments).toEqual([
    expect.objectContaining({ method: 'external', amountMinor: commands[0].payload.totalMinor, clientPaymentId: collect.clientPaymentId, reference: 'pi_e2e_1' }),
  ]);
  expect(commands[0].payload.totalMinor).toBe(500);
});

test('cancel before the card is presented releases the leg', async ({ page }) => {
  const mock = await storeTerminal(page, { hold: true });
  const commands = captureCommands<Sale>(page);
  await signIn(page);
  await addE2E1(page);
  await sendCard(page);
  await expect.poll(() => mock.statuses.length).toBeGreaterThan(0);
  await page.getByTestId('terminal-leg-cancel').click();
  await expect.poll(() => mock.cancels.length).toBe(1);
  expect(mock.cancels[0]).toEqual({ clientPaymentId: mock.collects[0].clientPaymentId, paymentIntentId: 'pi_e2e_1' });
  await page.getByTestId('terminal-leg-another').click();
  await page.getByTestId('tender-method-cash').click();
  const applied = appliedResponse(page);
  await tenderCash(page, 'exact');
  await completeSale(page);
  await applied;
  await expect.poll(() => commands.length).toBe(1);
  expect(commands[0].payload.payments.filter((leg) => leg.method === 'external')).toEqual([]);
  expect(commands[0].payload.payments).toEqual([expect.objectContaining({ method: 'cash' })]);
});

test('flag off keeps the external card and calls no terminal route', async ({ page }) => {
  const mock = await storeTerminal(page, { currency: ['gbp'] });
  const terminalCalls: Request[] = [];
  page.on('request', (request) => { if (new URL(request.url()).pathname.includes('/tally/v1/terminal/')) terminalCalls.push(request); });
  const commands = captureCommands<Sale>(page);
  await signIn(page);
  await addE2E1(page);
  // (b) Leave €0.50 due so the manual card tender stays open for the reader check.
  await page.getByTestId('cart-checkout').click();
  await page.getByTestId('tender-method-external').click();
  const keypad = page.getByTestId('tender-keypad');
  for (const name of ['Clear', '2', '0', '0']) await keypad.getByRole('button', { name, exact: true }).click();
  await page.getByLabel('Terminal reference', { exact: true }).fill('T-1');
  await page.getByTestId('tender-take').click();
  await expect(page.getByTestId('tender-entry-amount')).toHaveText('€0.50');
  await expect(page.getByTestId('reader-connection')).toHaveCount(0);
  await page.getByTestId('tender-method-cash').click();
  const applied = appliedResponse(page);
  await tenderCash(page, 'exact');
  await completeSale(page);
  await applied;
  await expect.poll(() => commands.length).toBe(1);
  expect(commands[0].payload.payments).toEqual([
    expect.objectContaining({ method: 'external', amountMinor: 200, reference: 'T-1' }),
    expect.objectContaining({ method: 'cash', amountMinor: 50 }),
  ]);
  await cardReaders(page);
  await expect(page.getByTestId('settings-card-readers-how')).toBeVisible();
  expect(mock.requests).toEqual([]);
  expect(terminalCalls).toEqual([]);
});

test('Settings › Card readers: Use this reader, Selected, Set by the store', async ({ page }) => {
  const mock = await storeTerminal(page);
  await signIn(page);
  await cardReaders(page);
  await expect(page.getByTestId('settings-card-readers')).toContainText('The store drives these over the network. This till pays with the selected one.');
  await expect(page.getByTestId('settings-card-reader-tmr_front')).toContainText('Front counter');
  await expect(page.getByTestId('settings-card-reader-tmr_front-status')).toHaveText('Online');
  await expect(page.getByTestId('settings-card-reader-tmr_front-state')).toHaveText('Selected');
  await page.getByTestId('settings-card-reader-tmr_back-use').click();
  await expect(page.getByTestId('settings-card-reader-tmr_back-state')).toHaveText('Selected');
  await expect(page.getByTestId('settings-card-reader-tmr_front-use')).toHaveText('Use this reader');
  expect(Object.entries(await page.evaluate(() => ({ ...localStorage })))
    .filter(([key]) => key.startsWith('medusapos.card-reader.'))).toEqual([[expect.any(String), 'tmr_back']]);

  // The routes stay in place: taking them off and adding them again just before the reload aborted it (#1361).
  mock.lockToDefault = true;
  await page.reload();
  await cardReaders(page);
  await expect(page.getByTestId('settings-card-reader-tmr_front-state')).toHaveText('Set by the store');
  await expect(page.getByTestId('settings-card-reader-tmr_back-state')).toHaveCount(0);
  await expect(page.getByTestId(/^settings-card-reader-.*-use$/)).toHaveCount(0);
});

async function waitForLiveCardDraft(page: Page, status: 'captured' | 'pending') {
  await expect.poll(() => page.evaluate(async ({ base, status }) => {
    const { docs } = await (window as unknown as {
      __medusaposDumpAppStore: (url: string) => Promise<{ docs: { drafts: { data: string }[] } }>;
    }).__medusaposDumpAppStore(base);
    return docs.drafts.some(({ data }) => {
      const draft = JSON.parse(data) as { live?: unknown; payments: { method: string; status: string }[] };
      return draft.live && draft.payments.some(leg => leg.method === 'external' && leg.status === status);
    });
  }, { base: backend, status }), { timeout: 10_000 }).toBe(true);
}

test('after a reload a captured card payment is checked and included once in the sale', async ({ page }) => {
  const mock = await storeTerminal(page);
  const commands = captureCommands<Sale>(page);
  await signIn(page);
  await addE2E1(page);
  await addE2E1(page);
  // (b) A €2.00 card leg leaves a live draft to check after reload.
  await sendCard(page, true);
  await expect.poll(() => mock.statuses.length).toBeGreaterThan(0);
  await expect(page.getByTestId('tender-entry-amount')).toHaveText('€3.00');
  await waitForLiveCardDraft(page, 'captured');
  await page.reload();
  const before = mock.statuses.length;

  const restored = page.getByTestId('cart-restored');
  const restartLegs = page.getByTestId('cart-restart-legs');
  await expect(restored).toBeVisible();
  await expect(restored).toContainText('Sale brought back');
  await expect(restartLegs).toBeVisible();
  await expect(restartLegs).toContainText('Card payment to check');
  await expect(page.getByTestId(/^cart-restart-recheck-/)).toHaveCount(1);
  await page.getByTestId('cart-checkout').click();
  await page.getByTestId('tender-method-cash').click();
  await page.getByTestId('tender-quick-exact').click();
  await page.getByTestId('tender-take').click();
  await expect(page.getByRole('alert')).toContainText("hasn't been checked with the store yet");
  const retry = page.getByRole('button', { name: 'Retry', exact: true });
  await expect(retry).toBeVisible();
  expect(commands).toHaveLength(0);
  const { clientPaymentId } = mock.collects[0];
  // The check settles the last open payment, so "Complete on paid" completes the sale without a second press (TallyUI 6.52.0, #3057).
  await Promise.all([appliedResponse(page), page.getByTestId(`tender-leg-${clientPaymentId}-restart-check`).click()]);
  expect(mock.statuses.length).toBe(before + 1);
  expect(mock.statuses.at(-1)?.get('paymentIntentId')).toBe('pi_e2e_1');
  expect(mock.statuses.at(-1)?.get('clientPaymentId')).toBe(clientPaymentId);
  await expect(page.getByTestId(`tender-leg-${clientPaymentId}-restart-recheck`)).toHaveCount(0);
  await expect(page.getByTestId('paid-receipt')).toBeVisible();
  expect(commands).toHaveLength(1);
  expect(commands[0].payload.payments).toEqual([
    expect.objectContaining({ method: 'external', amountMinor: 200, clientPaymentId, reference: 'pi_e2e_1' }),
    expect.objectContaining({ method: 'cash', amountMinor: 300 }),
  ]);
  expect(commands[0].payload.totalMinor).toBe(500);
  expect(mock.collects).toHaveLength(1);
});

test('after a reload an unanswered card payment needs confirmation to release before paying in cash', async ({ page }) => {
  const mock = await storeTerminal(page);
  await page.route(url => url.pathname.endsWith('/tally/v1/terminal/collect'), () => {}, { times: 1 });
  const commands = captureCommands<Sale>(page);
  await signIn(page);
  await addE2E1(page);
  await addE2E1(page);
  await sendCard(page);
  await waitForLiveCardDraft(page, 'pending');
  await page.reload();

  await expect(page.getByTestId('cart-restored')).toBeVisible();
  await expect(page.getByTestId(/^cart-restart-unknown-/)).toHaveCount(1);
  await page.getByTestId('cart-checkout').click();
  const release = page.getByTestId(/-restart-release$/);
  const complete = page.getByTestId('tender-complete');
  await expect(release).toHaveCount(1);
  await expect(complete).toBeDisabled();
  await release.click();
  const confirm = page.getByTestId('restart-release-dialog-confirm');
  await expect(confirm).toBeDisabled();
  await page.getByTestId('restart-release-dialog-tick').click();
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(page.getByTestId('restart-release-dialog')).toHaveCount(0);
  await expect(release).toHaveCount(0);
  expect(mock.cancels).toEqual([]);
  expect(mock.collects).toEqual([]);
  expect(mock.statuses).toEqual([]);

  await page.getByTestId('tender-method-cash').click();
  const applied = appliedResponse(page);
  await tenderCash(page, 'exact');
  await completeSale(page);
  await applied;
  expect(commands).toHaveLength(1);
  const { payments, totalMinor } = commands[0].payload;
  expect(payments.filter(leg => leg.method === 'external')).toEqual([]);
  expect(payments).toEqual([expect.objectContaining({ method: 'cash' })]);
  expect(totalMinor).toBe(500);
  await mock.undo();
});

test('after a reload a captured card payment the store reports declined is voided and the sale is paid in cash', async ({ page }) => {
  const mock = await storeTerminal(page);
  const commands = captureCommands<Sale>(page);
  await signIn(page);
  await addE2E1(page);
  await addE2E1(page);
  // (b) Keep €3.00 due so the captured card can be declined on recheck.
  await sendCard(page, true);
  await expect.poll(() => mock.statuses.length).toBeGreaterThan(0);
  await expect(page.getByTestId('tender-entry-amount')).toHaveText('€3.00');
  await waitForLiveCardDraft(page, 'captured');
  await page.reload();

  await expect(page.getByTestId('cart-restored')).toBeVisible();
  await page.route(url => url.pathname.endsWith('/tally/v1/terminal/status'), route =>
    route.fulfill({ json: { ok: true, paymentIntentId: 'pi_e2e_1', state: 'declined' } }));
  await page.getByTestId('cart-checkout').click();
  const { clientPaymentId } = mock.collects[0];
  const check = page.getByTestId(`tender-leg-${clientPaymentId}-restart-check`);
  await check.click();
  await expect(check).toHaveCount(0);
  await expect(page.getByTestId(`tender-leg-${clientPaymentId}-status`)).toHaveText('Cancelled');
  await expect(page.getByTestId('tender-headline')).toHaveText(/^to pay/i);
  expect(mock.cancels).toEqual([]);

  await page.getByTestId('tender-method-cash').click();
  const applied = appliedResponse(page);
  await tenderCash(page, 'exact');
  await completeSale(page);
  await applied;
  expect(commands).toHaveLength(1);
  const { payments, totalMinor } = commands[0].payload;
  expect(payments.filter(leg => leg.method === 'external')).toEqual([]);
  expect(payments).toEqual([expect.objectContaining({ method: 'cash' })]);
  expect(totalMinor).toBe(500);
});
