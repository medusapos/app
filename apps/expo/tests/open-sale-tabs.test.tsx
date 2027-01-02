// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { INFORMATIONAL_EXTRAS_ORDER_CREATE_VERSION, REGISTER_CLOSING, writeOrderDraft, type PosOrder } from '@tallyui/pos';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
import { resetCardReaderStoreForTests } from '../lib/card-reader';
import * as scanFeedback from '../lib/scan-feedback';
import { DEFAULT_CART_SETTINGS, saveCartSettings } from '../lib/cart-settings';
import { draftsCollection, openOrderStore } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { sessionFixture } from './session-fixture';
import { fetchStoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { setWindowWidth } from './window-width';
import { fitTabs, installTabLayout, overflowTabs } from './tab-overflow';
import { cartLineCells, takeLeg } from './tender-pane';
import type { StoreOrder } from '@tallyui/core';
import { requestReopen } from '../lib/reopen-order';
import { resumeTillSale } from '../lib/till-reopen';
import { loadCustomerAddresses } from '../lib/customer-billing';
import { saveDefaultCustomer } from '../lib/default-customer';
import { defaultStorage } from '../lib/session';

vi.mock('../lib/pos-connector', async (original) => (await import('./pos-connector-mock')).mockPosConnector(original));
vi.mock('../lib/customer-billing', async (original) => ({
  ...await original<typeof import('../lib/customer-billing')>(), loadCustomerAddresses: vi.fn(),
}));
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, router: { setParams: vi.fn() },
  Stack: { Screen: ({ options }: { options: { headerRight?: () => ReactNode } }) => options.headerRight?.() ?? null } }));
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(), useOutboxOrders: () => null }));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
vi.mock('../lib/register-context', async (original) => ({
  ...await original<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
vi.mock('../lib/store-settings', async (original) => ({
  ...await original<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn(),
}));

let store: Awaited<ReturnType<typeof openOrderStore>>;
let infoBaseUrl: string;
const readInfo = vi.fn<() => Promise<Response>>();
const record = vi.fn(async (_order: PosOrder) => {});
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const saleTabs = () => within(within(screen.getByTestId('open-sale-tabs')).getByRole('tablist'));
const add = () => fireEvent.click(screen.getByTestId('product-tile-Shirt'));
const drafts = () => draftsCollection(store.orders)!;
// TallyUI 6.50.0 (TU#2890) also keeps the sale on screen here, stamped `live`; these tests count parked sales only.
const parkedDrafts = async () => (await drafts().find().exec()).filter((doc) => !('live' in JSON.parse(doc.toJSON().data)));
const newSale = () => act(async () => { fireEvent.click(screen.getByTestId('new-sale-tab')); });
async function parkTwo() {
  await mount();
  add(); await newSale();
  add(); await newSale();
  await waitFor(() => expect(screen.getAllByTestId(/^open-sale-tab-.*-who$/)).toHaveLength(2));
  return (await parkedDrafts()).map((draft) => draft.id).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

beforeEach(async () => {
  installTabLayout();
  resetCardReaderStoreForTests();
  readInfo.mockRejectedValue(new Error('offline'));
  vi.mocked(loadCustomerAddresses).mockResolvedValue({});
  setWindowWidth(1280, 800);
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  const session = { baseUrl: `https://open-tabs-${crypto.randomUUID()}.test`, email: 'admin@store.test', token: 'jwt',
    capabilities: { orderCreate: 4, taxRounding: { granularity: 'per_order' as const, mode: 'half_away_from_zero' as const } } };
  const fetchOther = globalThis.fetch;
  infoBaseUrl = session.baseUrl;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    (input instanceof Request ? input.url : String(input)) === `${infoBaseUrl}/tally/v1/info` ? readInfo() : fetchOther(input, init));
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
  capabilities.mockResolvedValue(session.capabilities);
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  vi.mocked(fetchStoreSettings).mockResolvedValue({ storeName: 'Test shop', currency: 'EUR',
    location: { id: 'loc', name: 'Main', countryCode: 'dk' } });
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
    variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] }],
    state: 'synced', error: null, lastSyncedAt: null, stockOverlay: undefined, lastStockCheckAt: null,
    reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
  store = await openOrderStore(session.baseUrl);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, record, state: { pending: 0, sending: false },
    recent: [], savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn() });
});
afterEach(async () => {
  cleanup();
  await store.close();
  vi.unstubAllGlobals();
  readInfo.mockReset();
  vi.clearAllMocks();
});
async function mount() {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(<><ProductsScreen /><PortalHost /></>); });
  await screen.findByTestId('product-tile-Shirt');
  return view;
}

it('shows an empty tab strip and New for a blank cart', async () => {
  await mount();
  expect(screen.getByTestId('open-sale-tabs')).toBeTruthy();
  expect(screen.queryAllByTestId(/^open-sale-tab-/)).toHaveLength(0);
  expect(within(screen.getByTestId('new-sale-tab')).getByText('New')).toBeTruthy();
});

it('shows no count when nothing is parked, and no header link', async () => {
  await mount();
  expect(screen.queryByTestId('open-orders-count')).toBeNull();
  expect(screen.queryByText('Parked sales')).toBeNull();
});

it('shows only the cashier’s and unstamped drafts in the tabs and count warning; Open orders lists the other one apart', async () => {
  overflowTabs();
  const view = await mount();
  for (let sale = 0; sale < 3; sale++) { add(); await newSale(); }
  const [admin, ben, unstamped] = await parkedDrafts();
  await act(async () => {
    for (const [draft, parkedBy] of [[ben, 'ben@store.test'], [unstamped, undefined]] as const) {
      const snapshot = JSON.parse(draft.get('data') as string);
      await draft.incrementalPatch({ data: JSON.stringify({ ...snapshot, parkedBy }) });
    }
  });
  await waitFor(() => expect(saleTabs().getAllByRole('tab')).toHaveLength(2));
  const tabCount = saleTabs().getAllByRole('tab').length;
  for (const draft of [admin, unstamped]) expect(saleTabs().getByTestId(`open-sale-tab-${draft.id}`)).toBeTruthy();
  expect(saleTabs().queryByTestId(`open-sale-tab-${ben.id}`)).toBeNull();
  expect(screen.getByTestId('open-orders-count').textContent).toBe('3 ▴');
  fireEvent.click(await screen.findByTestId('open-orders-count'));
  const list = within(await screen.findByTestId('open-orders-list'));
  for (const draft of [admin, unstamped]) expect(list.getByTestId(`open-orders-row-${draft.id}`)).toBeTruthy();
  expect(list.getAllByTestId(/^open-orders-row-.*-cashier$/).map((cashier) => [cashier.getAttribute('data-testid'), cashier.textContent]))
    .toEqual([[`open-orders-row-${ben.id}-cashier`, 'ben@store.test']]);
  fireEvent.click(list.getByTestId('open-orders-close'));

  const fixture = openRegisterFixture();
  vi.mocked(useRegister).mockReturnValue({ ...fixture, register: { ...fixture.register,
    session: { ...fixture.register.session!, status: 'counting' } } });
  await act(async () => { view.rerender(<><ProductsScreen /><PortalHost /></>); });
  expect((await screen.findByTestId('count-open-carts')).textContent).toContain(`${tabCount} carts still open`);
});

it('with a parked sale whose tabs fit, no count shows: its tab is the way back', async () => {
  await mount(); add(); await newSale();
  const [draft] = await parkedDrafts();
  await waitFor(() => expect(screen.getAllByTestId(/^open-sale-tab-.*-who$/)).toHaveLength(1));
  expect(screen.queryByTestId('open-orders-count')).toBeNull();
  await act(async () => { fireEvent.click(screen.getByTestId(`open-sale-tab-${draft.id}`)); });
  expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
});

it('when the tabs overflow, the count sits left of the tabs and opens the Open orders list in the cart\'s place', async () => {
  overflowTabs();
  const ids = await parkTwo();
  const count = await screen.findByTestId('open-orders-count');
  expect(count.textContent).toBe('2 ▴');
  expect(button('Open orders (2)')).toBe(count);
  expect(count.parentElement?.firstElementChild).toBe(count);
  expect(count.nextElementSibling).toBe(screen.getByTestId('open-sale-tabs').parentElement);
  expect(screen.queryByTestId('open-orders-list')).toBeNull();
  expect(screen.queryByTestId('parked-sales')).toBeNull();
  const amount = screen.getByTestId(`open-sale-tab-${ids[0]}-amount`).textContent;
  fireEvent.click(count);
  const list = within(await screen.findByTestId('open-orders-list'));
  expect(list.getAllByTestId(/^open-orders-row-.*-who$/).map((who) => who.getAttribute('data-testid')))
    .toEqual(ids.map((id) => `open-orders-row-${id}-who`));
  for (const id of ids) {
    expect(list.getByTestId(`open-orders-row-${id}-who`).textContent).toBe('Guest');
    expect(list.getByTestId(`open-orders-row-${id}-items`).textContent).toBe('Shirt');
    expect(list.getByTestId(`open-orders-row-${id}-total`).textContent).toBe(amount);
    expect(list.getByTestId(`open-orders-row-${id}-state`).textContent).toBe('Parked');
    expect(list.getByTestId(`open-orders-row-${id}-age`).textContent).toBe('now');
    expect(list.getByTestId(`open-orders-row-${id}-avatar`).textContent).toBe('GU');
  }
  expect(amount).toBe('€15.00');
  expect(screen.queryByTestId('cart-empty')).toBeNull();
  expect(screen.getByTestId('open-orders-count').textContent).toBe('2 ▾');
});

it('points the Top count down when closed and up when the open orders list is open', async () => {
  saveCartSettings(localStorage, useSession().session!.baseUrl, { ...DEFAULT_CART_SETTINGS, openOrders: 'top' });
  overflowTabs();
  await parkTwo();
  const count = await screen.findByTestId('open-orders-count');
  expect(count.textContent).toBe('2 ▾');
  fireEvent.click(count);
  await screen.findByTestId('open-orders-list');
  expect(screen.getByTestId('open-orders-count').textContent).toBe('2 ▴');
});

it('shows the current sale on the till after the two parked sales', async () => {
  overflowTabs();
  const ids = await parkTwo();
  add();
  fireEvent.click(await screen.findByTestId('open-orders-count'));
  const list = within(await screen.findByTestId('open-orders-list'));
  const rows = list.getAllByRole('button').filter(row => row.hasAttribute('aria-selected'));
  expect(rows).toHaveLength(3);
  const current = rows.find(row => row.getAttribute('aria-selected') === 'true');
  expect(current).toBe(rows[2]);
  expect(within(current!).getByTestId(/-state$/).textContent).toBe('On the till');
  expect(within(current!).getByTestId(/-age$/).textContent).toBe('now');
  for (const id of ids) expect(list.getByTestId(`open-orders-row-${id}-state`).textContent).toBe('Parked');
});

it.each([[1280, 'tap'], [1280, 'scan'], [390, 'scan']] as const)(
  'at %i px a %s the sale refuses behind the Open orders list gives its reason in a toast', async (width, source) => {
    overflowTabs();
    const [first] = await parkTwo();
    const draft = (await parkedDrafts()).find(({ id }) => id === first)!;
    const payment = { id: 'leg', method: 'external', status: 'captured', amountMinor: 100, takenAt: '2026-12-29T09:00:00.000Z' };
    await draft.incrementalPatch({ data: JSON.stringify({ ...JSON.parse(draft.data), payments: [payment] }) });
    await act(async () => { fireEvent.click(await screen.findByTestId(`open-sale-tab-${first}`)); });
    await waitFor(() => expect(screen.getByTestId(`open-sale-tab-${first}`).getAttribute('aria-selected')).toBe('true'));
    if (width === 390) {
      act(() => setWindowWidth(width, 844));
      fireEvent.click(screen.getByRole('tab', { name: /^Cart, / }));
    }
    fireEvent.click(await screen.findByTestId('open-orders-count'));
    expect(await screen.findByTestId('open-orders-list')).toBeTruthy();
    const feedback = vi.spyOn(scanFeedback, 'playScanFeedback');
    try {
      if (source === 'tap') add();
      else for (const key of ['B', 'L', 'U', 'E', 'Enter']) fireEvent.keyDown(document.body, { key });
      await waitFor(() => expect(screen.getByTestId('scan-toast').textContent)
        .toBe("Couldn't add to cartShirt — A payment was taken on this sale. Cancel the payment before changing the sale."));
      expect(feedback.mock.calls.map(([, outcome]) => outcome)).toEqual(source === 'tap' ? [] : ['failure']);
    } finally { feedback.mockRestore(); }
  });

it('a row switches to its sale and closes the list', async () => {
  overflowTabs();
  const [first] = await parkTwo();
  fireEvent.click(await screen.findByTestId('open-orders-count'));
  await act(async () => { fireEvent.click(await screen.findByTestId(`open-orders-row-${first}`)); });
  expect(screen.queryByTestId('open-orders-list')).toBeNull();
  expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
  expect(screen.getByTestId(`open-sale-tab-${first}`).getAttribute('aria-selected')).toBe('true');
});

it.each(['a sale', 'a blank cart'])('Close on %s puts the focus on its tab', async (start) => {
  overflowTabs();
  await parkTwo();
  if (start === 'a sale') add();
  fireEvent.click(await screen.findByTestId('open-orders-count'));
  const close = await screen.findByTestId('open-orders-close');
  act(() => { close.focus(); }); // as a press does in a browser
  fireEvent.click(close);
  expect(screen.queryByTestId('open-orders-list')).toBeNull();
  expect(document.activeElement).toBe(start === 'a sale' ? saleTabs().getByRole('tab', { selected: true }) : screen.getByTestId('new-sale-tab'));
});

it('a picked row puts the focus on its sale\'s tab', async () => {
  overflowTabs();
  const [first] = await parkTwo();
  add();
  fireEvent.click(await screen.findByTestId('open-orders-count'));
  await act(async () => { fireEvent.click(await screen.findByTestId(`open-orders-row-${first}`)); });
  await waitFor(() => expect(screen.getByTestId(`open-sale-tab-${first}`).getAttribute('aria-selected')).toBe('true'));
  expect(document.activeElement).toBe(screen.getByTestId(`open-sale-tab-${first}`));
});

it('the count keeps the focus when its press closes the list', async () => {
  overflowTabs();
  await parkTwo();
  const count = await screen.findByTestId('open-orders-count');
  fireEvent.click(count);
  await screen.findByTestId('open-orders-list');
  act(() => { count.focus(); });
  fireEvent.click(count);
  expect(screen.queryByTestId('open-orders-list')).toBeNull();
  expect(document.activeElement).toBe(count);
});

it.each(['another', 'the current'])('pressing %s tab closes Open orders and shows that sale', async (which) => {
  overflowTabs();
  const [first] = await parkTwo();
  add(); add();
  const tabId = which === 'another' ? `open-sale-tab-${first}` : saleTabs().getByRole('tab', { selected: true }).getAttribute('data-testid')!;
  fireEvent.click(await screen.findByTestId('open-orders-count'));
  expect(await screen.findByTestId('open-orders-list')).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByTestId(tabId)); });
  expect(screen.queryByTestId('open-orders-list')).toBeNull();
  expect(screen.getByTestId(tabId).getAttribute('aria-selected')).toBe('true');
  expect(cartLineCells('Shirt')[0]).toBe(which === 'another' ? '1' : '2');
});

it.each(['a sale', 'a blank cart'])('pressing + on %s closes Open orders and shows a blank cart', async (start) => {
  overflowTabs();
  await parkTwo();
  if (start === 'a sale') add();
  fireEvent.click(await screen.findByTestId('open-orders-count'));
  expect(await screen.findByTestId('open-orders-list')).toBeTruthy();
  await newSale();
  expect(screen.queryByTestId('open-orders-list')).toBeNull();
  expect(screen.getByTestId('cart-empty')).toBeTruthy();
});

it('the list marks only the sale on screen, and the mark moves with a switch', async () => {
  overflowTabs();
  const ids = await parkTwo();
  const selected = () => ids.map((id) => screen.getByTestId(`open-orders-row-${id}`).getAttribute('aria-selected'));
  for (const [index, id] of ids.entries()) {
    fireEvent.click(await screen.findByTestId('open-orders-count'));
    await act(async () => { fireEvent.click(await screen.findByTestId(`open-orders-row-${id}`)); });
    expect(screen.queryByTestId('open-orders-list')).toBeNull();
    fireEvent.click(screen.getByTestId('open-orders-count'));
    await screen.findByTestId('open-orders-list');
    await waitFor(() => expect(selected()).toEqual(ids.map((_, i) => String(i === index))));
    fireEvent.click(screen.getByTestId('open-orders-close'));
  }
});

it('a row shows its sale\'s customer, and a guest sale\'s row says Guest', async () => {
  overflowTabs();
  const [withCustomer, guest] = await parkTwo();
  // Seed the parked draft as parkDraft writes a sale on a customer: the snapshot's customer and its summary name.
  const doc = await drafts().findOne(withCustomer).exec(true);
  const snapshot = JSON.parse(doc.get('data') as string);
  await doc.incrementalPatch({ customerName: 'Ada Lovelace',
    data: JSON.stringify({ ...snapshot, customer: { id: 'ada', name: 'Ada Lovelace', email: 'ada@example.test' } }) });
  fireEvent.click(await screen.findByTestId('open-orders-count'));
  const list = within(await screen.findByTestId('open-orders-list'));
  await waitFor(() => expect(list.getByTestId(`open-orders-row-${withCustomer}-who`).textContent).toBe('Ada Lovelace'));
  expect(list.getByTestId(`open-orders-row-${guest}-who`).textContent).toBe('Guest');
  expect(list.getByTestId(`open-orders-row-${guest}-avatar`).textContent).toBe('GU');
  expect(list.getByTestId(`open-orders-row-${withCustomer}-avatar`).textContent).toBe('AL');
});

it('Close and a second tap on the count both close the list', async () => {
  overflowTabs();
  await parkTwo();
  const count = await screen.findByTestId('open-orders-count');
  fireEvent.click(count);
  fireEvent.click(await screen.findByTestId('open-orders-close'));
  expect(screen.queryByTestId('open-orders-list')).toBeNull();
  expect(screen.getByTestId('cart-empty')).toBeTruthy();
  fireEvent.click(count);
  expect(await screen.findByTestId('open-orders-list')).toBeTruthy();
  fireEvent.click(count);
  expect(screen.queryByTestId('open-orders-list')).toBeNull();
  expect(count.textContent).toBe('2 ▴');
});

it('the count hides, and an open list closes, when the tabs fit again', async () => {
  overflowTabs();
  const [first] = await parkTwo();
  fireEvent.click(await screen.findByTestId('open-orders-count'));
  expect(await screen.findByTestId('open-orders-list')).toBeTruthy();
  fitTabs();
  await act(async () => { fireEvent.click(screen.getByTestId(`open-sale-tab-${first}`)); });
  await waitFor(() => expect(screen.queryByTestId('open-orders-count')).toBeNull());
  expect(screen.queryByTestId('open-orders-list')).toBeNull();
});

// Another cashier's sale keeps the count on every strip from its first render, so nothing else closes the list (#2343).
async function parkForBen() {
  add(); await newSale();
  const draft = (await parkedDrafts()).find((doc) => JSON.parse(doc.data).parkedBy !== 'ben@store.test')!;
  await act(async () => {
    await draft.incrementalPatch({ data: JSON.stringify({ ...JSON.parse(draft.data), parkedBy: 'ben@store.test' }) });
  });
  await waitFor(() => expect(screen.queryByTestId(`open-sale-tab-${draft.id}`)).toBeNull());
  return draft;
}
const click = (id: string) => act(async () => { fireEvent.click(screen.getByTestId(id)); });
async function openList() {
  await click('open-orders-count');
  expect(screen.getByTestId('open-orders-list')).toBeTruthy();
  expect(screen.queryByTestId('cart-header')).toBeNull();
}
function expectCart() {
  expect(screen.getByTestId('cart-header')).toBeTruthy();
  expect(screen.queryByTestId('open-orders-list')).toBeNull();
}

it('New sale on the paid screen shows the cart, not the list that was open there', async () => {
  await mount();
  await parkForBen();
  add();
  await click('cart-checkout');
  await act(async () => { takeLeg('cash', '15.00'); });
  await screen.findByTestId('paid-footer');
  await openList();
  await click('paid-new-sale');
  expectCart();
  expect(screen.getByTestId('open-orders-count').textContent).toBe('1 ▴');
});

it('leaving a checkout the shortcut started over the list shows the cart', async () => {
  const { runShortcut } = await import('../lib/shortcuts');
  await mount();
  await parkForBen();
  add();
  await openList();
  await act(async () => { expect(runShortcut('checkout.open')).toBe(true); });
  expect(screen.getByTestId('tender-pane')).toBeTruthy();
  await act(async () => { fireEvent.click(button('Back')); });
  expect(screen.queryByTestId('tender-pane')).toBeNull();
  expectCart();
});

it('on a phone, Products and back to Cart shows the cart, not the list', async () => {
  await mount();
  await parkForBen();
  await act(async () => { setWindowWidth(390, 800); });
  await click('phone-tab-cart');
  await openList();
  await click('phone-tab-products');
  await click('phone-tab-cart');
  expectCart();
});

it("an open list stays open and gains the row when another cashier's sale is parked", async () => {
  await mount();
  const draft = await parkForBen();
  await openList();
  await act(async () => {
    await writeOrderDraft(drafts(), { ...JSON.parse(draft.data), id: 'ben-2' }, undefined, { parkedBy: 'ben@store.test' });
  });
  expect(await screen.findByTestId('open-orders-row-ben-2-cashier')).toBeTruthy();
  expect(screen.getByTestId(`open-orders-row-${draft.id}-cashier`)).toBeTruthy();
  expect(screen.getByTestId('open-orders-count').textContent).toBe('2 ▾');
});

it('shows the added line as a selected Guest · Shirt tab', async () => {
  await mount(); add();
  const tabs = saleTabs().getAllByRole('tab');
  expect(tabs).toHaveLength(1);
  expect(tabs[0].getAttribute('aria-selected')).toBe('true');
  expect(within(tabs[0]).getByTestId(/-who$/).textContent).toBe('Guest · Shirt');
});

it('parks the current sale with New, keeping its unselected tab', async () => {
  await mount(); add();
  const tabId = saleTabs().getByRole('tab').getAttribute('data-testid')!;
  await act(async () => { fireEvent.click(screen.getByTestId('new-sale-tab')); });
  expect(screen.getByTestId('cart-empty')).toBeTruthy();
  const parked = await parkedDrafts();
  expect(parked).toHaveLength(1);
  expect(tabId).toBe(`open-sale-tab-${parked[0].id}`);
  await waitFor(() => expect(screen.getByTestId(tabId).getAttribute('aria-selected')).toBe('false'));
  expect(saleTabs().getAllByRole('tab')).toHaveLength(1);
  expect(within(screen.getByTestId('new-sale-tab')).getByText('New')).toBeTruthy();
});

it('resumes a parked tab without recording an order', async () => {
  await mount(); add();
  await act(async () => { fireEvent.click(screen.getByTestId('new-sale-tab')); });
  const [draft] = await parkedDrafts();
  const tabId = `open-sale-tab-${draft.id}`;
  await screen.findByTestId(tabId);
  await act(async () => { fireEvent.click(screen.getByTestId(tabId)); });
  expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
  expect(screen.getByTestId(tabId).getAttribute('aria-selected')).toBe('true');
  expect(await parkedDrafts()).toHaveLength(0);
  expect(record).not.toHaveBeenCalled();
});

it('keeps three tabs in creation order and one draft per non-current sale across switches', async () => {
  await mount();
  const tabIds: string[] = [];
  for (const quantity of [1, 2, 3]) {
    for (let count = 0; count < quantity; count++) add();
    const tab = saleTabs().getByRole('tab', { selected: true });
    tabIds.push(tab.getAttribute('data-testid')!);
    if (quantity < 3) {
      await act(async () => { fireEvent.click(screen.getByTestId('new-sale-tab')); });
      expect(screen.getByTestId('cart-empty')).toBeTruthy();
      await waitFor(async () => expect(await parkedDrafts()).toHaveLength(quantity));
    }
  }
  await waitFor(() => expect(saleTabs().getAllByRole('tab')
    .map((tab) => tab.getAttribute('data-testid'))).toEqual(tabIds));
  expect((await parkedDrafts()).map((draft) => `open-sale-tab-${draft.id}`).sort()).toEqual(tabIds.slice(0, 2).sort());
  for (const index of [0, 1]) {
    await act(async () => { fireEvent.click(screen.getByTestId(tabIds[index])); });
    await waitFor(() => expect(saleTabs().getAllByRole('tab')
      .map((tab) => tab.getAttribute('data-testid'))).toEqual(tabIds));
    expect(saleTabs().getAllByRole('tab')
      .map((tab) => tab.getAttribute('aria-selected'))).toEqual(tabIds.map((_, i) => String(i === index)));
    expect(cartLineCells('Shirt')).toEqual([String(index + 1), 'Shirt', '€12.00', index === 0 ? '€12.00' : '€24.00']);
    expect((await parkedDrafts()).map((draft) => `open-sale-tab-${draft.id}`).sort())
      .toEqual(tabIds.filter((_, i) => i !== index).sort());
  }
  expect(record).not.toHaveBeenCalled();
});

it.each([1280, 390])('hides tabs during tender and restores the same tab on cancel at width %i', async (width) => {
  setWindowWidth(width, 800);
  await mount(); add();
  if (width === 390) fireEvent.click(screen.getByRole('tab', { name: /^Cart, / }));
  const tabId = saleTabs().getByRole('tab').getAttribute('data-testid')!;
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  expect(screen.getByTestId('tender-pane')).toBeTruthy();
  expect(screen.queryByTestId('open-sale-tabs')).toBeNull();
  fireEvent.click(width === 390 ? screen.getByTestId('tender-close') : button('Back'));
  expect(screen.queryByTestId('tender-pane')).toBeNull();
  expect(screen.getByTestId('open-sale-tabs')).toBeTruthy();
  expect(saleTabs().getAllByRole('tab')).toHaveLength(1);
  expect(screen.getByTestId(tabId).getAttribute('aria-selected')).toBe('true');
});

// Orders' Reopen (row 10.3): the store order's lines and customer as a new tab, the open sale parked beside it.
const reopen = (order: StoreOrder) => requestReopen(order, useSession().session!.baseUrl);
const storeOrder = (lines: [string, string | undefined, number][]): StoreOrder => ({
  id: 'order_7', reference: '1007', status: 'completed', placedAt: '2026-11-24T09:00:00.000Z', currency: 'EUR',
  pricesIncludeTax: false, customer: { id: 'ada', name: 'Ada Lovelace', email: 'ada@example.test' },
  lines: lines.map(([name, variantId, quantity]) => ({ id: `line_${name}`, name, variantId, quantity,
    subtotalMinor: 0, subtotalTaxMinor: 0, totalMinor: 0, taxMinor: 0 })),
  fees: [], shipping: [], coupons: [], taxLines: [], discountMinor: 0, discountTaxMinor: 0, taxMinor: 0, totalMinor: 0,
  payments: [], refunds: [],
});
function withHat() {
  const replicated = (useReplicatedProducts as unknown as () => ReturnType<typeof useReplicatedProducts>)(); // the beforeEach value
  vi.mocked(useReplicatedProducts).mockReturnValue({ ...replicated, products: [...replicated.products, { id: 'hat', title: 'Hat',
    status: 'published', variants: [{ id: 'red', title: 'Red', sku: 'RED', prices: [{ amount: 5, currency_code: 'eur' }] }] }] });
}

it("a reopen request parks the open sale and starts a new tab with the order's lines, quantities and customer", async () => {
  withHat();
  await mount(); add();
  const parkedTab = saleTabs().getByRole('tab').getAttribute('data-testid')!;
  await act(async () => { reopen(storeOrder([['Hat', 'red', 3], ['Shirt', 'blue', 1]])); });
  await waitFor(() => expect(saleTabs().getAllByRole('tab')).toHaveLength(2));
  expect(await parkedDrafts()).toHaveLength(1);
  expect(screen.getByTestId(parkedTab).getAttribute('aria-selected')).toBe('false');
  expect(cartLineCells('Hat')).toEqual(['3', 'Hat', '€5.00', '€15.00']);
  expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
  const current = saleTabs().getAllByRole('tab').find((tab) => tab.getAttribute('aria-selected') === 'true')!;
  expect(within(current).getByTestId(/-who$/).textContent).toBe('Ada Lovelace');
  expect(screen.queryByTestId('open-sale-refusal')).toBeNull();
});

it.each([
  { orderCreate: INFORMATIONAL_EXTRAS_ORDER_CREATE_VERSION, country: 'DE', keepsIds: true },
  { orderCreate: INFORMATIONAL_EXTRAS_ORDER_CREATE_VERSION, country: 'DEU', keepsIds: false },
  { orderCreate: 4, country: 'DE', keepsIds: false },
])('reopens the customer at orderCreate $orderCreate with tax ID country $country (keeps IDs: $keepsIds)', async ({ orderCreate, country, keepsIds }) => {
  const session = useSession().session!;
  const caps = { ...session.capabilities, orderCreate };
  vi.mocked(useSession).mockReturnValue(sessionFixture({ ...session, capabilities: caps }));
  capabilities.mockResolvedValue(caps);
  const order = storeOrder([['Shirt', 'blue', 1]]);
  const taxIds = [{ type: 'eu_vat', value: 'DE123456789', country }];
  await mount();
  await act(async () => { reopen({ ...order, customer: { ...order.customer, taxIds } }); });
  await newSale();
  const [reopened] = await parkedDrafts();
  expect(JSON.parse(reopened.data).customer).toStrictEqual(keepsIds ? { ...order.customer, taxIds } : order.customer);
});

it('keeps refreshed default addresses off a reopened order for the same customer', async () => {
  const order = { ...storeOrder([['Shirt', 'blue', 2]]), billingAddress: { city: 'Copenhagen' }, shippingAddress: { city: 'Aarhus' } };
  saveDefaultCustomer(localStorage, useSession().session!.baseUrl, { id: 'ada', name: 'Ada Lovelace' });
  let resolve!: (addresses: Awaited<ReturnType<typeof loadCustomerAddresses>>) => void;
  vi.mocked(loadCustomerAddresses).mockReturnValue(new Promise((done) => { resolve = done; }));
  await mount();
  expect(loadCustomerAddresses).toHaveBeenCalledWith(expect.anything(), 'ada');
  await act(async () => { reopen(order); });
  expect(cartLineCells('Shirt')).toEqual(['2', 'Shirt', '€12.00', '€24.00']);
  await act(async () => { resolve({ billing: { city: 'London' }, shipping: { city: 'York' } }); });
  await newSale();
  const [reopened] = await parkedDrafts();
  expect(JSON.parse(reopened.data).customer).toStrictEqual({
    ...order.customer, billing: order.billingAddress, shipping: order.shippingAddress,
  });
});

it('a refused reopen shows why and keeps the open sale', async () => {
  await mount(); add();
  await act(async () => { reopen(storeOrder([['Shirt', 'blue', 2], ['Old scarf', 'gone', 1]])); });
  expect(screen.getByTestId('open-sale-refusal').textContent).toBe('Can\'t reopen: "Old scarf" is no longer for sale.');
  expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
  expect(saleTabs().getAllByRole('tab')).toHaveLength(1);
  expect(await parkedDrafts()).toHaveLength(0);
});

it.each([1280, 390])('a reopen while the register is counting is refused and starts no tab at width %i', async (width) => {
  setWindowWidth(width, 800);
  const view = await mount(); add();
  const fixture = openRegisterFixture();
  vi.mocked(useRegister).mockReturnValue({ ...fixture, register: { ...fixture.register,
    session: { ...fixture.register.session!, status: 'counting' } } });
  await act(async () => { view.rerender(<><ProductsScreen /><PortalHost /></>); });
  if (width === 390) {
    fireEvent.click(screen.getByRole('tab', { name: 'Products' }));
    expect(screen.queryByTestId('cart-header')).toBeNull();
  }
  await act(async () => { reopen(storeOrder([['Shirt', 'blue', 2]])); });
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
  await act(async () => { view.rerender(<><ProductsScreen /><PortalHost /></>); });
  expect(screen.getByTestId('open-sale-refusal').textContent).toBe(REGISTER_CLOSING);
  expect(saleTabs().getAllByRole('tab')).toHaveLength(1);
  expect(cartLineCells('Shirt')).toEqual(width === 390 ? ['1', 'Shirt', '€12.00'] : ['1', 'Shirt', '€12.00', '€12.00']);
  expect(await parkedDrafts()).toHaveLength(0);
});

it.each([1280, 390])('a line the cart refuses stops the reopen and says the tab is partial at width %i', async (width) => {
  setWindowWidth(width, 800);
  withHat();
  const replicated = (useReplicatedProducts as unknown as () => ReturnType<typeof useReplicatedProducts>)();
  vi.mocked(useReplicatedProducts).mockReturnValue({ ...replicated, products: [...replicated.products, { id: 'cap', title: 'Cap',
    status: 'published', variants: [{ id: 'cap-std', title: 'Std', sku: 'CAP', prices: [{ amount: 5, currency_code: 'usd' }] }] }] });
  await mount(); add();
  if (width === 390) expect(screen.queryByTestId('cart-header')).toBeNull();
  await act(async () => { reopen(storeOrder([['Shirt', 'blue', 2], ['Cap', 'cap-std', 1], ['Hat', 'red', 1]])); });
  expect(screen.getByTestId('open-sale-refusal').textContent).toBe('Reopened only part of order #1007: Not for sale at this till');
  expect(saleTabs().getAllByRole('tab')).toHaveLength(2);
  expect(cartLineCells('Shirt')).toEqual(width === 390 ? ['2', 'Shirt', '€24.00'] : ['2', 'Shirt', '€12.00', '€24.00']);
  const cart = within(screen.getByTestId('cart-header').parentElement!);
  expect(cart.queryByText('Cap')).toBeNull();
  expect(cart.queryByText('Hat')).toBeNull();
  const current = saleTabs().getByRole('tab', { selected: true });
  expect(within(current).getByTestId(/-who$/).textContent).toBe('Ada Lovelace');
});

it('two lines of one variant reopen as one line with their summed quantity', async () => {
  await mount(); add();
  await act(async () => { reopen(storeOrder([['Shirt', 'blue', 2], ['Shirt', 'blue', 3]])); });
  expect(saleTabs().getAllByRole('tab')).toHaveLength(2);
  expect(cartLineCells('Shirt')).toEqual(['5', 'Shirt', '€12.00', '€60.00']);
});

it('a refused reopen on a phone opens the cart to show why', async () => {
  setWindowWidth(390);
  await mount();
  expect(screen.queryByTestId('cart-header')).toBeNull();
  await act(async () => { reopen(storeOrder([['Old scarf', 'gone', 1]])); });
  expect(screen.getByTestId('open-sale-refusal').textContent).toBe('Can\'t reopen: "Old scarf" is no longer for sale.');
});

it('a reopen on a phone opens the cart; an add during the park is refused and the park goes through (TallyUI#2509)', async () => {
  setWindowWidth(390);
  await mount(); add();
  drafts().preInsert(() => { add(); }, false);
  expect(screen.queryByTestId('cart-header')).toBeNull();
  await act(async () => { reopen(storeOrder([['Shirt', 'blue', 1]])); });
  expect(await screen.findByTestId('cart-header')).toBeTruthy();
  await waitFor(() => expect(saleTabs().getAllByRole('tab')).toHaveLength(2));
  expect(screen.queryByTestId('open-sale-refusal')).toBeNull();
  expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00']);
  const rows = await parkedDrafts();
  expect(rows).toHaveLength(1);
  for (const row of rows) expect(JSON.parse(row.data).lineItems).toMatchObject([{ variantId: 'blue', quantity: 1 }]);
});

it('a reopen waits for the catalogue pull before taking the request', async () => {
  withHat();
  const replicated = (useReplicatedProducts as unknown as () => ReturnType<typeof useReplicatedProducts>)();
  vi.mocked(useReplicatedProducts).mockReturnValue({ ...replicated, state: 'syncing' });
  const view = await mount(); add();
  await act(async () => { reopen(storeOrder([['Hat', 'red', 1]])); });
  expect(screen.queryByTestId('open-sale-refusal')).toBeNull();
  expect(saleTabs().getAllByRole('tab')).toHaveLength(1);
  vi.mocked(useReplicatedProducts).mockReturnValue(replicated);
  await act(async () => { view.rerender(<><ProductsScreen /><PortalHost /></>); });
  expect(saleTabs().getAllByRole('tab')).toHaveLength(2);
  expect(cartLineCells('Hat')).toEqual(['1', 'Hat', '€5.00', '€5.00']);
  expect(screen.queryByTestId('open-sale-refusal')).toBeNull();
});

const reopenLines = ['reopen-waiting', 'reopen-left-out', 'open-sale-refusal'];
const shownLines = () => reopenLines.filter((id) => screen.queryByTestId(id));
const withExtras = (order: StoreOrder): StoreOrder => ({ ...order, discountMinor: 100, shipping: [{ name: 'Post', totalMinor: 500, taxMinor: 0 }] });
const LEFT_OUT = "Order #1007 had a discount and shipping. They aren't on this new sale.";

it.each(['syncing', 'connecting', 'no products'] as const)('a waiting reopen says so until it is taken: %s', async (wait) => {
  const replicated = (useReplicatedProducts as unknown as () => ReturnType<typeof useReplicatedProducts>)();
  const view = await mount();
  const rerender = () => act(async () => { view.rerender(<><ProductsScreen /><PortalHost /></>); });
  await act(async () => { reopen(storeOrder([['Old scarf', 'gone', 1]])); });
  expect(shownLines()).toEqual(['open-sale-refusal']);
  vi.mocked(useReplicatedProducts).mockReturnValue(wait === 'no products' ? { ...replicated, products: [] } : { ...replicated, state: wait });
  await rerender();
  await act(async () => { reopen(storeOrder([['Shirt', 'blue', 2]])); });
  expect(shownLines()).toEqual(['reopen-waiting']);
  expect(screen.getByTestId('reopen-waiting').textContent).toBe('Order #1007 opens here once the products have loaded.');
  expect(screen.getByTestId('reopen-waiting').getAttribute('role')).toBe('status');
  await newSale();
  expect(shownLines()).toEqual(['reopen-waiting']);
  vi.mocked(useReplicatedProducts).mockReturnValue(replicated);
  await rerender();
  expect(shownLines()).toEqual([]);
  expect(cartLineCells('Shirt')).toEqual(['2', 'Shirt', '€12.00', '€24.00']);
});

it('a waiting reopen opens the cart on a phone once per request', async () => {
  setWindowWidth(390);
  const replicated = (useReplicatedProducts as unknown as () => ReturnType<typeof useReplicatedProducts>)();
  const view = await mount();
  const pull = async (state: typeof replicated.state) => {
    vi.mocked(useReplicatedProducts).mockReturnValue({ ...replicated, products: [...replicated.products], state });
    await act(async () => { view.rerender(<><ProductsScreen /><PortalHost /></>); });
  };
  await pull('connecting');
  const order = storeOrder([['Shirt', 'blue', 1]]);
  for (let press = 0; press < 2; press++) { // The same order asked for again is a new request.
    await act(async () => { reopen(order); });
    expect(shownLines()).toEqual(['reopen-waiting']);
    fireEvent.click(screen.getByRole('tab', { name: 'Products' }));
    await pull('syncing');
    expect(screen.queryByTestId('cart-header')).toBeNull();
  }
  await pull('synced');
  expect(screen.getByTestId('cart-header')).toBeTruthy();
  expect(shownLines()).toEqual([]);
});

it("another store's reopen request shows no line and opens no cart", async () => {
  setWindowWidth(390);
  const replicated = (useReplicatedProducts as unknown as () => ReturnType<typeof useReplicatedProducts>)();
  vi.mocked(useReplicatedProducts).mockReturnValue({ ...replicated, state: 'syncing' });
  await mount();
  await act(async () => { requestReopen(storeOrder([['Shirt', 'blue', 1]]), 'https://other.test'); });
  expect(screen.queryByTestId('cart-header')).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: /^Cart/ }));
  expect(screen.getByTestId('cart-header')).toBeTruthy();
  expect(shownLines()).toEqual([]);
});

it.each(['another tab', 'New', 'Void', 'another reopen'])('a reopened sale says what it left behind until %s', async (next) => {
  await mount(); add();
  const other = saleTabs().getByRole('tab').getAttribute('data-testid')!;
  await act(async () => { reopen(withExtras(storeOrder([['Shirt', 'blue', 2]]))); });
  expect(shownLines()).toEqual(['reopen-left-out']);
  expect(screen.getByTestId('reopen-left-out').textContent).toBe(LEFT_OUT);
  expect(screen.getByTestId('reopen-left-out').getAttribute('role')).toBe('status');
  expect(cartLineCells('Shirt')).toEqual(['2', 'Shirt', '€12.00', '€24.00']);
  const reopened = saleTabs().getByRole('tab', { selected: true }).getAttribute('data-testid')!;
  const press = (id: string) => act(async () => { fireEvent.click(screen.getByTestId(id)); });
  add(); await press(reopened); // Its own tab, and a change to the sale, keep the line.
  expect(shownLines()).toEqual(['reopen-left-out']);
  if (next === 'another tab') await press(other);
  else if (next === 'New') await newSale();
  else if (next === 'Void') { openVoidDialog(); await press('cart-void-confirm'); }
  else await act(async () => { reopen(storeOrder([['Shirt', 'blue', 1]])); });
  expect(shownLines()).toEqual([]);
  if (next === 'Void') return;
  await press(reopened);
  expect(cartLineCells('Shirt')[0]).toBe('3');
  expect(shownLines()).toEqual([]);
});

it('a till order with a fee reopens with its product and names the fee', async () => {
  await mount();
  const placed = storeOrder([['Shirt', 'blue', 2], ['Gift wrap', undefined, 1]]);
  placed.lines[1].totalMinor = 300;
  await act(async () => { reopen({ ...placed, clientOrderId: 'till_7' }); });
  expect(cartLineCells('Shirt')).toEqual(['2', 'Shirt', '€12.00', '€24.00']);
  expect(screen.getByTestId('reopen-left-out').textContent).toBe("Order #1007 had a fee (Gift wrap). It isn't on this new sale.");
  expect(screen.queryByTestId('open-sale-refusal')).toBeNull();
});

it.each([['gone', 'Can\'t reopen: "Cap" is no longer for sale.'], ['cap-std', 'Reopened only part of order #1007: Not for sale at this till']])(
  'a reopen that fails on %s shows its refusal only', async (variant, text) => {
  const replicated = (useReplicatedProducts as unknown as () => ReturnType<typeof useReplicatedProducts>)();
  vi.mocked(useReplicatedProducts).mockReturnValue({ ...replicated, products: [...replicated.products, { id: 'cap', title: 'Cap',
    status: 'published', variants: [{ id: 'cap-std', title: 'Std', sku: 'CAP', prices: [{ amount: 5, currency_code: 'usd' }] }] }] });
  await mount();
  await act(async () => { reopen(withExtras(storeOrder([['Shirt', 'blue', 2]]))); });
  expect(shownLines()).toEqual(['reopen-left-out']);
  await act(async () => { reopen(withExtras(storeOrder([['Shirt', 'blue', 2], ['Cap', variant, 1]]))); });
  expect(shownLines()).toEqual(['open-sale-refusal']);
  expect(screen.getByTestId('open-sale-refusal').textContent).toBe(text);
});

it("a guest order reopens as a guest, not the tab's default customer", async () => {
  saveDefaultCustomer(defaultStorage(), useSession().session!.baseUrl, { id: 'grace', name: 'Grace Hopper' });
  await mount(); add();
  expect(within(saleTabs().getByRole('tab')).getByTestId(/-who$/).textContent).toBe('Grace Hopper');
  await act(async () => { reopen({ ...storeOrder([['Shirt', 'blue', 1]]), customer: null }); });
  expect(saleTabs().getAllByRole('tab')).toHaveLength(2);
  const current = saleTabs().getByRole('tab', { selected: true });
  expect(within(current).getByTestId(/-who$/).textContent).toBe('Guest · Shirt');
});

it.each(['before reopen', 'while parking', 'as parking completes', 'after reopen'].flatMap((point) =>
  ['offline', 'no terminal'].map((answer) => ({ point, answer }))))(
  'keeps the reopened guest tab when /info settles $point ($answer)', async ({ point, answer }) => {
  let release!: () => void;
  readInfo.mockRejectedValueOnce(new Error('offline')).mockImplementationOnce(() => new Promise<Response>((resolve, reject) => {
    release = () => answer === 'offline' ? reject(new Error('offline')) : resolve(Response.json({ pluginContract: 22, contracts: {} }));
  }));
  saveDefaultCustomer(defaultStorage(), useSession().session!.baseUrl, { id: 'grace', name: 'Grace Hopper' });
  await mount(); add();
  expect(readInfo).toHaveBeenCalledTimes(2);
  const selected = () => saleTabs().getByRole('tab', { selected: true });
  const original = selected().getAttribute('data-testid');
  const reopenGuest = () => reopen({ ...storeOrder([['Shirt', 'blue', 1]]), customer: null });
  if (point === 'before reopen') await act(async () => { release(); });
  if (point === 'while parking') {
    let finishPark!: () => void;
    const parking = new Promise<void>((started) => drafts().preInsert(() => new Promise<void>((done) => {
      finishPark = done; started();
    }), false));
    act(reopenGuest);
    await act(async () => { await parking; release(); });
    expect(selected().getAttribute('data-testid')).toBe(original);
    await act(async () => { finishPark(); });
  } else {
    if (point === 'as parking completes') drafts().postInsert(release, false);
    await act(async () => { reopenGuest(); });
  }
  const reopened = selected().getAttribute('data-testid');
  if (point === 'after reopen') await act(async () => { release(); });
  expect(saleTabs().getAllByRole('tab')).toHaveLength(2);
  expect(within(selected()).getByTestId(/-who$/).textContent).toBe('Guest · Shirt');
  expect(reopened).not.toBe(original);
  expect(selected().getAttribute('data-testid')).toBe(reopened);
});

it.each(['tab strip', 'Orders resume'])('keeps Ada when the Grace refresh settles during %s', async (route) => {
  const grace = { id: 'grace', name: 'Grace Hopper' };
  const ada = { id: 'ada', name: 'Ada Lovelace' };
  saveDefaultCustomer(defaultStorage(), useSession().session!.baseUrl, grace);
  await mount();
  await act(async () => { reopen({ ...storeOrder([['Shirt', 'blue', 1]]), customer: ada }); });
  let release!: () => void;
  vi.mocked(loadCustomerAddresses).mockImplementationOnce(() => new Promise((resolve) => {
    release = () => resolve({ billing: { city: 'Dublin' } });
  }));
  await newSale();
  const [parked] = await parkedDrafts();
  expect(JSON.parse(parked.data).customer).toStrictEqual(ada);
  expect(screen.getByTestId('cart-empty')).toBeTruthy();
  const tabId = `open-sale-tab-${parked.id}`;
  vi.mocked(loadCustomerAddresses).mockImplementationOnce(() => new Promise(() => {}));
  await act(async () => {
    if (route === 'tab strip') {
      // The resumed sale is saved over its own draft.
      const resumed = new Promise<void>((resolve) => drafts().postSave((_data, doc) => { if (doc.id === parked.id) setTimeout(resolve, 0); }, false));
      fireEvent.click(screen.getByTestId(tabId));
      await resumed;
    } else await resumeTillSale(parked.id);
    release();
  });
  expect(screen.queryByTestId('open-sale-refusal')?.textContent).toBeUndefined();
  expect(screen.getByTestId(tabId).getAttribute('aria-selected')).toBe('true');
  expect(saleTabs().getAllByTestId(/-who$/).map((label) => label.textContent)).toEqual([ada.name]);
  await newSale();
  expect(JSON.parse((await drafts().findOne(parked.id).exec(true)).data).customer).toStrictEqual(ada);
});

it.each(['reopen', 'new sale'].flatMap((next) => ['200', 'reject', 'pending'].map((answer) => ({ next, answer }))))(
  'keeps both sales after reopen then $next with /info $answer', async ({ next, answer }) => {
  let release!: () => void;
  readInfo.mockRejectedValueOnce(new Error('offline')).mockImplementationOnce(() => new Promise<Response>((resolve, reject) => {
    release = () => answer === 'reject' ? reject(new Error('offline')) : resolve(Response.json({ pluginContract: 22, contracts: {} }));
  }));
  saveDefaultCustomer(defaultStorage(), useSession().session!.baseUrl, { id: 'grace', name: 'Grace Hopper' });
  await mount();
  expect(readInfo).toHaveBeenCalledTimes(2);
  const ada = storeOrder([['Shirt', 'blue', 2]]);
  await act(async () => { reopen(ada); });
  const selected = () => saleTabs().getByRole('tab', { selected: true });
  const adaId = selected().getAttribute('data-testid')!;
  expect(within(selected()).getByTestId(/-who$/).textContent).toBe('Ada Lovelace');
  if (next === 'reopen') {
    await act(async () => { reopen({ ...storeOrder([['Shirt', 'blue', 1]]), id: 'order_8', reference: '1008', customer: null }); });
  } else {
    await newSale(); add();
  }
  const nextId = selected().getAttribute('data-testid');
  if (answer !== 'pending') await act(async () => { release(); });
  expect(saleTabs().getAllByRole('tab')).toHaveLength(2);
  expect(nextId).not.toBe(adaId);
  expect(selected().getAttribute('data-testid')).toBe(nextId);
  expect(within(selected()).getByTestId(/-who$/).textContent).toBe(next === 'reopen' ? 'Guest · Shirt' : 'Grace Hopper');
  expect(within(screen.getByTestId(adaId)).getByTestId(/-who$/).textContent).toBe('Ada Lovelace');
  const [parked] = await parkedDrafts();
  expect(`open-sale-tab-${parked.id}`).toBe(adaId);
  expect(JSON.parse(parked.data).customer).toStrictEqual(ada.customer);
  if (answer === 'pending') await act(async () => { release(); });
});

it.each(['200', 'reject'])('ignores the previous mount’s /info ($0) after a guest reopen', async (answer) => {
  let release!: () => void;
  readInfo.mockRejectedValueOnce(new Error('offline')).mockImplementationOnce(() => new Promise<Response>((resolve, reject) => {
    release = () => answer === 'reject' ? reject(new Error('offline')) : resolve(Response.json({ pluginContract: 22, contracts: {} }));
  }));
  await mount();
  expect(readInfo).toHaveBeenCalledTimes(2);
  cleanup();
  await store.close();
  const session = { ...useSession().session!, baseUrl: `https://open-tabs-${crypto.randomUUID()}.test` };
  infoBaseUrl = session.baseUrl;
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
  store = await openOrderStore(session.baseUrl);
  vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), orders: store.orders });
  saveDefaultCustomer(defaultStorage(), session.baseUrl, { id: 'grace', name: 'Grace Hopper' });
  await mount(); add();
  expect(readInfo).toHaveBeenCalledTimes(4);
  expect(within(saleTabs().getByRole('tab')).getByTestId(/-who$/).textContent).toBe('Grace Hopper');
  await act(async () => { reopen({ ...storeOrder([['Shirt', 'blue', 1]]), customer: null }); });
  const selected = () => saleTabs().getByRole('tab', { selected: true });
  const guestId = selected().getAttribute('data-testid');
  expect(within(selected()).getByTestId(/-who$/).textContent).toBe('Guest · Shirt');
  const renders = vi.mocked(useReplicatedProducts).mock.calls.length;
  const errors = vi.spyOn(console, 'error');
  try {
    await act(async () => { release(); });
    expect(useReplicatedProducts).toHaveBeenCalledTimes(renders);
    expect(errors).not.toHaveBeenCalled();
    expect(selected().getAttribute('data-testid')).toBe(guestId);
    expect(within(selected()).getByTestId(/-who$/).textContent).toBe('Guest · Shirt');
  } finally { errors.mockRestore(); }
});

it("Alt+V's void shortcut is unavailable while the Open orders list is open", async () => {
  const { runShortcut } = await import('../lib/shortcuts');
  overflowTabs();
  await parkTwo();
  add();
  await act(async () => { expect(runShortcut('sale.void')).toBe(true); });
  fireEvent.click(screen.getByTestId('cart-void-keep'));
  fireEvent.click(screen.getByTestId('open-orders-count'));
  expect(screen.getByTestId('open-orders-list')).toBeTruthy();
  await act(async () => { expect(runShortcut('sale.void')).toBe(false); });
  expect(screen.queryByTestId('cart-void-dialog')).toBeNull();
});

function openVoidDialog() {
  const footer = within(screen.getByTestId('cart-footer'));
  fireEvent.click(footer.getByRole('button', { name: 'More actions' }));
  fireEvent.click(within(footer.getByTestId('cart-foot-menu')).getByRole('menuitem', { name: 'Void' }));
}

it.each([
  { locked: true, storePaymentId: 'store-leg' },
  { partial: { status: 'authorized', chargedMinor: 50, providerRefs: {}, resolution: 'voided',
    resolvedBy: 'admin@store.test', resolvedAt: '2026-11-24T09:00:00.000Z' } },
])('keeps Void hidden when a resumed voided payment carries %j', async (fields) => {
  await mount(); add(); await newSale();
  const [draft] = await parkedDrafts();
  const snapshot = JSON.parse(draft.data);
  const payment = { id: 'leg', method: 'external', status: 'voided', amountMinor: 100,
    takenAt: '2026-11-24T08:59:00.000Z', ...fields };
  await draft.incrementalPatch({ data: JSON.stringify({ ...snapshot, payments: [payment] }) });
  await act(async () => { fireEvent.click(await screen.findByTestId(`open-sale-tab-${draft.id}`)); });
  fireEvent.click(within(screen.getByTestId('cart-footer')).getByRole('button', { name: 'More actions' }));
  expect(within(screen.getByTestId('cart-foot-menu')).queryByRole('menuitem', { name: 'Void' })).toBeNull();
});

it('Void from the ⋮ menu on a resumed tab removes its tab and leaves no draft', async () => {
  await mount(); add(); await newSale();
  const [draft] = await parkedDrafts();
  const tabId = `open-sale-tab-${draft.id}`;
  const tab = await screen.findByTestId(tabId);
  await act(async () => { fireEvent.click(tab); });
  expect(screen.getByTestId(tabId).getAttribute('aria-selected')).toBe('true');
  expect(await parkedDrafts()).toHaveLength(0);

  openVoidDialog();
  await act(async () => { fireEvent.click(screen.getByTestId('cart-void-confirm')); });
  await waitFor(() => expect(screen.queryAllByTestId(/^open-sale-tab-/)).toHaveLength(0));
  expect(screen.getByTestId('cart-empty')).toBeTruthy();
  expect(await parkedDrafts()).toHaveLength(0);
  expect(record).not.toHaveBeenCalled();
});

it('Cancel in the void confirm keeps the resumed tab and its lines', async () => {
  await mount(); add(); await newSale();
  const [draft] = await parkedDrafts();
  const tabId = `open-sale-tab-${draft.id}`;
  const tab = await screen.findByTestId(tabId);
  await act(async () => { fireEvent.click(tab); });
  expect(screen.getByTestId(tabId).getAttribute('aria-selected')).toBe('true');
  expect(await parkedDrafts()).toHaveLength(0);

  openVoidDialog();
  fireEvent.click(screen.getByTestId('cart-void-keep'));
  expect(screen.queryByTestId('cart-void-dialog')).toBeNull();
  expect(screen.getByTestId(tabId).getAttribute('aria-selected')).toBe('true');
  expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
});

it('voiding one resumed tab keeps the other parked tab', async () => {
  await mount(); add(); await newSale();
  const [first] = await parkedDrafts();
  add(); await newSale();
  const second = (await parkedDrafts()).find((draft) => draft.id !== first.id)!;
  const firstTab = await screen.findByTestId(`open-sale-tab-${first.id}`);
  await act(async () => { fireEvent.click(firstTab); });
  expect(screen.getByTestId(`open-sale-tab-${first.id}`).getAttribute('aria-selected')).toBe('true');

  openVoidDialog();
  await act(async () => { fireEvent.click(screen.getByTestId('cart-void-confirm')); });
  const secondTabId = `open-sale-tab-${second.id}`;
  await waitFor(() => expect(saleTabs().getByRole('tab').getAttribute('data-testid')).toBe(secondTabId));
  expect(screen.getByTestId(secondTabId).getAttribute('aria-selected')).toBe('false');
  expect((await parkedDrafts()).map((draft) => draft.id)).toEqual([second.id]);
  expect(record).not.toHaveBeenCalled();
});
