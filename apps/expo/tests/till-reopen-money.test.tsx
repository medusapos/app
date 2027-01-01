// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { IdReconcileResult } from '@tallyui/database';
import { PortalHost } from '@tallyui/primitives';
import { buildClosureDocument, createOrderBuilder, DISCARD_PAY_BACK_FAILED, finalizeOrder, markAttentionHandled, REOPEN_LAST_LINE, REOPEN_LINE_STILL_SOLD, REOPEN_LINE_UNAVAILABLE,
  REOPEN_LINE_UNAVAILABLE_DISCARD, replacedOrderIds, terminalRefundOwedMinor, toOrderCreateEnvelope, useStoreSettings, type PosOrder } from '@tallyui/pos';
import ProductsScreen from '../components/sale-screen';
import OrdersScreen from '../components/orders-screen';
import { closureContext } from '../components/register-close';
import { draftsCollection, openOrderStore, registerCollections } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { RegisterProvider } from '../lib/register-context';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { fetchStoreSettings, saveCachedSettings, type StoreSettings } from '../lib/store-settings';
import { requestTillReopen } from '../lib/till-reopen';
import { useReplicatedProducts, type SyncState } from '../lib/use-replicated-products';
import { capabilities } from './pos-connector-mock';
import { openTestRegister } from './register-fixture';
import { pickMethod, take, takeLeg } from './tender-pane';
import { setWindowWidth } from './window-width';

vi.mock('../lib/pos-connector', async (original) => (await import('./pos-connector-mock')).mockPosConnector(original));
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, router: { dismissTo: vi.fn(), push: vi.fn(), replace: vi.fn(), setParams: vi.fn() },
  useLocalSearchParams: () => ({}),
  Stack: { Screen: ({ options }: { options: { headerRight?: () => ReactNode } }) => options.headerRight?.() } }));
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(), useOutboxOrders: vi.fn(() => null) }));
vi.mock('@tallyui/pos', async (original) => ({ ...await original<typeof import('@tallyui/pos')>(), useStoreSettings: vi.fn() }));
vi.mock('../lib/store-settings', async (original) => ({ ...await original<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn() }));

type Method = 'cash' | 'external';
type Leg = [Method, number];
type ResultLeg = [Method, number, number?];
const decimal = (minor: number) => (minor / 100).toFixed(2);
const euro = (minor: number) => `€${decimal(minor)}`;
const product = (title: string, minor: number) => ({ id: title, title, status: 'published',
  variants: [{ id: `variant_${title}`, title: 'Default', prices: [{ amount: minor / 100, currency_code: 'eur' }] }] });
const settings: StoreSettings = { currency: 'EUR', storeName: 'Test shop', location: { id: 'loc', name: 'Main', countryCode: 'dk' },
  regions: [{ id: 'reg_eu', name: 'Europe', cashRoundingIncrement: '0.05' }] };
let baseUrl: string, sessionId: string, store: Awaited<ReturnType<typeof openOrderStore>>, view: ReturnType<typeof render>;
let catalogue: ReturnType<typeof product>[], showOrders: boolean;
const reconcileIds = vi.fn<() => Promise<IdReconcileResult> | undefined>();
const stored = async () => (await store.orders.find().exec()).map((row) => row.toMutableJSON());
const tree = () => <SessionProvider><RegisterProvider orders={store.orders} deviceId="test-device">
  <ProductsScreen />{showOrders && <OrdersScreen />}</RegisterProvider><PortalHost /></SessionProvider>;
const refresh = async (orders = showOrders) => {
  showOrders = orders;
  vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent: await stored() });
  await act(async () => { view.rerender(tree()); });
};
beforeEach(async () => {
  reconcileIds.mockReset();
  setWindowWidth(1280);
  showOrders = false;
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } });
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Offline'); }));
  baseUrl = `https://reopen-${crypto.randomUUID()}.test`;
  store = await openOrderStore(baseUrl);
  sessionId = (await openTestRegister(store.orders, baseUrl)).id;
  saveCachedSettings(localStorage, baseUrl, settings);
  vi.mocked(fetchStoreSettings).mockResolvedValue(settings);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, state: { pending: 0, sending: false }, recent: [], savesInFlight: 0,
    stuckCommandIds: [], record: vi.fn(async (order) => { await store.orders.insert(order); }), flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(),
    markAttentionHandled: vi.fn(), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn(async () => true) });
});
afterEach(async () => { cleanup(); await store.close(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

async function mount({ first = 1000, second = 1500, rate = 0, inclusive = false, rounded = false } = {}) {
  const caps = { orderCreate: 6, cashRounding: rounded, taxRounding: { granularity: 'per_order' as const, mode: 'half_away_from_zero' as const } };
  saveSession(localStorage, { baseUrl, email: 'admin@store.test', capabilities: caps,
    token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature` });
  capabilities.mockResolvedValue(caps);
  vi.mocked(useStoreSettings).mockReturnValue({ state: 'ready', settings: { currency: 'EUR', pricesIncludeTax: inclusive,
    taxRatesPpm: { default: rate }, pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_test' } }, refresh: () => {} });
  catalogue = [product('A', first), product('B', second), product('Other', 500)];
  setCatalogue(catalogue, 'synced');
  await act(async () => { view = render(tree()); });
}
function setCatalogue(products: typeof catalogue, state: SyncState) {
  vi.mocked(useReplicatedProducts).mockReturnValue({ products, state, error: null, lastSyncedAt: null,
    reconcileIds,
    stockOverlay: undefined, lastStockCheckAt: null, reconcileStock: vi.fn(), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
}
const click = async (id: string) => { await act(async () => { fireEvent.click(await screen.findByTestId(id)); }); };
const text = (id: string) => screen.getByTestId(id).textContent;
const button = (name: string) => screen.getByRole('button', { name });
const escape = async () => { await act(async () => { fireEvent.keyDown(document.body, { key: 'Escape' }); }); };
async function remove(name: string) {
  fireEvent.click(button(`Edit quantity of ${name}`));
  await click('quantity-popover-remove');
}
async function addCustom() {
  await click('cart-add-menu');
  fireEvent.click(screen.getByRole('menuitem', { name: 'Add Miscellaneous Product' }));
  const form = within(screen.getByTestId('charge-form'));
  fireEvent.change(form.getByLabelText('Name'), { target: { value: 'Custom' } });
  fireEvent.change(form.getByLabelText('Price'), { target: { value: '5.00' } });
  fireEvent.click(button('Add to Cart'));
}
async function sell(legs: Leg[], names = ['A', 'B'], rounded = false) {
  for (const name of names) { if (name === 'Custom') await addCustom(); else await click(`product-tile-${name}`); }
  await click('cart-checkout');
  for (const [method, minor] of legs) {
    if (rounded) { pickMethod('cash'); await click('tender-quick-exact'); take(); }
    else takeLeg(method, decimal(minor));
    await act(async () => {});
  }
  await screen.findByTestId('paid-summary');
  const [order] = await stored();
  expect(order.payments.map((leg) => [leg.method, leg.amountMinor])).toEqual(legs);
  expect(order.sessionId).toBe(sessionId);
  await act(async () => { fireEvent.click(button('New sale')); });
  return order;
}
async function refuse(order: PosOrder, gone = ['A'], state: SyncState = 'synced', code = 'unknown_variant', removed = gone, payments?: PosOrder['payments']) {
  const doc = await store.orders.findOne(order.id).exec(true);
  const rejected = await doc.incrementalPatch({ syncStatus: 'rejected', ...(payments && { payments }), error: { code,
    message: code === 'unknown_variant' ? `Unknown variants: ${gone.map((name) => `variant_${name}`).join(', ')}` : 'Invalid coupon' } });
  setCatalogue(catalogue.filter(({ title }) => !removed.includes(title)), state);
  await refresh();
  return rejected.toMutableJSON();
}
async function reopen(order: PosOrder) { await act(async () => { await requestTillReopen(order); }); }
async function openPanel() {
  fireEvent.click(button('Open register panel'));
  await click('cashier-sheet-drawer');
  return within(await screen.findByTestId('register-panel'));
}
async function expectedCash(minor: number) {
  const panel = await openPanel();
  await waitFor(() => expect(panel.getByTestId('register-panel-expected').textContent!.replace(/^Expected in the drawer(Cash)?/, '')).toBe(euro(minor)));
  await click('register-panel-dismiss');
}
async function closeCounting(minor: number, owed = 0, check?: (closure: ReturnType<typeof buildClosureDocument>['closure']) => void) {
  await openPanel(); await click('register-panel-close');
  fireEvent.change(await screen.findByTestId('count-amount'), { target: { value: decimal(minor) } });
  await click('count-close');
  await screen.findByTestId('closure-sheet');
  const [frozen] = await registerCollections(store.orders).closures.find().exec();
  const { closure } = buildClosureDocument(frozen.toMutableJSON(), closureContext('EUR', { name: 'Test shop' }));
  expect(closure.tenders).toContainEqual(expect.objectContaining({ name: 'cash', expected: decimal(minor) }));
  if (owed) {
    expect(closure).toMatchObject({ has_terminal_refunds_owed: true, terminal_refunds_owed: { count: 1, amount: decimal(owed) } });
    expect(text('closure-terminal-refunds-owed')).toBe(`Refunds owed · 1${euro(owed)}`);
  } else expect(closure.has_terminal_refunds_owed).toBeUndefined();
  check?.(closure);
  await click('closure-done');
}

async function finish(original: PosOrder, legs: ResultLeg[], total: number, after: number, extraCash = 0) {
  await click('cart-checkout');
  const cuts = legs.filter(([, , cut]) => cut);
  expect(screen.queryAllByTestId(/^tender-pay-back-\d+$/)).toHaveLength(cuts.length);
  cuts.forEach(([method, , amount], index) => expect(text(`tender-pay-back-${index}`)).toBe(method === 'cash'
    ? `Return ${euro(amount!)} in cash` : `Refund ${euro(amount!)} to Card terminal`));
  expect(screen.queryAllByTestId(/^tender-ledger-pay-back-\d+$/)).toHaveLength(cuts.length);
  cuts.forEach(([method, , amount], index) => {
    const row = text(`tender-ledger-pay-back-${index}`);
    expect(row).toContain(euro(amount!));
    if (method === 'external') expect(row).toContain('Card terminal');
  });
  if (extraCash) takeLeg('cash', decimal(extraCash));
  else await click('tender-complete');
  await screen.findByTestId('paid-summary');
  expect(screen.queryByTestId('paid-back-toast')).toBeNull();
  expect(screen.queryAllByTestId(/^paid-pay-back-\d+$/)).toHaveLength(cuts.length);
  cuts.forEach(([method, , amount], index) => expect(text(`paid-pay-back-${index}`)).toBe(method === 'cash'
    ? `Cash returned ${euro(amount!)}` : `Refund owed to Card terminal ${euro(amount!)}`));
  const orders = await stored();
  expect(orders).toHaveLength(2);
  expect(replacedOrderIds(orders).has(original.id)).toBe(true);
  const successor = orders.find((order) => order.saleId === original.id)!;
  expect(successor.totalMinor).toBe(total);
  expect(successor.syncStatus).toBe('pending');
  expect(successor.payments.map(({ method, amountMinor, paidBackMinor, paidBackKind }) => [method, amountMinor, paidBackMinor, paidBackKind]))
    .toEqual(legs.map(([method, amount, cut]) => [method, amount, cut, cut ? method === 'cash' ? 'cash_returned' : 'terminal_refund_owed' : undefined]));
  const wire = toOrderCreateEnvelope(successor, 'test-device').payload;
  expect(wire.totalMinor).toBe(total);
  expect(wire.payments.map(({ method, amountMinor }) => [method, amountMinor])).toEqual(legs.filter(([, amount]) => amount > 0).map(([method, amount]) => [method, amount]));
  expect(terminalRefundOwedMinor(successor)).toBe(legs.reduce((sum, [method, , cut]) => sum + (method === 'external' ? cut ?? 0 : 0), 0));
  await act(async () => { fireEvent.click(button('New sale')); });
  await expectedCash(after);
  return successor;
}

async function cashOnly(state: SyncState = 'synced') {
  await mount();
  const order = await refuse(await sell([['cash', 2500]]), ['A'], state);
  await reopen(order);
  await expectedCash(12500);
  const marked = screen.getByTestId(/^cart-line-.*-unavailable$/);
  expect(marked.textContent).toBe("No longer sold. Remove this item to finish the sale. If it can't be removed, ask a manager.");
  expect(within(marked.parentElement!).getByRole('button', { name: 'Edit quantity of A' })).toBeTruthy();
  expect(screen.queryByTestId('cart-discard-pay-back')).toBeNull();
  await click('cart-checkout');
  expect(text('tender-line-unavailable')).toBe(REOPEN_LINE_UNAVAILABLE);
  expect(screen.getByTestId('tender-complete').getAttribute('aria-disabled')).toBe('true');
  await click('tender-complete');
  expect(await stored()).toHaveLength(1);
  await escape();
  await remove('B'); expect(screen.getByText(REOPEN_LINE_STILL_SOLD)).toBeTruthy();
  await remove('A');
  return finish(order, [['cash', 1500, 1000]], 1500, 11500);
}
it('cash only', async () => { await cashOnly(); await closeCounting(11500); });
it('offline reopen', async () => { await cashOnly('offline'); });

// TU#1899 (ae4): useSale's variantGone lifts the mark once the loaded catalogue sells the variant again.
const marked = () => screen.queryAllByTestId(/^cart-line-.*-unavailable$/);
async function reopenedGone() {
  await mount();
  await reopen(await refuse(await sell([['cash', 2500]]), ['A'], 'synced'));
  expect(marked()).toHaveLength(1);
  expect(within(marked()[0].parentElement!).getByRole('button', { name: 'Edit quantity of A' })).toBeTruthy();
}
async function expectCleared() {
  expect(marked()).toHaveLength(0);
  await click('cart-checkout');
  expect(screen.queryByTestId('tender-line-unavailable')).toBeNull();
}
it('gone mark clears when the loaded catalogue sells the variant again', async () => {
  await reopenedGone();
  setCatalogue(catalogue, 'synced'); await refresh();
  await expectCleared();
});
it('gone mark stays while the catalogue is loading', async () => {
  await reopenedGone();
  setCatalogue(catalogue, 'syncing'); await refresh();
  expect(marked()).toHaveLength(1);
  setCatalogue(catalogue, 'synced'); await refresh();
  await expectCleared();
});
it('gone mark stays for a variant the loaded catalogue does not sell, and a catalogue change re-checks', async () => {
  await reopenedGone();
  setCatalogue(catalogue.filter(({ title }) => title === 'B'), 'synced'); await refresh();
  expect(marked()).toHaveLength(1);
  setCatalogue(catalogue, 'synced'); await refresh();
  await expectCleared();
});

for (const { name, initial, final, parked, after, owed } of [
  { name: 'card only', initial: [['external', 2500]], final: [['external', 1500, 1000]], parked: 10000, after: 10000, owed: 1000 },
  { name: 'split cash first', initial: [['cash', 1200], ['external', 1300]], final: [['cash', 200, 1000], ['external', 1300]], parked: 11200, after: 10200, owed: 0 },
  { name: 'split card first', initial: [['external', 1300], ['cash', 1200]], final: [['external', 1300], ['cash', 200, 1000]], parked: 11200, after: 10200, owed: 0 },
  { name: 'split cash cut to zero', initial: [['cash', 400], ['external', 2100]], final: [['cash', 0, 400], ['external', 1500, 600]], parked: 10400, after: 10000, owed: 600 },
  { name: 'two card legs', initial: [['external', 1000], ['external', 1500]], final: [['external', 1000], ['external', 500, 1000]], parked: 10000, after: 10000, owed: 1000 },
] satisfies { name: string; initial: Leg[]; final: ResultLeg[]; parked: number; after: number; owed: number }[]) it(name, async () => {
  await mount(); const order = await refuse(await sell(initial));
  await reopen(order); await expectedCash(parked);
  expect(screen.queryByTestId('cart-discard-pay-back')).toBeNull();
  await remove('A');
  await finish(order, final, 1500, after);
  if (owed) await closeCounting(after, owed);
});

for (const two of [false, true]) it(two ? 'all lines gone second case' : 'all lines gone', async () => {
  await mount({ second: 500 });
  const names = two ? ['A', 'B'] : ['A'];
  const order = await refuse(await sell([['cash', two ? 1500 : 1000]], names), names);
  await reopen(order); await expectedCash(10000 + order.totalMinor);
  if (two) { await remove('A'); expect(text('cart-checkout')).toBe('Checkout €5.00'); }
  await remove(two ? 'B' : 'A');
  expect(screen.getByText(REOPEN_LAST_LINE)).toBeTruthy();
  expect(screen.getByTestId(/^cart-line-.*-unavailable$/)).toBeTruthy();
  await click('cart-checkout');
  expect(text('tender-line-unavailable')).toBe(REOPEN_LINE_UNAVAILABLE_DISCARD);
  expect(screen.getByTestId('tender-complete').getAttribute('aria-disabled')).toBe('true');
  if (two) {
    expect(text('tender-pay-back-0')).toBe('Return €10.00 in cash');
    expect(text('tender-ledger-pay-back-0')).toBe('Return €10.00 in cash');
    expect(screen.queryByTestId('tender-summary-pay-back-0')).toBeNull();
    expect(screen.getAllByTestId(/^tender-ledger-pay-back-/)).toHaveLength(1);
  }
  // TU#1895: the paid all-gone draft now has a way out besides parking.
  expect(text('tender-discard-pay-back')).toBe(`Discard and pay back ${two ? '€15.00' : '€10.00'}`);
  await escape(); await click('new-sale-tab');
  expect(await draftsCollection(store.orders)!.findOne(order.id).exec()).toBeTruthy();
  expect(screen.queryByTestId('cart-checkout')).toBeNull();
  await expectedCash(10000 + order.totalMinor);
  expect(replacedOrderIds(await stored()).has(order.id)).toBe(false);
});

// TU#1895 (ae3): a paid draft whose every line is gone is discarded and its payment paid back on the refused original.
const legsOf = (order: PosOrder) => order.payments.map(({ method, amountMinor, paidBackMinor, paidBackKind }) => [method, amountMinor, paidBackMinor, paidBackKind]);
const cutLine = ([method, minor]: Leg) => method === 'cash' ? `Cash from the drawer: ${euro(minor)}` : `Refund on Card terminal: ${euro(minor)}. Do this on the terminal.`;
async function allGone(legs: Leg[], state: SyncState = 'synced', payments?: PosOrder['payments']) {
  await mount();
  const order = await refuse(await sell(legs, ['A']), ['A'], state, 'unknown_variant', ['A'], payments);
  await reopen(order);
  return order;
}
async function payBack(order: PosOrder, legs: Leg[], from: 'cart' | 'tender' = 'cart') {
  const id = `${from}-discard-pay-back`;
  expect(text(id)).toBe('Discard and pay back €10.00');
  await click(id);
  expect(text(`${id}-dialog`)).toBe(`Discard this sale and pay the customer back?${legs.map(cutLine).join('\n')}CancelPay back €10.00 and discard`);
  const { record, requeue } = useOutboxContext(), recorded = vi.mocked(record).mock.calls.length, fetched = vi.mocked(fetch).mock.calls.length;
  await click(`${id}-dialog-confirm`);
  await screen.findByTestId('paid-back-toast');
  expect(vi.mocked(fetch).mock.calls.length).toBe(fetched);
  expect(vi.mocked(record).mock.calls.length).toBe(recorded);
  expect(requeue).not.toHaveBeenCalled();
  const [original, ...others] = await stored();
  expect(others).toHaveLength(0);
  expect(original).toMatchObject({ id: order.id, syncStatus: 'rejected' });
  expect(legsOf(original)).toEqual(legs.map(([method, minor]) => [method, 0, minor, method === 'cash' ? 'cash_returned' : 'terminal_refund_owed']));
  expect(screen.queryAllByTestId(/^cart-line-/)).toHaveLength(0);
  expect(screen.queryByTestId('cart-discard-pay-back')).toBeNull();
  expect(await draftsCollection(store.orders)!.findOne(order.id).exec()).toBeNull();
  const refunds = legs.filter(([method]) => method === 'external').map(([, minor]) => `Refund ${euro(minor)} on the Card terminal terminal now.`);
  const toast = screen.getByTestId('paid-back-toast'), close = within(toast).getByLabelText('Close').textContent!;
  expect(toast.textContent!.replace(close, '')).toBe(['Paid back €10.00.', ...refunds].join(''));
}
const discardRows: [string, Leg[], number][] = [['cash', [['cash', 1000]], 0], ['card', [['external', 1000]], 1000], ['split', [['cash', 400], ['external', 600]], 600]];
for (const state of ['synced', 'offline'] as const) for (const [name, legs, owed] of discardRows) it(`discard and pay back: ${name}, ${state}`, async () => {
  const order = await allGone(legs, state);
  await payBack(order, legs);
  await expectedCash(10000);
  await closeCounting(10000, owed, (closure) => {
    expect(closure.breakdowns).toMatchObject({ transaction_count: 0 });
    expect(closure.breakdowns.tax_rates).toEqual([]);
  });
});
it('discard and pay back: phone', async () => {
  const order = await allGone([['cash', 1000]]);
  setWindowWidth(390); await act(async () => {});
  if (!screen.queryByTestId('cart-discard-pay-back')) await click('phone-tab-cart');
  await payBack(order, [['cash', 1000]]);
});
it('discard and pay back: from the tender', async () => {
  const order = await allGone([['cash', 1000]]);
  await click('cart-checkout');
  await payBack(order, [['cash', 1000]], 'tender');
  await expectedCash(10000);
  await closeCounting(10000);
});
it('unpaid, every line gone: Void as before, nothing paid back', async () => {
  await allGone([['cash', 1000]], 'synced', []);
  expect(screen.getByTestId(/^cart-line-.*-unavailable$/)).toBeTruthy();
  expect(screen.queryByTestId('cart-discard-pay-back')).toBeNull();
  const footer = within(screen.getByTestId('cart-footer'));
  fireEvent.click(footer.getByRole('button', { name: 'More actions' }));
  fireEvent.click(within(footer.getByTestId('cart-foot-menu')).getByRole('menuitem', { name: 'Void' }));
  await click('cart-void-confirm');
  await waitFor(() => expect(screen.queryAllByTestId(/^cart-line-/)).toHaveLength(0));
  const [original, ...others] = await stored();
  expect(others).toHaveLength(0);
  expect(original.payments).toEqual([]);
  expect(screen.queryByTestId('paid-back-toast')).toBeNull();
});
it('orders omitted: refused, nothing written', async () => {
  await allGone([['cash', 1000]]);
  vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), orders: null });
  await act(async () => { view.rerender(tree()); });
  await click('cart-discard-pay-back');
  await click('cart-discard-pay-back-dialog-confirm');
  await waitFor(() => expect(screen.getByText(DISCARD_PAY_BACK_FAILED)).toBeTruthy());
  const [original, ...others] = await stored();
  expect(others).toHaveLength(0);
  expect(legsOf(original)).toEqual([['cash', 1000, undefined, undefined]]);
  expect(screen.getByTestId(/^cart-line-.*-unavailable$/)).toBeTruthy();
  expect(screen.getByTestId('cart-discard-pay-back')).toBeTruthy();
  expect(screen.queryByTestId('paid-back-toast')).toBeNull();
});
it('custom line stays', async () => {
  await mount(); const order = await refuse(await sell([['cash', 1500]], ['Custom', 'A']));
  await reopen(order); await expectedCash(11500);
  await remove('Custom'); expect(screen.getByText(REOPEN_LINE_STILL_SOLD)).toBeTruthy();
  await remove('A'); const successor = await finish(order, [['cash', 500, 1000]], 500, 10500);
  expect(successor.lines).toMatchObject([{ custom: { name: 'Custom', taxStatus: 'taxable' }, name: 'Custom' }]);
});
it.each([['tax exclusive', false], ['tax inclusive', true]] as const)('%s', async (_name, inclusive) => {
  await mount({ rate: 250000, inclusive, first: inclusive ? 1250 : 1000, second: inclusive ? 1875 : 1500 });
  const order = await refuse(await sell([['cash', 3125]]));
  expect(order.totalMinor).toBe(3125);
  await reopen(order); await expectedCash(13125); await remove('A');
  const successor = await finish(order, [['cash', 1875, 1250]], 1875, 11875);
  expect(successor.taxMinor).toBe(375); expect(successor.pricesIncludeTax).toBe(inclusive);
  await closeCounting(11875, 0, (closure) => {
    expect(closure.breakdowns.tax_rates).toMatchObject([{ rate_ppm: 250000, net: decimal(1500), tax: decimal(375), gross: decimal(1875) }]);
  });
});

async function couponSale(code: string) {
  await mount();
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0, getTaxRates: () => [],
    rounding: { granularity: 'woocommerce', roundAtSubtotal: false } } });
  for (const [name, amount] of [['A', 1000], ['B', 1500]] as const) builder.addLine({ productId: name, variantId: `variant_${name}`, name,
    unitPrice: { amount, currency: 'EUR' } });
  builder.setCoupons(['ten'], { configs: new Map([['ten', { discount_type: 'percent', amount: '10', limit_usage_to_x_items: null,
    product_ids: [], excluded_product_ids: [], product_categories: [], excluded_product_categories: [], exclude_sale_items: false }]]),
    couponIds: new Map([['ten', '1']]), productCategories: new Map(), calcDiscountsSequentially: false });
  const discounted = builder.getSnapshot();
  expect(discounted.totalMinor).toBe(2250);
  builder.addPayment({ method: 'cash', amountMinor: discounted.totalMinor, sessionId, status: 'captured', takenAt: new Date().toISOString() });
  const order = { ...finalizeOrder(builder.getSnapshot(), { capabilities: { orderCreate: 6 } }), sessionId };
  await store.orders.insert(order);
  const rejected = await refuse(order, code === 'unknown_variant' ? ['A'] : [], 'synced', code);
  await refresh(true);
  const row = `orders-attention-row-${order.id}`;
  expect(screen.queryByTestId(`${row}-reopen`)).toBeNull();
  expect(text(`${row}-reopen-without-coupon`)).toBe('Reopen without the coupon');
  await click(`${row}-reopen-without-coupon`); await refresh(false);
  expect(text('cart-checkout')).toBe('Checkout €25.00');
  expect(text(`open-sale-status-${order.id}`)).toBe('Partly paid · €2.50 due');
  expect(screen.queryByTestId('tender-pane')).toBeNull();
  await expectedCash(12250);
  return rejected;
}
it('coupon dropped', async () => {
  const order = await couponSale('unknown_variant'); await remove('A');
  await finish(order, [['cash', 1500, 750]], 1500, 11500);
});
it('coupon_invalid dropped', async () => {
  const order = await couponSale('coupon_invalid');
  expect(screen.queryByTestId(/^cart-line-.*-unavailable$/)).toBeNull();
  await finish(order, [['cash', 2250], ['cash', 250]], 2500, 12500, 250);
});
it.each([['cash rounding', true], ['cash rounding off', false]] as const)('%s', async (_name, rounded) => {
  await mount({ first: 1002, second: 1501, rounded });
  const order = await refuse(await sell([['cash', rounded ? 2505 : 2503]], ['A', 'B'], rounded));
  expect(order.cashRoundings?.map(({ minor }) => minor) ?? []).toEqual(rounded ? [2] : []);
  await reopen(order); await expectedCash(rounded ? 12505 : 12503); await remove('A');
  const successor = rounded ? await finish(order, [['cash', 1500, 1005]], 1500, 11500) : await finish(order, [['cash', 1501, 1002]], 1501, 11501);
  expect(successor.cashRoundings ?? []).toEqual(rounded ? [{ paymentId: successor.payments[0].id, minor: -1 }] : []);
  await closeCounting(rounded ? 11500 : 11501, 0, (closure) => {
    if (rounded) expect(closure).toMatchObject({ has_cash_rounding: true, cash_rounding: { amount: decimal(-1) } });
    else expect([false, undefined]).toContain(closure.has_cash_rounding);
  });
});
it('cash rounding is worked out again when the sale comes back cheaper than the cash taken', async () => {
  await mount({ first: 1002, second: 1501, rounded: true });
  const sold = await sell([['cash', 2505]], ['A', 'B'], true);
  const [line, ...rest] = sold.lines;
  await (await store.orders.findOne(sold.id).exec(true)).incrementalPatch({ lines: [{ ...line, unitPriceMinor: 900 }, ...rest] });
  const order = await refuse(sold, [], 'synced', 'total_mismatch');
  await reopen(order); await expectedCash(12505);
  const successor = await finish(order, [['cash', 2400, 105]], 2400, 12400);
  expect(successor.cashRoundings).toEqual([{ paymentId: successor.payments[0].id, minor: -1 }]);
});
it('a sale that would come back cheaper without its coupon says what to give back', async () => {
  await mount();
  const sold = await sell([['cash', 2500]]);
  const [line, ...rest] = sold.lines;
  // A coupon stored without its line shares cannot be carried exactly.
  await (await store.orders.findOne(sold.id).exec(true)).incrementalPatch({ lines: [{ ...line, unitPriceMinor: 900 }, ...rest],
    coupons: [{ code: 'ten', couponId: '1', discountMinor: 0, discountTaxMinor: 0 }] });
  const order = await refuse(sold, [], 'synced', 'total_mismatch');
  await expect(requestTillReopen(order)).rejects.toMatchObject({ reason: 'coupon_carry_inexact', toCollectMinor: 0, toGiveBackMinor: 100 });
});

async function pressReopen(order: PosOrder) {
  await refresh(true);
  const row = `orders-attention-row-${order.id}`;
  await click(`${row}-reopen`); await refresh();
  return row;
}
const checking = "The till is checking the store's catalogue for the item it refused. Try again in a moment.";
const unchecked = "The till still sells an item the store refused. Reconnect so the till can check the store's catalogue, then try again.";
const completeCheck = { complete: true, queued: 0, pages: 1, truncated: false, braked: false };
async function stillSold(state: SyncState = 'synced') {
  await mount();
  const order = await refuse(await sell([['cash', 2500]]), ['A'], state, 'unknown_variant', []);
  const { promise, resolve } = Promise.withResolvers<IdReconcileResult>();
  reconcileIds.mockReturnValue(promise);
  return { order, resolve };
}
it('still sold: checks the catalogue first', async () => {
  const { order, resolve } = await stillSold();
  const row = await pressReopen(order);
  expect(text(`${row}-reopen-error`)).toBe(checking);
  expect(screen.getByTestId(`${row}-reopen-error`).getAttribute('role')).toBe('alert');
  expect(reconcileIds).toHaveBeenCalledTimes(1);
  expect(await draftsCollection(store.orders)!.find().exec()).toHaveLength(0);
  expect((await store.orders.findOne(order.id).exec(true)).reopenedAt).toBeUndefined();
  expect(screen.getByTestId(`${row}-reopen`)).toBeTruthy();
  resolve({ ...completeCheck, queued: 1 });
  setCatalogue(catalogue.filter(({ title }) => title !== 'A'), 'synced');
  await refresh(); await click(`${row}-reopen`);
  expect(screen.queryByTestId(`${row}-reopen-error`)).toBeNull();
  expect((await store.orders.findOne(order.id).exec(true)).reopenedAt).toBeDefined();
  await refresh(false);
  const marked = screen.getByTestId(/^cart-line-.*-unavailable$/);
  expect(within(marked.parentElement!).getByRole('button', { name: 'Edit quantity of A' })).toBeTruthy();
});
it('still sold offline', async () => {
  const { order } = await stillSold('offline');
  const row = await pressReopen(order);
  expect(text(`${row}-reopen-error`)).toBe(unchecked);
  expect(reconcileIds).not.toHaveBeenCalled();
  expect(screen.getByTestId(`${row}-reopen`)).toBeTruthy();
});
it('still sold, no id runner', async () => {
  const { order } = await stillSold();
  reconcileIds.mockReturnValue(undefined);
  const row = await pressReopen(order);
  expect(text(`${row}-reopen-error`)).toBe(unchecked);
  expect(reconcileIds).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId(`${row}-reopen`)).toBeTruthy();
});
it('still sold after a complete check', async () => {
  const { order, resolve } = await stillSold();
  const row = await pressReopen(order);
  expect(text(`${row}-reopen-error`)).toBe(checking);
  resolve(completeCheck);
  await pressReopen(order);
  expect(reconcileIds).toHaveBeenCalledTimes(1);
  expect((await store.orders.findOne(order.id).exec(true)).reopenedAt).toBeDefined();
  await refresh(false);
  expect(button('Edit quantity of A')).toBeTruthy();
  expect(screen.queryByTestId(/^cart-line-.*-unavailable$/)).toBeNull();
});
it('refused again after a complete check', async () => {
  const { order, resolve } = await stillSold();
  vi.mocked(useOutboxContext().markAttentionHandled).mockImplementation((id) => markAttentionHandled(store.orders, id));
  const originalRow = await pressReopen(order);
  expect(text(`${originalRow}-reopen-error`)).toBe(checking);
  resolve(completeCheck);
  await pressReopen(order);
  await refresh(false);
  expect(button('Edit quantity of A')).toBeTruthy();
  expect(screen.queryByTestId(/^cart-line-.*-unavailable$/)).toBeNull();
  const drawer = 12500;
  const successor = await finish(order, [['cash', 2500]], 2500, drawer);
  await refuse(successor, ['A'], 'synced', 'unknown_variant', []);
  await expectedCash(drawer);
  await refresh(true);
  const row = `orders-attention-row-${successor.id}`;
  expect(screen.getByTestId(`${row}-handled`).parentElement).toBe(screen.getByTestId(`${row}-band`));
  expect(screen.getByTestId(`${row}-reopen`).parentElement).not.toBe(screen.getByTestId(`${row}-band`));
  await pressReopen(successor);
  expect(text(`${row}-reopen-error`)).toBe(checking);
  expect(screen.getByTestId(`${row}-reopen`)).toBeTruthy();
  expect(screen.getByTestId(`${row}-handled`)).toBeTruthy();
  expect(reconcileIds).toHaveBeenCalledTimes(2);
  await click(`${row}-handled`);
  await refresh();
  expect(screen.queryByTestId(row)).toBeNull();
  expect(screen.getByTestId(`orders-row-${successor.id}`)).toBeTruthy();
  await refresh(false);
  await expectedCash(drawer);
});
it.each([['incomplete check', false, 0, false], ['check queued a refetch', true, 1, false], ['braked check', true, 0, true]] as const)('%s', async (_name, complete, queued, braked) => {
  const { order, resolve } = await stillSold();
  const row = await pressReopen(order);
  expect(text(`${row}-reopen-error`)).toBe(checking);
  resolve({ ...completeCheck, complete, queued, braked });
  await pressReopen(order);
  expect(text(`${row}-reopen-error`)).toBe(checking);
  expect(reconcileIds).toHaveBeenCalledTimes(2);
  expect(screen.getByTestId(`${row}-handled`)).toBeTruthy();
});
it('refused again after a pay-back', async () => {
  const successor = await cashOnly();
  const row = await pressReopen(await refuse(successor, ['B']));
  expect(text(`${row}-reopen-error`)).toBe("Money was already paid back on this sale, so it can't be reopened. Ask a manager to settle it.");
  expect(screen.getByTestId(`${row}-handled`)).toBeTruthy();
  await refresh(false); await expectedCash(11500);
});
it('closed session', async () => {
  await mount(); const order = await refuse(await sell([['cash', 2500]]));
  await closeCounting(12500);
  const row = await pressReopen(order);
  expect(text(`${row}-reopen-error`)).toBe("This sale's register session is no longer open, so a manager settles it in Needs attention.");
  expect(screen.getByTestId(`${row}-handled`)).toBeTruthy();
});
it('busy cart: the part-paid sale is parked with its payment, and both sales keep their cash', async () => {
  await mount(); const order = await refuse(await sell([['cash', 2500]]));
  await click('product-tile-B'); await click('cart-checkout'); takeLeg('cash', '5.00'); await escape();
  const row = await pressReopen(order);
  expect(screen.queryByTestId(`${row}-reopen-error`)).toBeNull();
  const parked = async () => (await draftsCollection(store.orders)!.find().exec()).map((doc) => JSON.parse(doc.toJSON().data)).filter((sale) => !('live' in sale));
  const [busy, ...others] = await parked();
  expect(others).toHaveLength(0);
  expect(busy.id).not.toBe(order.id);
  expect(busy.payments).toEqual([expect.objectContaining({ method: 'cash', amountMinor: 500, sessionId })]);
  await refresh(false);
  expect(screen.getByTestId(/^cart-line-.*-unavailable$/)).toBeTruthy();
  await expectedCash(13000);
  // Back to the part-paid sale: the reopened one is parked in its turn, and only what is left is asked for.
  await click(`open-sale-tab-${busy.id}`);
  await waitFor(async () => expect((await parked()).map(({ id }) => id)).toEqual([order.id]));
  await expectedCash(13000);
  await click('cart-checkout');
  expect(text('tender-headline')).toMatch(/^Remaining/);
  expect(text('tender-entry-amount')).toBe(euro(1000));
  takeLeg('cash', '10.00');
  await screen.findByTestId('paid-summary');
  const paid = (await stored()).find(({ id }) => id !== order.id)!;
  expect(paid.totalMinor).toBe(1500);
  expect(paid.payments.map(({ method, amountMinor }) => [method, amountMinor])).toEqual([['cash', 500], ['cash', 1000]]);
  await act(async () => { fireEvent.click(button('New sale')); });
  await expectedCash(14000);
});
it('not ready', async () => {
  await mount(); const order = await refuse(await sell([['cash', 2500]]), ['A'], 'syncing');
  const row = await pressReopen(order);
  expect(text(`${row}-reopen-error`)).toBe('The till is still loading its catalogue. Try again in a moment.');
  expect(await draftsCollection(store.orders)!.find().exec()).toHaveLength(0);
  expect((await store.orders.findOne(order.id).exec(true)).reopenedAt).toBeUndefined();
  expect(screen.getByTestId(`${row}-reopen`)).toBeTruthy();
  setCatalogue(catalogue.filter(({ title }) => title !== 'A'), 'synced');
  await refresh();
  await click(`${row}-reopen`);
  await waitFor(() => expect(screen.queryByTestId(`${row}-reopen-error`)).toBeNull());
  expect((await store.orders.findOne(order.id).exec(true)).reopenedAt).toBeDefined();
  await refresh(false);
  expect(screen.getByTestId(/^cart-line-.*-unavailable$/)).toBeTruthy();
});
