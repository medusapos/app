// @vitest-environment jsdom
// TallyUI 5.0.0 S3: cash taken on a sale that is not yet an order (a leg on the live cart, or on a parked sale) is in
// its session's expected cash and Z, once. A real RegisterProvider, useRegisterSession, sale screen and order store
// (memory storage); the outbox is a stand-in whose record inserts into the store.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import type { StoreSettings as PricingSettings } from '@tallyui/core';
import { createOrderBuilder, REGISTER_CLOSING, useStoreSettings, writeOrderDraft, type Payment, type PosOrder } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
import { draftsCollection, openOrderStore, refundsCollection, registerCollections } from '../lib/order-store';
import { rememberCashierName } from '../lib/cashiers';
import { useOutboxContext } from '../lib/outbox-context';
import { capabilities } from './pos-connector-mock';
import { RegisterProvider, useRegister } from '../lib/register-context';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { fetchStoreSettings, saveCachedPricing, saveCachedSettings, type StoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { openTestRegister } from './register-fixture';
import { setWindowWidth } from './window-width';
import { keyIn, pickMethod, take } from './tender-pane';

vi.mock('../lib/pos-connector', async (importOriginal) => (await import('./pos-connector-mock')).mockPosConnector(importOriginal));
vi.mock('expo-router', () => ({
  usePathname: () => '/',
  Redirect: ({ href }: { href: string }) => <span>redirect:{href}</span>,
  router: { replace: vi.fn(), push: vi.fn() },
  Stack: { Screen: ({ options }: { options: { headerRight?: () => ReactNode } }) => options.headerRight?.() },
}));
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(), useOutboxOrders: () => null }));
vi.mock('@tallyui/pos', async (importOriginal) => ({ ...await importOriginal<typeof import('@tallyui/pos')>(), useStoreSettings: vi.fn() }));
/** Every print, run for real and recorded: "Close & print" prints after the close has written, so the print (and the
 *  count's busy flag after it) is still running when the closure sheet shows (#1092). */
const prints: Promise<unknown>[] = [];
vi.mock('../lib/closure-print', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/closure-print')>();
  return { ...actual, printHtml: (...args: Parameters<typeof actual.printHtml>) => {
    const print = actual.printHtml(...args);
    prints.push(print.catch(() => {}));
    return print;
  } };
});
vi.mock('../lib/store-settings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn(),
}));

const settings: StoreSettings = { storeName: 'Test shop', currency: 'EUR', location: { id: 'loc', name: 'Main', countryCode: 'dk' } };
// Shirt: 12.00 + 25% tax = 15.00.
const pricing: PricingSettings = { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 } };
const shirt = { id: 'shirt', title: 'Shirt', status: 'published',
  variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] };
const button = (name: string | RegExp) => screen.getByRole('button', { name });

let sequence = 0;
let baseUrl: string;
let store: Awaited<ReturnType<typeof openOrderStore>>;
let record: ReturnType<typeof vi.fn<(order: PosOrder) => Promise<void>>>;

beforeEach(async () => {
  setWindowWidth(1280, 800);
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  baseUrl = `https://live-sale-${++sequence}.test`;
  saveCachedSettings(localStorage, baseUrl, settings);
  saveSession(localStorage, { baseUrl, email: 'admin@store.test',
    token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature` });
  capabilities.mockResolvedValue(undefined);
  vi.mocked(fetchStoreSettings).mockResolvedValue(settings);
  vi.mocked(useStoreSettings).mockReturnValue({ state: 'ready', settings: pricing, refresh: () => {} });
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [shirt], state: 'synced', error: null, lastSyncedAt: null,
    stockOverlay: undefined, lastStockCheckAt: null, reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
  store = await openOrderStore(baseUrl);
  record = vi.fn(async (order: PosOrder) => { await store.orders.insert(order); });
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, state: { pending: 0, sending: false }, recent: [], savesInFlight: 0, stuckCommandIds: [],
    record, flush: vi.fn().mockResolvedValue(undefined), requeue: vi.fn().mockResolvedValue(0), discard: vi.fn(), markAttentionHandled: vi.fn().mockResolvedValue(true), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn().mockResolvedValue(false) });
});
/** Every held write's release, run before the store closes even when a test failed (a held closure write keeps
 *  TallyUI's module-level in-flight close stuck for later tests). */
const holds: (() => void)[] = [];
afterEach(async () => {
  for (const release of holds.splice(0)) release();
  await act(async () => { for (let turn = 0; turn < 2; turn++) await new Promise((resolve) => setTimeout(resolve, 0)); });
  cleanup();
  await store.close();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

/** The provider's own value, for the rows the screen cannot reach (an unmounted screen, two registrations). */
let ctx!: ReturnType<typeof useRegister>;
function Probe() { ctx = useRegister(); return null; }
let showScreen!: (shown: boolean) => void;
function Screen({ initial }: { initial: boolean }) {
  const [shown, setShown] = useState(initial);
  showScreen = setShown;
  return shown ? <ProductsScreen /> : null;
}
async function mount(withScreen = true) {
  await act(async () => {
    render(<SessionProvider><RegisterProvider orders={store.orders} deviceId="test-device"><Probe /><Screen initial={withScreen} />
    </RegisterProvider><PortalHost /></SessionProvider>);
  });
}
async function openPanel() {
  fireEvent.click(await screen.findByRole('button', { name: 'Open register panel' }));
  fireEvent.click(await screen.findByTestId('cashier-sheet-drawer'));
  return within(await screen.findByTestId('register-panel'));
}
async function confirmVoid(button: HTMLElement) {
  fireEvent.click(button);
  await act(async () => { fireEvent.click(screen.getByTestId('tender-leg-void-dialog-confirm')); });
}
/** The panel's expected cash, read with the panel open, then the panel dismissed. */
async function expectedCash(amount: string) {
  const panel = await openPanel();
  // The heading, the cash row's label (empty in this environment), then the amount.
  await waitFor(() => expect(panel.getByTestId('register-panel-expected').textContent!.replace(/^Expected in the drawer(Cash)?/, '')).toBe(amount));
  return panel;
}
const dismiss = async (panel: ReturnType<typeof within>) => {
  await act(async () => { fireEvent.click(panel.getByTestId('register-panel-dismiss')); });
  await waitFor(() => expect(screen.queryByTestId('register-panel')).toBeNull());
};
/** Close register through the panel and the count, counting `cash`; resolves to the written Z. */
async function closeCounting(cash: string) {
  const panel = await openPanel();
  await act(async () => { fireEvent.click(panel.getByTestId('register-panel-close')); });
  const count = within(await screen.findByTestId('register-count'));
  fireEvent.change(count.getByTestId('count-amount'), { target: { value: cash } });
  prints.length = 0;
  await act(async () => { fireEvent.click(count.getByTestId('count-close')); });
  await screen.findByTestId('closure-sheet');
  // The close's print settles inside the test, then the count's busy flag lands: never after the file's jsdom is gone.
  await waitFor(() => expect(prints).toHaveLength(1));
  await act(async () => { await prints[0]; await new Promise((resolve) => setTimeout(resolve, 0)); });
  return onlyClosure();
}
const closures = async () => (await registerCollections(store.orders).closures.find().exec()).map((doc) => doc.toJSON());
async function onlyClosure() {
  const all = await closures();
  expect(all).toHaveLength(1);
  return all[0];
}
const drafts = () => draftsCollection(store.orders)!;
const draftCount = async () => (await drafts().find().exec()).length;
// TallyUI 6.43.0 (U3 (b)) keeps the live sale in the same collection, stamped `live`.
const parkedCount = async () => (await drafts().find().exec()).filter((doc) => {
  const parsed = JSON.parse(doc.toJSON().data);
  return !('live' in parsed);
}).length;
const checkout = async () => { await act(async () => { fireEvent.click(await screen.findByTestId('cart-checkout')); }); };
const escape = async () => { await act(async () => { fireEvent.keyDown(document.body, { key: 'Escape' }); }); };
/** L1's state: Shirt (15.00) on the cart, 5.00 cash taken, the tender cancelled with the leg kept (index.tsx's Escape). */
async function cashLegOnCart(method: 'cash' | 'external' = 'cash') {
  fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
  await checkout();
  pickMethod(method);
  keyIn('5.00');
  take();
  await escape();
  await waitFor(() => expect(screen.queryByTestId('tender-pane')).toBeNull());
  expect(button('Edit quantity of Shirt')).toBeTruthy();
}
/** A parked sale in the app's own shape (TallyUI's writeOrderDraft over its drafts collection): Shirt, with a cash leg. */
async function parkWithLeg(sessionId: string, amountMinor: number, currency = 'EUR', parkedBy?: string) {
  const builder = createOrderBuilder({ currency, taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 250000 } });
  builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Shirt', unitPrice: { amount: 1200, currency } });
  builder.addPayment({ method: 'cash', amountMinor, status: 'captured', takenAt: new Date().toISOString(), sessionId });
  let id = '';
  await act(async () => { id = await writeOrderDraft(drafts(), builder.getSnapshot(), undefined, { parkedBy }); });
  return id;
}

describe('the live sale in the register (TallyUI 5.0.0 S3)', () => {
  it('a price typed with a cash leg kept on the cart is refused under the line', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await cashLegOnCart();
    fireEvent.click(button('Edit price of Shirt'));
    fireEvent.click(screen.getByTestId('price-popover-keypad-key-9'));
    fireEvent.click(screen.getByTestId('price-popover-overlay'));
    expect(screen.getByTestId('cart-line-price-error').textContent).toBe('A payment was taken on this sale. Cancel the payment before changing the sale.');
    expect(button('Edit price of Shirt').textContent).toBe('€12.00');
    expect(screen.getByTestId('cart-checkout').textContent).toBe('Checkout €15.00');
  });

  it('L1: a cash leg kept on the live cart after a cancelled tender is in expected cash and the Z', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await cashLegOnCart();
    await dismiss(await expectedCash('€105.00'));
    const closure = await closeCounting('105.00');
    expect(closure).toMatchObject({ expected: { cash: 10500 }, counted: { cash: 10500 }, variance: { cash: 0 } });
  });

  it('L2: that sale completed and stored counts its cash once, the stored order\'s', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await cashLegOnCart();
    await checkout();
    pickMethod('external');
    await act(async () => { take(); });
    expect(record).toHaveBeenCalledOnce();
    await act(async () => { fireEvent.click(button('New sale')); });
    await dismiss(await expectedCash('€105.00'));
    expect(await closeCounting('105.00')).toMatchObject({ expected: { cash: 10500 } });
  });

  it('L3: a parked sale holding a taken cash leg counts it once, in expected cash and the Z', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await cashLegOnCart();
    // TallyUI 6.56.0 parks a part-paid sale with its payment (#1947); before, New sale was refused.
    await act(async () => { fireEvent.click(screen.getByTestId('new-sale-tab')); });
    await waitFor(async () => expect(await parkedCount()).toBe(1));
    expect(screen.queryByTestId('open-sale-refusal')).toBeNull();
    expect(await screen.findByTestId('cart-empty')).toBeTruthy();
    await dismiss(await expectedCash('€105.00'));
    // Reopened, it still owes 10.00 of its 15.00, and its cash is not counted again.
    await act(async () => { fireEvent.click(screen.getByTestId(/^open-sale-tab-.*-who$/)); });
    await waitFor(async () => expect(await parkedCount()).toBe(0));
    await dismiss(await expectedCash('€105.00'));
    await checkout();
    expect(screen.getByTestId('tender-headline').textContent).toMatch(/^Remaining/);
    expect(screen.getByTestId('tender-entry-amount').textContent).toBe('€10.00');
    await escape();
    // Parked again, from the cart, and still parked when the register closes.
    await act(async () => { fireEvent.click(screen.getByTestId('new-sale-tab')); });
    await waitFor(async () => expect(await parkedCount()).toBe(1));
    expect(await closeCounting('105.00')).toMatchObject({ expected: { cash: 10500 } });
  });

  it('only a parked sale in the cached store currency adds to expected cash', async () => {
    saveCachedPricing(localStorage, baseUrl, pricing);
    const session = await openTestRegister(store.orders, baseUrl);
    await parkWithLeg(session.id, 500, 'USD');
    await parkWithLeg(session.id, 700, 'EUR');
    await mount();
    await dismiss(await expectedCash('€107.00'));
    const closure = await closeCounting('107.00');
    expect(closure).toMatchObject({
      expected: { cash: 10700 },
      breakdowns: { other_currency_parked: [{ currency: 'USD', by_method: { cash: 500 } }] },
    });
  });

  it('L4: a parked sale\'s leg and another on the live cart count once each', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    await parkWithLeg(session.id, 700);
    await cashLegOnCart();
    await dismiss(await expectedCash('€112.00'));
    expect(await closeCounting('112.00')).toMatchObject({ expected: { cash: 11200 } });
  });

  it('L5: the parked sale resumed onto the live cart counts once, not twice', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const id = await parkWithLeg(session.id, 700);
    await act(async () => { fireEvent.click(await screen.findByTestId(`open-sale-tab-${id}`)); });
    await waitFor(async () => expect(await parkedCount()).toBe(0));
    expect(button('Edit quantity of Shirt')).toBeTruthy();
    await dismiss(await expectedCash('€107.00'));
    expect(await closeCounting('107.00')).toMatchObject({ expected: { cash: 10700 } });
  });

  it('L6: a parked leg of another session is not in this session\'s expected cash or Z', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await parkWithLeg('an-earlier-session', 700);
    await dismiss(await expectedCash('€100.00'));
    expect(await closeCounting('100.00')).toMatchObject({ expected: { cash: 10000 } });
  });

  it('L7: a card leg kept on the live cart is not in expected cash; it is in its own method\'s figure', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await cashLegOnCart('external');
    const panel = await expectedCash('€100.00');
    expect(panel.getByTestId('register-panel-other-tenders').textContent).toContain('€5.00');
    await dismiss(panel);
    const closure = await closeCounting('100.00');
    expect(closure.expected.cash).toBe(10000);
    expect(Object.values(closure.expected).reduce((sum, minor) => sum + minor, 0)).toBe(10500);
  });

  it('L8: voiding the live leg after cancelling brings expected cash back to the float', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await cashLegOnCart();
    await dismiss(await expectedCash('€105.00'));
    await checkout();
    const voids = screen.getAllByTestId(/^tender-leg-.*-void$/);
    expect(voids).toHaveLength(1);
    await confirmVoid(voids[0]);
    await escape();
    await waitFor(() => expect(screen.queryByTestId('tender-pane')).toBeNull());
    await dismiss(await expectedCash('€100.00'));
    expect(await closeCounting('100.00')).toMatchObject({ expected: { cash: 10000 } });
  });
});

// The store counts all of a sale's payments in one closure (#1958), so the count says when a sale holds money.
describe('the count warns of a partly paid sale', () => {
  const OWN = 'A sale is partly paid · finish it before you close';
  const startCount = async () => {
    const panel = await openPanel();
    await act(async () => { fireEvent.click(panel.getByTestId('register-panel-close')); });
    return within(await screen.findByTestId('register-count'));
  };

  it('a sale on the till with a cash leg, and Close still closes', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await cashLegOnCart();
    const count = await startCount();
    const warning = screen.getByTestId('count-partly-paid');
    expect(warning.textContent).toBe(OWN);
    expect(warning.getAttribute('role')).toBe('alert');
    fireEvent.change(count.getByTestId('count-amount'), { target: { value: '105.00' } });
    prints.length = 0;
    await act(async () => { fireEvent.click(count.getByTestId('count-close')); });
    await screen.findByTestId('closure-sheet');
    expect(await onlyClosure()).toMatchObject({ variance: { cash: 0 } });
    await waitFor(() => expect(prints).toHaveLength(1));
    await act(async () => { await prints[0]; await new Promise((resolve) => setTimeout(resolve, 0)); });
  });

  it('a parked sale with a cash leg, the cart empty', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await cashLegOnCart();
    await act(async () => { fireEvent.click(screen.getByTestId('new-sale-tab')); });
    await waitFor(async () => expect(await parkedCount()).toBe(1));
    expect(await screen.findByTestId('cart-empty')).toBeTruthy();
    await startCount();
    expect(screen.getByTestId('count-partly-paid').textContent).toBe(OWN);
  });

  it("a sale another cashier parked, which this cashier's tabs do not show", async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await parkWithLeg(session.id, 500, 'EUR', 'ada@store.test');
    await mount();
    await screen.findByRole('button', { name: 'Open register panel' });
    expect(screen.queryAllByTestId(/^open-sale-tab-.*-who$/)).toHaveLength(0);
    await startCount();
    expect(screen.getByTestId('count-partly-paid').textContent).toBe('A sale another cashier parked is partly paid · they should finish it before you close');
    expect(screen.queryByTestId('count-open-carts')).toBeNull();
  });

  it('that sale is in Open orders with its cashier, and a press on it leaves the cart as it is', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    rememberCashierName(localStorage, baseUrl, 'ada@store.test', 'Ada Archer');
    const id = await parkWithLeg(session.id, 500, 'EUR', 'ada@store.test');
    await mount();
    fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
    await waitFor(() => expect(screen.getAllByTestId(/^open-sale-tab-.*-who$/)).toHaveLength(1));
    expect(screen.queryByTestId(`open-sale-tab-${id}`)).toBeNull();
    fireEvent.click(await screen.findByTestId('open-orders-count'));
    const list = within(await screen.findByTestId('open-orders-list'));
    expect(list.getByTestId(`open-orders-row-${id}-cashier`).textContent).toBe('Ada Archer');
    expect(list.getByTestId(`open-orders-row-${id}-state`).textContent).toBe('Partly paid');
    const before = (await drafts().findOne(id).exec())!.toJSON();
    await act(async () => { fireEvent.click(list.getByTestId(`open-orders-row-${id}`)); });
    expect(screen.getByTestId('open-orders-list')).toBeTruthy();
    await act(async () => { fireEvent.click(list.getByTestId('open-orders-close')); });
    expect(screen.getAllByRole('button', { name: 'Edit quantity of Shirt' })).toHaveLength(1);
    expect(screen.queryByTestId(`open-sale-tab-${id}`)).toBeNull();
    expect((await drafts().findOne(id).exec())!.toJSON()).toEqual(before);
    expect(await parkedCount()).toBe(1);
  });

  it('not for sales without a payment, parked or on the till', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
    await act(async () => { fireEvent.click(screen.getByTestId('new-sale-tab')); });
    await waitFor(async () => expect(await parkedCount()).toBe(1));
    fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
    await startCount();
    expect(screen.getByTestId('count-open-carts')).toBeTruthy();
    expect(screen.queryByTestId('count-partly-paid')).toBeNull();
  });

  it('not for a paid sale, the count started on its receipt', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
    await checkout();
    pickMethod('external');
    await act(async () => { take(); });
    expect(record).toHaveBeenCalledOnce();
    const newSale = await screen.findByRole('button', { name: 'New sale' });
    const panel = await openPanel();
    await act(async () => { fireEvent.click(panel.getByTestId('register-panel-close')); });
    expect(screen.queryByTestId('register-count')).toBeNull();
    await act(async () => { fireEvent.click(newSale); });
    expect(await screen.findByTestId('register-count')).toBeTruthy();
    expect(screen.queryByTestId('count-partly-paid')).toBeNull();
  });
});

describe('a close while a sale saves', () => {
  it('L9: refused with the register\'s own text while a sale\'s record never settles', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    record.mockImplementationOnce(() => new Promise(() => {}));
    await mount();
    fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
    await checkout();
    await act(async () => { take(); });
    expect(record).toHaveBeenCalledOnce();
    const panel = await openPanel();
    await act(async () => { fireEvent.click(panel.getByTestId('register-panel-close')); });
    expect(await screen.findByText(/Finish or cancel the sale in progress first\.|A sale has not been saved yet\./)).toBeTruthy();
    expect(screen.queryByTestId('register-count')).toBeNull();
    expect((await registerCollections(store.orders).sessions.findOne(session.id).exec())!.status).toBe('open');
    expect(await closures()).toEqual([]);
  });

  it('L9: a park in flight (useSale `saving`, the cart stage) refuses the close with RegisterSaleSavingError\'s text', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    holds.push(release);
    drafts().preInsert(async () => { await held; }, false);
    await mount();
    fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
    await act(async () => { fireEvent.click(screen.getByTestId('new-sale-tab')); });
    const panel = await openPanel();
    await act(async () => { fireEvent.click(panel.getByTestId('register-panel-close')); });
    expect(await screen.findByText(/^A sale has not been saved yet\./)).toBeTruthy();
    expect(screen.queryByTestId('register-count')).toBeNull();
    expect((await registerCollections(store.orders).sessions.findOne(session.id).exec())!.status).toBe('open');
    await act(async () => { release(); });
    await waitFor(async () => expect(await draftCount()).toBe(1));
  });

  it('L10: the save fails, Retry succeeds; the close is then allowed and the Z counts the sale once', async () => {
    await openTestRegister(store.orders, baseUrl);
    record.mockRejectedValueOnce(new Error('Storage full'));
    await mount();
    fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
    await checkout();
    await act(async () => { take(); });
    expect(await screen.findByText('The sale could not be saved: Storage full')).toBeTruthy();
    // While the failed save is pending, the close is refused.
    let panel = await openPanel();
    await act(async () => { fireEvent.click(panel.getByTestId('register-panel-close')); });
    expect(await screen.findByText(/Finish or cancel the sale in progress first\.|A sale has not been saved yet\./)).toBeTruthy();
    await dismiss(panel);
    expect(await closures()).toEqual([]);
    await act(async () => { fireEvent.click(button('Retry')); });
    expect(record).toHaveBeenCalledTimes(2);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'New sale' })); });
    expect(await store.orders.find().exec()).toHaveLength(1);
    expect(await closeCounting('115.00')).toMatchObject({ expected: { cash: 11500 }, variance: { cash: 0 } });
  });
});

describe('the app\'s own guards', () => {
  // RegisterColumn shows the count, never the cart and its open-sale strip, while a session counts or its close is in
  // flight, so the guard's window is a close started from an open session: the app's close.run (as the column's card
  // runs it), with the session's write held, keeps the strip up while `register.closing`.
  it('L11: a switch while the register closes is refused with REGISTER_CLOSING; nothing parks; after the close it works', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    holds.push(release);
    let waiting = 0;
    registerCollections(store.orders).sessions.preSave(async () => { waiting++; await held; }, false);
    let closed!: Promise<unknown>;
    act(() => { closed = ctx.close.run({ counted: { cash: 10000 } }, false); });
    await waitFor(() => expect(waiting).toBe(1));
    await waitFor(() => expect(ctx.register.closing).toBe(true));
    await act(async () => { fireEvent.click(screen.getByTestId('new-sale-tab')); });
    expect((await screen.findByTestId('open-sale-refusal')).textContent).toBe(REGISTER_CLOSING);
    expect(await parkedCount()).toBe(0);
    expect(button('Edit quantity of Shirt')).toBeTruthy();
    await act(async () => { release(); await closed; });
    await act(async () => { fireEvent.click(within(await screen.findByTestId('closure-sheet')).getByTestId('closure-done')); });
    expect(await closures()).toHaveLength(1);
    await act(async () => { fireEvent.click(screen.getByTestId('new-sale-tab')); });
    await waitFor(async () => expect(await parkedCount()).toBe(1));
    expect(screen.queryByTestId('open-sale-refusal')).toBeNull();
  });

  it('L12: with the sale screen unmounted, a close does not throw and the autosaved live sale\'s cash counts once', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await cashLegOnCart();
    await act(async () => { showScreen(false); });
    expect(screen.queryByTestId('cart-checkout')).toBeNull();
    // Since TallyUI 6.43.0 (U3 (b)), a `live` draft keeps the sale's 5.00 cash leg, so it counts once even with the sale screen unmounted.
    await act(async () => { await ctx.register.actions.closeSession({ counted: { cash: 10500 } }); });
    expect(await onlyClosure()).toMatchObject({ expected: { cash: 10500 } });
  });

  it('L13: a second registration replaces the first, and the first\'s clean-up leaves the second counting', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount(false);
    await waitFor(() => expect(ctx.register.session?.id).toBe(session.id));
    const leg = (id: string, amountMinor: number): Payment => ({ id, method: 'cash', amountMinor, status: 'captured',
      takenAt: new Date().toISOString(), sessionId: session.id });
    const clearFirst = ctx.setLiveSale(() => ({ saleId: 'first', takenLegs: [leg('first', 300)], outsideSessionLegs: [], saving: false, cashRoundings: [] }));
    ctx.setLiveSale(() => ({ saleId: 'second', takenLegs: [leg('second', 900)], outsideSessionLegs: [], saving: false, cashRoundings: [] }));
    clearFirst();
    await act(async () => { await ctx.register.actions.closeSession({ counted: { cash: 10900 } }); });
    expect(await onlyClosure()).toMatchObject({ expected: { cash: 10900 }, variance: { cash: 0 } });
  });
});

describe('a web order refunded in the session (ae13)', () => {
  it("a web order's own-payment refund leaves the session figures unchanged", async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    // L2's till sale: 5.00 cash and the rest on card, so expected cash is the float plus 5.00.
    await cashLegOnCart();
    await checkout();
    pickMethod('external');
    await act(async () => { take(); });
    await act(async () => { fireEvent.click(button('New sale')); });
    // A same-channel web order's 12.00 refunded to its own payment, stored as submitOrderRefund stores the plugin's answer:
    // no till tender (byMethod {}), the whole total as ownPaymentMinor (TallyUI#1914).
    const at = new Date().toISOString();
    const envelope = { id: 'command-web', type: 'order.refund' as const, version: 2 as const, createdAt: at, deviceId: 'test-device', attempt: 1,
      payload: { clientRefundId: 'refund-web', orderId: 'order_web', lines: [{ orderLineId: 'ordli_1', quantity: 1, restock: false }],
        shippingMinor: 0, adjustmentMinor: 0, totalMinor: 1200, destination: 'original_method' as const, reason: 'Damaged',
        registerId: 'register-1', sessionId: session.id, createdAt: at } };
    await act(async () => {
      await refundsCollection(store.orders)!.insert({ id: 'refund-web', commandId: envelope.id, orderId: 'order_web', sessionId: session.id,
        registerId: 'register-1', envelope, status: 'applied', duplicate: false, createdAt: at, updatedAt: at,
        result: { totalMinor: 1200, byMethod: {}, ownPaymentMinor: 1200, refunds: [{ id: 'ref_web', paymentId: 'pay_web', totalMinor: 1200, state: 'succeeded' }] } });
    });
    await dismiss(await expectedCash('€105.00'));
    const closure = await closeCounting('105.00');
    expect(closure).toMatchObject({ expected: { cash: 10500 }, variance: { cash: 0 }, period_refunds_total_minor: 0 });
    // Nor the session's refund tax: the own-payment refund carries no tax record, so the Z has none and nothing partial.
    expect(closure.breakdowns?.refunds_tax_minor ?? 0).toBe(0);
    expect(closure.breakdowns?.refunds_tax_partial).toBeFalsy();
  });
});

describe('sign out parks the cart', () => {
  const ANA = 'ana@store.test';
  const signedOut = () => localStorage.getItem('medusapos.session') === null;
  const allDrafts = async () => (await drafts().find().exec()).map((doc) => JSON.parse(doc.toJSON().data));
  const parked = async () => (await allDrafts()).filter((draft) => !('live' in draft));
  const WAYS = { 'Sign out': 'cashier-sheet-sign-out', 'hand-over to Ana': `cashier-sheet-hand-to-${ANA}`, 'another account': 'cashier-sheet-another-account' };
  const count = () => screen.queryByTestId('switch-warning-parkedSales')?.textContent ?? null;
  const sentence = () => screen.findByTestId('user-sheet-leave-error');
  const addShirt = async () => { fireEvent.click(await screen.findByTestId('product-tile-Shirt')); };
  const confirm = () => act(async () => { fireEvent.click(screen.getByTestId('switch-confirm-confirm')); });
  async function ask(way: keyof typeof WAYS = 'Sign out') {
    if (!screen.queryByTestId('cashier-sheet')) fireEvent.click(await screen.findByTestId('user-menu'));
    await act(async () => { fireEvent.click(await screen.findByTestId(WAYS[way])); });
    await screen.findByTestId('switch-confirm');
  }
  async function signInAs(email: string) {
    await waitFor(() => expect(signedOut()).toBe(true));
    cleanup();
    saveSession(localStorage, { baseUrl, email, token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature` });
    await mount();
    await screen.findByTestId('product-tile-Shirt');
  }
  async function parkAs(parkedBy: string, build: (builder: ReturnType<typeof createOrderBuilder>) => void) {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 250000 } });
    build(builder);
    await act(async () => { await writeOrderDraft(drafts(), builder.getSnapshot(), undefined, { parkedBy }); });
    return builder.getSnapshot();
  }
  const line = { productId: 'shirt', variantId: 'blue', name: 'Shirt', unitPrice: { amount: 1200, currency: 'EUR' } };
  const openTab = async (id: string) => {
    await act(async () => { fireEvent.click(await screen.findByTestId(`open-sale-tab-${id}`)); });
    await waitFor(async () => expect(await parked()).toEqual([]));
  };
  /** Holds or fails the write that parks a sale, once per park (an upsert tries the insert first); saves of the live sale go through. */
  function onParkWrite(run: () => Promise<void> | void) {
    drafts().preInsert(async (data: { data: string }) => { if (!('live' in JSON.parse(data.data))) await run(); }, false);
  }
  beforeEach(async () => {
    localStorage.setItem(`medusapos.cashier-signins.${baseUrl}`, JSON.stringify([{ email: ANA, at: new Date(0).toISOString() }]));
    await openTestRegister(store.orders, baseUrl);
  });

  it.each(Object.keys(WAYS) as (keyof typeof WAYS)[])('%s: asks about the cart, parks it under this cashier, then ends the session', async (way) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    holds.push(release);
    const writes = vi.fn(() => held);
    onParkWrite(writes);
    await mount(); await addShirt();
    await ask(way);
    expect(count()).toBe('1 parked sale');
    expect(await parked()).toEqual([]);
    const button = screen.getByTestId('switch-confirm-confirm');
    // Two presses in a row: one draft, one sign-out.
    await act(async () => { fireEvent.click(button); fireEvent.click(button); });
    await waitFor(() => expect(writes).toHaveBeenCalled());
    expect(signedOut()).toBe(false);
    await act(async () => { release(); });
    await waitFor(() => expect(signedOut()).toBe(true));
    expect(await parked()).toEqual([expect.objectContaining({ parkedBy: 'admin@store.test', lineItems: [expect.objectContaining({ name: 'Shirt', quantity: 1 })] })]);
    expect(writes).toHaveBeenCalledOnce();
  });

  it('the next cashier starts empty and is not shown the sale; the first finds it again with everything on it', async () => {
    const sale = await parkAs('admin@store.test', (builder) => {
      builder.addLine({ ...line, quantity: 2 });
      builder.applyOrderDiscount({ type: 'percentage', value: 10 });
      builder.setCustomer({ id: 'cus_1', name: 'Mia Lund', email: 'mia@example.com' });
      builder.setNote('Back at four');
    });
    await mount(); await openTab(sale.id);
    await ask(); await confirm();
    await signInAs(ANA);
    expect(screen.getByTestId('cart-empty')).toBeTruthy();
    expect(screen.queryByTestId(`open-sale-tab-${sale.id}`)).toBeNull();
    await ask(); await confirm();
    await signInAs('admin@store.test');
    await openTab(sale.id);
    await waitFor(async () => expect(await allDrafts()).toEqual([expect.objectContaining({ id: sale.id, live: expect.anything(), note: 'Back at four',
      totalMinor: 2700, discounts: sale.discounts, customer: expect.objectContaining({ id: 'cus_1', name: 'Mia Lund', email: 'mia@example.com' }),
      lineItems: [expect.objectContaining({ name: 'Shirt', quantity: 2, unitPriceMinor: 1200 })] })]));
    expect(screen.getByTestId('cart-checkout').textContent).toBe('Checkout €27.00');
  });

  it('a partly paid cash sale is parked with its payment and still owes the rest', async () => {
    await mount(); await cashLegOnCart();
    await ask(); await confirm();
    await waitFor(() => expect(signedOut()).toBe(true));
    const [sale] = await parked();
    expect(sale).toMatchObject({ parkedBy: 'admin@store.test', payments: [{ method: 'cash', amountMinor: 500 }] });
    await signInAs('admin@store.test');
    await openTab(sale.id);
    await checkout();
    expect(screen.getByTestId('tender-entry-amount').textContent).toBe('€10.00');
  });

  it('at the tender with nothing taken: nobody is signed out, the sheet says why, and the sale can be finished', async () => {
    await mount(); await addShirt(); await checkout();
    await ask(); await confirm();
    expect((await sentence()).textContent).toBe('Finish or cancel the payment before switching sales');
    expect((await sentence()).getAttribute('role')).toBe('alert');
    expect(screen.queryByTestId('switch-confirm')).toBeNull();
    expect([signedOut(), await parked()]).toEqual([false, []]);
    fireEvent.click(screen.getByTestId('cashier-sheet-close')); pickMethod('external');
    await act(async () => { take(); });
    expect(record).toHaveBeenCalledOnce();
    expect(record.mock.calls[0][0].totalMinor).toBe(1500);
  });

  it('with a payment in motion the sheet holds Sign out and says to finish it', async () => {
    const sale = await parkAs('admin@store.test', (builder) => { builder.addLine(line); builder.addPayment({ method: 'external', amountMinor: 1500, status: 'pending' }); });
    await mount(); await openTab(sale.id);
    fireEvent.click(screen.getByTestId('user-menu'));
    expect(screen.getByTestId('cashier-sheet-hold').textContent).toBe('Finish the payment first');
    fireEvent.click(screen.getByTestId('cashier-sheet-sign-out'));
    expect(screen.queryByTestId('switch-confirm')).toBeNull();
    expect([signedOut(), await parked()]).toEqual([false, []]);
  });

  it('while the register closes: refused with its sentence, and nothing is parked', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    holds.push(release);
    await mount(); await addShirt(); await ask();
    registerCollections(store.orders).sessions.preSave(async () => { await held; }, false);
    let closed!: Promise<unknown>;
    act(() => { closed = ctx.close.run({ counted: { cash: 10000 } }, false); });
    await waitFor(() => expect(ctx.register.closing).toBe(true));
    await confirm();
    expect((await sentence()).textContent).toBe(REGISTER_CLOSING);
    expect([signedOut(), await parked()]).toEqual([false, []]);
    await act(async () => { release(); await closed; });
  });

  it('a failed write signs nobody out and says so; the next press works', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const writes = vi.fn(() => {}).mockImplementationOnce(() => { throw new Error('Storage full'); });
    onParkWrite(writes);
    await mount(); await addShirt();
    await ask(); await confirm();
    expect((await sentence()).textContent).toBe("Couldn't keep this sale. Try again.");
    expect(warn).toHaveBeenCalledWith('Could not park the sale before signing out:', expect.any(Error));
    expect([signedOut(), await parked()]).toEqual([false, []]);
    expect(button('Edit quantity of Shirt')).toBeTruthy();
    await ask(); await confirm();
    await waitFor(() => expect(signedOut()).toBe(true));
    expect(await parked()).toHaveLength(1);
    warn.mockRestore();
  });

  it.each(['an empty cart', 'a receipt'])('%s: no word of a parked sale, and no draft is stored', async (screenShows) => {
    await mount();
    if (screenShows === 'a receipt') {
      await addShirt(); await checkout(); pickMethod('external');
      await act(async () => { take(); });
      await screen.findByRole('button', { name: 'New sale' });
    }
    await ask();
    expect(count()).toBeNull();
    fireEvent.click(screen.getByTestId('switch-confirm-confirm'));
    // No wait: as before, the press itself signs out (on a receipt, the sale hold lets it).
    expect(signedOut()).toBe(true);
    expect(await parked()).toEqual([]);
  });

  it('a cart with only a fee counts and is parked', async () => {
    const sale = await parkAs('admin@store.test', (builder) => { builder.addFee({ name: 'Gift wrap', amountMinor: 300 }); });
    await mount(); await openTab(sale.id);
    await ask();
    expect(count()).toBe('1 parked sale');
    await confirm();
    await waitFor(() => expect(signedOut()).toBe(true));
    expect(await parked()).toEqual([expect.objectContaining({ id: sale.id, parkedBy: 'admin@store.test' })]);
  });

  it('an automatic sign-out parks nothing: the live sale stays as it was saved', async () => {
    await mount(); await addShirt();
    await waitFor(async () => expect(await draftCount()).toBe(1));
    await act(async () => { vi.mocked(useReplicatedProducts).mock.lastCall![2](); });
    await waitFor(() => expect(signedOut()).toBe(true));
    expect(await parked()).toEqual([]);
    expect(await allDrafts()).toEqual([expect.objectContaining({ live: expect.anything(), lineItems: [expect.objectContaining({ name: 'Shirt' })] })]);
  });

  it('the question adds the cart to every parked sale on sign-out, and to this cashier\'s own on a hand-over', async () => {
    for (const email of ['admin@store.test', ANA]) await parkAs(email, (builder) => { builder.addLine(line); });
    await mount(); await addShirt();
    await ask();
    expect(count()).toBe('3 parked sales');
    fireEvent.click(screen.getByTestId('switch-confirm-cancel'));
    await ask('another account');
    expect(count()).toBe('2 parked sales');
  });
});
