import { expect, type Page, type Request } from '@playwright/test';
import { addE2E1, appliedResponse, captureCommands, openArea, signIn, startTender, tenderCash, test } from './helpers';

// ADR 0027 PR 4: on plugin contract 22 with `terminal` on /info for the till's currency, the card method collects on the
// store's Stripe reader through /tally/v1/terminal/{collect,status,cancel,readers}. The e2e dev store has no terminal
// option, so /info is the real answer with `terminal` added, and the four terminal routes are answered here. order.create
// goes to the real store, which records the leg as a plain card leg (it holds no terminal row for it).

type Leg = { method: string; amountMinor: number; clientPaymentId?: string; reference?: string };
type Sale = { clientOrderId: string; totalMinor: number; payments: Leg[] };
type Collect = { clientPaymentId: string; amountMinor: number; currency: string; readerId: string };
type Mock = { collects: Collect[]; statuses: URLSearchParams[]; cancels: { clientPaymentId: string; paymentIntentId: string }[]; requests: string[];
  undo: () => Promise<void> };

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
  const mock: Mock = { collects: [], statuses: [], cancels: [], requests: [],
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
    if (path === 'readers') return route.fulfill({ json: { ...readers, lockToDefault } });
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

async function sendCard(page: Page) {
  await page.getByTestId('cart-checkout').click();
  await page.getByTestId('tender-method-external').click();
  await expect(page.getByTestId('reader-connection-status')).toHaveText(/(?:^| · )Connected(?:$| · )/);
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
  await sendCard(page);
  await expect.poll(() => mock.statuses.length).toBeGreaterThan(0);
  const applied = appliedResponse(page);
  await page.getByTestId('tender-complete').click();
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
  await tenderCash(page, 'exact');
  const applied = appliedResponse(page);
  await page.getByTestId('tender-complete').click();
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
  // The manual card: its Terminal reference box (startTender fills it) and no reader line.
  await startTender(page, 'external', 'T-1');
  await expect(page.getByTestId('reader-connection')).toHaveCount(0);
  const applied = appliedResponse(page);
  await page.getByTestId('tender-complete').click();
  await applied;
  await expect.poll(() => commands.length).toBe(1);
  expect(commands[0].payload.payments).toEqual([expect.objectContaining({ method: 'external', reference: 'T-1' })]);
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

  await mock.undo();
  await storeTerminal(page, { lockToDefault: true });
  await page.reload();
  await cardReaders(page);
  await expect(page.getByTestId('settings-card-reader-tmr_front-state')).toHaveText('Set by the store');
  await expect(page.getByTestId('settings-card-reader-tmr_back-state')).toHaveCount(0);
  await expect(page.getByTestId(/^settings-card-reader-.*-use$/)).toHaveCount(0);
});
