// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { createRxDatabase, randomToken, type RxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { BehaviorSubject, map } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { orderReference } from '@tallyui/components';
import { medusaProductTraits } from '@tallyui/connector-medusa';
import { PortalHost } from '@tallyui/primitives';
import { ConnectorUnauthorizedError, CustomerServiceError, formatMoney, type OrderFilterField, type ServerCapabilities,
  type OrderEdit, type StoreOrder, type StoreOrderPage, type SyncContext } from '@tallyui/core';
import { addPosOrderCollection, createOrderBuilder, finalizeOrder, type PosOrder } from '@tallyui/pos';
import { REGISTER_ID_KEY, type Session } from '../lib/session';
import { saveTillName } from '../lib/till-name';
import { useOutboxContext } from '../lib/outbox-context';
import { useNetworkOnline } from '../lib/use-network-online';
import { publishCatalogue, withdrawCatalogue, type CatalogueSnapshot } from '../lib/catalogue-snapshot';
import { loadReceiptEmailQueue } from '../lib/receipt-email-queue';
import { formatDate, formatOrderDate } from '../lib/format-date';
import { takeReopen } from '../lib/reopen-order';
import { DEFAULT_ORDER_COLUMNS, saveOrderColumns } from '../lib/order-columns';
import { useOrderCustomerSearch } from '../lib/order-customer-search';
import { orderRowFilterStatus } from '../lib/order-filters';
import { PARTIAL_REFUND_PLUGIN_CONTRACT } from '../lib/plugin-contract';
import { router, useLocalSearchParams } from 'expo-router';
import { madeAtTill } from '../components/orders-table';
import { REFUND_CHECKS_TITLE } from '../components/refund-checks-block';
import { StoreOrderDetailSheet } from '../components/store-order-detail-sheet';
import OrdersScreen, { ORDERS_EMPTY_TEXT, ORDERS_FAILED_TEXT, ORDERS_FORBIDDEN_TEXT, ORDERS_LOADING_TEXT, ORDERS_NO_MATCH_TEXT, ORDERS_OFFLINE_MARK, ORDERS_OFFLINE_TEXT, ORDERS_SEARCHING_TEXT }
  from '../components/orders-screen';
import { STORE_ORDERS_REFRESH_MS } from '../lib/store-orders';
import { setWindowWidth } from './window-width';

const { listOrders, searchCustomersPage, sessionState, connector, emailReceipt } = vi.hoisted(() => ({
  emailReceipt: vi.fn(async () => {}),
  listOrders: vi.fn(),
  searchCustomersPage: vi.fn(),
  sessionState: { session: null as Session | null, reportUnauthorized: vi.fn() },
  connector: { orderFilters: null as OrderFilterField[] | null, getOrders: null as ((context: unknown, ids: readonly string[]) => Promise<StoreOrder[]>) | null, orderEdit: null as OrderEdit | null },
}));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('expo-router', () => ({
  Redirect: ({ href }: { href: string }) => <span>redirect:{href}</span>,
  router: { replace: vi.fn(), push: vi.fn(), dismissTo: vi.fn(), setParams: vi.fn() }, usePathname: () => '/orders',
  useLocalSearchParams: vi.fn(() => ({})),
  Stack: { Screen: () => null },
}));
vi.mock('../lib/pos-connector', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/pos-connector')>();
  return {
    createPosConnector: () => ({ id: 'medusa', listOrders, searchCustomers: vi.fn(), searchCustomersPage, emailReceipt,
      ...(connector.getOrders && { getOrders: connector.getOrders }), ...(connector.orderEdit && { orderEdit: connector.orderEdit }) }),
    authHeaders: () => ({ Authorization: 'Bearer t' }),
    // A test may stand in its own filter list; otherwise the real plugin-contract gate decides.
    storeOrderFilters: (capabilities?: ServerCapabilities) => connector.orderFilters ?? actual.storeOrderFilters(capabilities),
  };
});
vi.mock('../lib/session-context', () => ({ useSession: () => sessionState }));
vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: vi.fn(() => true) }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(), useOutboxOrders: vi.fn(() => null) }));
vi.mock('expo-linking', () => ({ openURL: vi.fn().mockResolvedValue(true) }));
vi.mock('react-native', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-native')>();
  return { ...actual, View: (props: ComponentProps<typeof actual.View>) =>
    <actual.View {...props} dataSet={{ class: props.className ?? '', ...props.dataSet }} /> };
});
// react-native-web drops className without NativeWind, so TableHead and TableCell echo it as data-class for the width check.
vi.mock('@tallyui/components', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tallyui/components')>();
  const { forwardRef } = await import('react');
  const echo = (Actual: typeof actual.TableCell) =>
    forwardRef<never, Parameters<typeof Actual>[0]>((props, ref) => <Actual ref={ref} {...props} dataSet={{ class: props.className ?? '' }} />);
  return { ...actual, TableHead: echo(actual.TableHead), TableCell: echo(actual.TableCell) };
});

const writeContext = { connectorId: 'medusa', baseUrl: 'https://store.test', headers: { Authorization: 'Bearer t' } };
const context = { ...writeContext, fetch: expect.any(Function) };

function sale(name: string, syncStatus: PosOrder['syncStatus'], createdAt = '2026-11-24T11:00:00.000Z'): PosOrder {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: name, variantId: name, name, unitPrice: { amount: 1200, currency: 'EUR' } });
  builder.addPayment({ method: 'cash', amountMinor: 1200 });
  return { ...finalizeOrder(builder.getSnapshot()), syncStatus, createdAt };
}
function storeOrder(n: number, extra: Partial<StoreOrder> = {}): StoreOrder {
  return {
    id: `order_${n}`, reference: String(1000 + n), status: 'completed', placedAt: `2026-11-2${n % 4}T09:00:00.000Z`,
    currency: 'EUR', pricesIncludeTax: false, customer: { id: 'ada', name: 'Ada Lovelace' },
    lines: [{ id: `line_${n}`, name: 'Blue shirt', quantity: 1, subtotalMinor: 1500, subtotalTaxMinor: 0, totalMinor: 1500, taxMinor: 0 }],
    fees: [], shipping: [], coupons: [], taxLines: [], discountMinor: 0, discountTaxMinor: 0, taxMinor: 0, totalMinor: 1500,
    payments: [{ id: `pay_${n}`, method: 'Card reader', amountMinor: 1500 }], refunds: [], ...extra,
  };
}
const page = (orders: StoreOrder[], extra: Partial<StoreOrderPage> = {}): StoreOrderPage => ({ orders, hasMore: false, ...extra });
// The billing read goes to Medusa's /admin/orders through fetch, stubbed for every test so none reaches a network.
const billingFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const billingAnswer = (orders: unknown[], status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => ({ orders }) }) as unknown as Response;
const address = (id: string, street: string, billing_address: unknown = { address_1: street, city: 'Copenhagen', country_code: 'dk' }) =>
  ({ id, billing_address });
// Holds each billing read until the test answers it, in the order they were sent.
function holdBilling() {
  const reads: ((answer: Response) => void)[] = [];
  billingFetch.mockImplementation(() => new Promise((resolve) => { reads.push(resolve); }));
  return reads;
}
function withSales(...recent: PosOrder[]) {
  vi.mocked(useOutboxContext).mockReturnValue({
    orders: null, state: { pending: 0, sending: false }, recent, savesInFlight: 0, stuckCommandIds: [],
    record: vi.fn().mockResolvedValue(undefined), flush: vi.fn().mockResolvedValue(undefined),
    requeue: vi.fn().mockResolvedValue(0), discard: vi.fn(), markAttentionHandled: vi.fn().mockResolvedValue(true), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn().mockResolvedValue(false),
  });
}
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
async function mount() {
  const view = render(<><OrdersScreen /><PortalHost /></>);
  await settle();
  return view;
}
const cell = (key: string, name: string) => screen.getByTestId(`orders-row-${key}-${name}`).textContent;
const openButtons = () => within(screen.getByTestId('orders-table')).getAllByRole('button', { name: /^Open order / })
  .map((button) => button.getAttribute('aria-label'));

type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
function classes(node: Element) {
  const key = Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!;
  const host = (node as unknown as Record<string, Fiber>)[key];
  for (let fiber = host.return; fiber && typeof fiber.type !== 'string'; fiber = fiber.return) {
    if (fiber.memoizedProps?.className) return fiber.memoizedProps.className.split(/\s+/);
  }
  return [];
}

beforeEach(() => {
  // These are the table's tests; below 600 px Orders draws phone rows (orders-screen.test.tsx).
  setWindowWidth(1024, 768);
  vi.useFakeTimers();
  vi.mocked(useNetworkOnline).mockReturnValue(true);
  listOrders.mockReset().mockResolvedValue(page([]));
  searchCustomersPage.mockReset().mockResolvedValue({ customers: [] });
  billingFetch.mockReset().mockImplementation(async () => billingAnswer([]));
  vi.stubGlobal('fetch', billingFetch);
  connector.orderFilters = null;
  connector.getOrders = null;
  connector.orderEdit = null;
  sessionState.session = { baseUrl: 'https://store.test', email: 'admin@store.test', token: 't' };
  withSales();
  // This till's device id, the one its sales carry (getDeviceId reads it from here); no till name saved.
  const data = new Map<string, string>([[REGISTER_ID_KEY, 'till-a']]);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
});
afterEach(() => { cleanup(); withdrawCatalogue('sale'); vi.useRealTimers(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

describe('Orders Customer pill search', () => {
  const grace = { id: 'cus_grace', name: 'Grace Hopper' };
  const typeQuery = (text: string) => fireEvent.change(screen.getByTestId('order-filter-customer-search'), { target: { value: text } });
  const debounce = () => act(async () => { await vi.advanceTimersByTimeAsync(250); });
  const rows = () => within(screen.getByTestId('order-filter-customer-list')).getAllByRole('option')
    .map(row => row.getAttribute('data-testid')!.replace('order-filter-customer-', ''));
  // The list has a customer from the orders, so nothing is read before a search or a scroll.
  beforeEach(() => { listOrders.mockResolvedValue(page([storeOrder(1)])); });
  async function openPill() {
    connector.orderFilters = ['customerId'];
    const view = await mount();
    fireEvent.click(screen.getByTestId('order-filter-customer'));
    return view;
  }

  it('searches store customers and keeps the selected name on the chip', async () => {
    searchCustomersPage.mockResolvedValue({ customers: [grace] });
    await openPill();
    typeQuery('grace');
    expect(searchCustomersPage).not.toHaveBeenCalled();
    await debounce();
    expect(searchCustomersPage).toHaveBeenCalledExactlyOnceWith(context, 'grace', { limit: 20, page: 1 });
    const option = screen.getByTestId('order-filter-customer-cus_grace');
    expect(option.textContent).toContain('Grace Hopper');
    fireEvent.click(option);
    await settle();
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 1, perPage: 25, customerId: 'cus_grace' });
    expect(screen.getByTestId('order-filter-customer').textContent).toContain('Grace Hopper');
  });

  it('keeps the last matches through the debounce and search until the next answer replaces them', async () => {
    let finish!: () => void;
    const other = { id: 'cus_murray', name: 'Grace Murray' };
    searchCustomersPage.mockResolvedValueOnce({ customers: [grace] })
      .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ customers: [other] }); }));
    await openPill();
    typeQuery('gra');
    await debounce();
    expect(screen.getByTestId('order-filter-customer-cus_grace').textContent).toContain('Grace Hopper');
    typeQuery('grace');
    expect(screen.getByTestId('order-filter-customer-cus_grace').textContent).toContain('Grace Hopper');
    await debounce();
    expect(screen.getByTestId('order-filter-customer-cus_grace').textContent).toContain('Grace Hopper');
    await act(async () => finish());
    expect(screen.queryByTestId('order-filter-customer-cus_grace')).toBeNull();
    expect(screen.getByTestId('order-filter-customer-cus_murray').textContent).toContain('Grace Murray');
  });

  it.each(['returns no matches', 'fails'])('drops the last matches when the next search %s', async (outcome) => {
    searchCustomersPage.mockResolvedValueOnce({ customers: [grace] });
    if (outcome === 'fails') searchCustomersPage.mockRejectedValueOnce(new Error('Search failed'));
    else searchCustomersPage.mockResolvedValueOnce({ customers: [] });
    await openPill();
    typeQuery('gra');
    await debounce();
    typeQuery('grace');
    expect(screen.getByTestId('order-filter-customer-cus_grace').textContent).toContain('Grace Hopper');
    await debounce();
    expect(screen.queryByTestId('order-filter-customer-cus_grace')).toBeNull();
  });

  it('drops the last matches when the search text is cleared', async () => {
    searchCustomersPage.mockResolvedValueOnce({ customers: [grace] });
    await openPill();
    typeQuery('gra');
    await debounce();
    expect(screen.getByTestId('order-filter-customer-cus_grace').textContent).toContain('Grace Hopper');
    typeQuery('');
    expect(screen.queryByTestId('order-filter-customer-cus_grace')).toBeNull();
    typeQuery('grace');
    expect(screen.queryByTestId('order-filter-customer-cus_grace')).toBeNull();
  });

  it('keeps the current answer when an older search finishes last', async () => {
    let finish!: () => void;
    searchCustomersPage.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ customers: [] }); }))
      .mockResolvedValueOnce({ customers: [grace] });
    await openPill();
    typeQuery('ada');
    await debounce();
    typeQuery('grace');
    await debounce();
    await act(async () => finish());
    expect(screen.getByTestId('order-filter-customer-cus_grace').textContent).toContain('Grace Hopper');
  });

  it('keeps matching loaded customers without a message when the search fails', async () => {
    listOrders.mockResolvedValue(page([storeOrder(1)]));
    searchCustomersPage.mockRejectedValue(new Error('Search failed'));
    await openPill();
    typeQuery('ada');
    await debounce();
    expect(searchCustomersPage).toHaveBeenCalledOnce();
    expect(screen.getByTestId('order-filter-customer-ada').textContent).toContain('Ada Lovelace');
    expect(screen.queryByText('Search failed')).toBeNull();
  });

  it('reports an unauthorized search', async () => {
    searchCustomersPage.mockRejectedValue(new ConnectorUnauthorizedError('unauthorized', 401));
    await openPill();
    typeQuery('grace');
    await debounce();
    expect(sessionState.reportUnauthorized).toHaveBeenCalledExactlyOnceWith();
  });

  it('filters locally without searching the store while offline', async () => {
    vi.mocked(useNetworkOnline).mockReturnValue(false);
    const customer = { id: 'ada', name: 'Ada Lovelace', email: 'ada@example.test' };
    listOrders.mockResolvedValue(page([storeOrder(1, { customer })]));
    await openPill();
    for (const query of ['lovelace ada', customer.email]) {
      typeQuery(query);
      await debounce();
      expect(screen.getByTestId('order-filter-customer-ada').textContent).toContain('Ada Lovelace');
    }
    typeQuery('grace');
    await debounce();
    expect(screen.queryByTestId('order-filter-customer-ada')).toBeNull();
    expect(searchCustomersPage).not.toHaveBeenCalled();
  });

  it('searches once after the network returns for words typed offline', async () => {
    vi.mocked(useNetworkOnline).mockReturnValue(false);
    listOrders.mockResolvedValue(page([storeOrder(1)]));
    const view = await openPill();
    typeQuery('lovelace ada');
    await debounce();
    expect(searchCustomersPage).not.toHaveBeenCalled();
    vi.mocked(useNetworkOnline).mockReturnValue(true);
    view.rerender(<><OrdersScreen /><PortalHost /></>);
    await act(async () => { await vi.advanceTimersByTimeAsync(249); });
    expect(searchCustomersPage).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(searchCustomersPage).toHaveBeenCalledExactlyOnceWith(context, 'lovelace ada', { limit: 20, page: 1 });
  });

  it('tells two customers with one name apart by their emails', async () => {
    searchCustomersPage.mockResolvedValue({ customers: ['a', 'b'].map(id => ({ id, name: 'Anna Smith', email: `${id}@example.test` })) });
    await openPill();
    typeQuery('anna');
    await debounce();
    expect(rows()).toEqual(['a', 'b']);
    for (const id of ['a', 'b']) expect(screen.getByTestId(`order-filter-customer-${id}`).textContent).toBe(`Anna Smith${id}@example.test`);
  });

  describe('scrolled to the end', () => {
    const people = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ({ id: `c${from + i}`, name: `Person ${from + i}` }));
    const ids = (from: number, to: number) => people(from, to).map(({ id }) => id);
    // As TallyUI's list reports it: React Native Web reads the sizes from the element.
    async function reachEnd() {
      const list = screen.getByTestId('order-filter-customer-list');
      Object.defineProperties(list, { offsetHeight: { value: 300, configurable: true }, scrollHeight: { value: 900, configurable: true } });
      fireEvent.scroll(list, { target: { scrollTop: 600 } });
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    }
    let answer!: { resolve: (page: { customers: { id: string; name: string }[] }) => void; reject: (error: Error) => void };
    const hold = () => new Promise((resolve, reject) => { answer = { resolve, reject }; });
    const asked = () => searchCustomersPage.mock.calls.map(([, text, { page: number }]) => [text, number]);

    it('asks for page 2 once, lists both pages without repeats and stops at a short page', async () => {
      searchCustomersPage.mockResolvedValueOnce({ customers: people(1, 20) }).mockImplementationOnce(hold)
        .mockResolvedValueOnce({ customers: people(40, 41) });
      await openPill();
      typeQuery('person');
      await reachEnd();
      expect(searchCustomersPage).not.toHaveBeenCalled();
      await debounce();
      await reachEnd();
      await reachEnd();
      expect(asked()).toEqual([['person', 1], ['person', 2]]);
      await act(async () => answer.resolve({ customers: people(20, 39) }));
      expect(rows()).toEqual(ids(1, 39));
      await reachEnd();
      await reachEnd();
      expect(asked().slice(2)).toEqual([['person', 3]]);
      expect(rows()).toEqual(ids(1, 41));
      fireEvent.click(screen.getByTestId('order-filter-customer-c41'));
      await settle();
      expect(screen.getByTestId('order-filter-customer').textContent).toContain('Person 41');
    });

    it('drops a page 2 that arrives after the text changed', async () => {
      searchCustomersPage.mockResolvedValueOnce({ customers: people(1, 20) }).mockImplementationOnce(hold)
        .mockResolvedValueOnce({ customers: [grace] });
      await openPill();
      typeQuery('person');
      await debounce();
      await reachEnd();
      typeQuery('grace');
      await act(async () => answer.resolve({ customers: people(21, 40) }));
      await reachEnd();
      expect(rows()).toEqual(ids(1, 20));
      await debounce();
      expect(rows()).toEqual(['cus_grace']);
      expect(asked()).toEqual([['person', 1], ['person', 2], ['grace', 1]]);
    });

    it('drops the scrolled pages when the text changes', async () => {
      searchCustomersPage.mockResolvedValueOnce({ customers: people(1, 20) }).mockResolvedValueOnce({ customers: people(21, 25) })
        .mockResolvedValueOnce({ customers: [grace] });
      await openPill();
      typeQuery('person');
      await debounce();
      await reachEnd();
      expect(rows()).toEqual(ids(1, 25));
      typeQuery('grace');
      await debounce();
      expect(rows()).toEqual(['cus_grace']);
    });

    it('keeps the rows when page 2 fails and asks for it again; unauthorized signs out', async () => {
      searchCustomersPage.mockResolvedValueOnce({ customers: people(1, 20) }).mockImplementation(hold);
      await openPill();
      typeQuery('person');
      await debounce();
      await reachEnd();
      await act(async () => answer.reject(new Error('Search failed')));
      expect(rows()).toEqual(ids(1, 20));
      expect(sessionState.reportUnauthorized).not.toHaveBeenCalled();
      await reachEnd();
      await act(async () => answer.reject(new ConnectorUnauthorizedError('unauthorized', 401)));
      expect(rows()).toEqual(ids(1, 20));
      expect(asked()).toEqual([['person', 1], ['person', 2], ['person', 2]]);
      expect(sessionState.reportUnauthorized).toHaveBeenCalledExactlyOnceWith();
    });

    it("lists the store's total after the loaded orders' customers with an empty field, and asks nothing offline", async () => {
      listOrders.mockResolvedValue(page([storeOrder(1)]));
      searchCustomersPage.mockResolvedValueOnce({ customers: [...people(1, 19), { id: 'ada', name: 'Ada' }], total: 40 })
        .mockResolvedValueOnce({ customers: people(20, 39), total: 40 });
      const view = await openPill();
      expect(searchCustomersPage).not.toHaveBeenCalled();
      await reachEnd();
      // One scroll reports the end at its start and at its stop, so it reads both pages; the total stops a third.
      await reachEnd();
      expect(rows()).toEqual(['ada', ...ids(1, 39)]);
      expect(asked()).toEqual([['', 1], ['', 2]]);
      vi.mocked(useNetworkOnline).mockReturnValue(false);
      view.rerender(<><OrdersScreen /><PortalHost /></>);
      expect(rows()).toEqual(['ada']);
      await reachEnd();
      expect(searchCustomersPage).toHaveBeenCalledTimes(2);
    });
  });

  describe('with no customer in the orders', () => {
    const people = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ({ id: `c${from + i}`, name: `Person ${from + i}` }));
    const ids = (from: number, to: number) => people(from, to).map(({ id }) => id);
    const asked = () => searchCustomersPage.mock.calls.map(([, text, { page: number }]) => [text, number]);
    const again = async (view: ReturnType<typeof render>, online = true) => {
      vi.mocked(useNetworkOnline).mockReturnValue(online);
      view.rerender(<><OrdersScreen /><PortalHost /></>);
      await settle();
    };
    beforeEach(() => { listOrders.mockResolvedValue(page([storeOrder(1, { customer: null })])); });

    it('reads the first page once the orders answered, and the scroll goes on with page 2', async () => {
      let answer!: (orders: StoreOrderPage) => void;
      listOrders.mockReturnValue(new Promise(resolve => { answer = resolve; }));
      searchCustomersPage.mockResolvedValueOnce({ customers: people(1, 20) }).mockResolvedValueOnce({ customers: people(21, 22) });
      const view = await openPill();
      expect(searchCustomersPage).not.toHaveBeenCalled();
      await act(async () => answer(page([])));
      await settle();
      expect(rows()).toEqual(ids(1, 20));
      await again(view);
      expect(searchCustomersPage).toHaveBeenCalledExactlyOnceWith(context, '', { limit: 20, page: 1 });
      const list = screen.getByTestId('order-filter-customer-list');
      Object.defineProperties(list, { offsetHeight: { value: 300 }, scrollHeight: { value: 900 } });
      fireEvent.scroll(list, { target: { scrollTop: 600 } });
      await settle();
      expect(rows()).toEqual(ids(1, 22));
      expect(asked()).toEqual([['', 1], ['', 2]]);
    });

    it('reads after a failed orders read, not after a refused one', async () => {
      listOrders.mockRejectedValue(new Error('Down'));
      (await openPill()).unmount();
      expect(asked()).toEqual([['', 1]]);
      listOrders.mockRejectedValue(new ConnectorUnauthorizedError('unauthorized', 401));
      await mount();
      expect(searchCustomersPage).toHaveBeenCalledOnce();
    });

    it("waits for the next sign-in's orders after a refused one", async () => {
      let answer!: (orders: StoreOrderPage) => void;
      listOrders.mockResolvedValueOnce(page([])).mockRejectedValueOnce(new ConnectorUnauthorizedError('unauthorized', 401))
        .mockReturnValue(new Promise(resolve => { answer = resolve; }));
      const view = await mount();
      expect(asked()).toEqual([['', 1]]);
      fireEvent.click(screen.getByTestId('orders-refresh'));
      await settle();
      sessionState.session = { ...sessionState.session!, token: 'u' };
      await again(view);
      expect(asked()).toEqual([['', 1]]);
      await act(async () => answer(page([])));
      await settle();
      expect(asked()).toEqual([['', 1], ['', 1]]);
    });

    it('does not ask again after an empty answer', async () => {
      const view = await openPill();
      typeQuery('ada');
      await debounce();
      typeQuery('');
      await again(view, false);
      await again(view);
      expect(asked()).toEqual([['', 1], ['ada', 1]]);
    });

    it('asks again after a failure only for a search, and reads the page when the text is cleared', async () => {
      searchCustomersPage.mockRejectedValueOnce(new ConnectorUnauthorizedError('unauthorized', 401)).mockResolvedValue({ customers: [grace] });
      const view = await openPill();
      await again(view);
      expect(asked()).toEqual([['', 1]]);
      expect(sessionState.reportUnauthorized).toHaveBeenCalledExactlyOnceWith();
      typeQuery('grace');
      await debounce();
      expect(rows()).toEqual(['cus_grace']);
      typeQuery('');
      await settle();
      expect(rows()).toEqual(['cus_grace']);
      expect(asked()).toEqual([['', 1], ['grace', 1], ['', 1]]);
    });

    // The orders read again can name a customer and then none.
    const store = { searchCustomersPage } as never;
    const hook = (noCustomers: boolean) => renderHook(({ none }) => useOrderCustomerSearch(store, context, true, true, noSignOut, none),
      { initialProps: { none: noCustomers } });
    const noSignOut = () => {};

    it('does not repeat a failed read when the orders name nobody once more', async () => {
      searchCustomersPage.mockRejectedValue(new Error('Down'));
      const { rerender } = hook(true);
      await settle();
      for (const none of [false, true]) { rerender({ none }); await settle(); }
      expect(asked()).toEqual([['', 1]]);
    });

    it('reads no second page by itself when the list read the first', async () => {
      searchCustomersPage.mockResolvedValue({ customers: people(1, 20) });
      const { result, rerender } = hook(false);
      await act(async () => result.current.onEndReached?.());
      rerender({ none: true });
      await settle();
      expect(asked()).toEqual([['', 1]]);
    });

    it('reads nothing offline and once when the connection is back', async () => {
      vi.mocked(useNetworkOnline).mockReturnValue(false);
      searchCustomersPage.mockResolvedValue({ customers: [grace] });
      const view = await openPill();
      expect(searchCustomersPage).not.toHaveBeenCalled();
      await again(view);
      expect(asked()).toEqual([['', 1]]);
      expect(rows()).toEqual(['cus_grace']);
    });

    it('reads nothing by itself for a picked customer without orders', async () => {
      searchCustomersPage.mockResolvedValue({ customers: [grace] });
      const view = await openPill();
      fireEvent.click(screen.getByTestId('order-filter-customer-cus_grace'));
      await settle();
      expect(listOrders.mock.lastCall![1]).toMatchObject({ customerId: 'cus_grace' });
      await again(view, false);
      await again(view);
      expect(asked()).toEqual([['', 1]]);
    });

    it("lists Guest first and reads one first page with TallyUI's own fill, also after a search is cleared", async () => {
      const seen = new Set<Element>();
      let report!: (entries: { target: Element }[]) => void;
      vi.stubGlobal('ResizeObserver', class {
        constructor(notify: typeof report) { report = notify; }
        observe(target: Element) { if (target.closest('[data-testid="order-filter-customer-list"]')) seen.add(target); }
        unobserve(target: Element) { seen.delete(target); }
      });
      // One row in a 300 px list: it never scrolls, so the list itself reports its end.
      const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
        return this.dataset.testid === 'order-filter-customer-list' ? 300 : 44;
      });
      const fill = async () => { await act(async () => { report([...seen].map(target => ({ target }))); await vi.advanceTimersByTimeAsync(0); }); };
      sessionState.session = { ...sessionState.session!, capabilities: { orderCreate: 1, pluginContract: 34 } };
      searchCustomersPage.mockResolvedValue({ customers: [grace] });
      await openPill();
      expect(rows()).toEqual(['guest']);
      expect(searchCustomersPage).not.toHaveBeenCalled();
      await fill();
      await fill();
      expect(rows()).toEqual(['guest', 'cus_grace']);
      expect(asked()).toEqual([['', 1]]);
      typeQuery('grace');
      await debounce();
      await fill();
      expect(rows()).toEqual(['cus_grace']);
      typeQuery('');
      // Asked before the list reports anything: back to Guest alone it may report nothing.
      expect(asked()).toEqual([['', 1], ['grace', 1], ['', 1]]);
      // The end reported while that read is on its way asks nothing more.
      fireEvent.scroll(screen.getByTestId('order-filter-customer-list'));
      await fill();
      expect(rows()).toEqual(['guest', 'cus_grace']);
      expect(asked()).toEqual([['', 1], ['grace', 1], ['', 1]]);
      height.mockRestore();
    });
  });

  it('reads no customers on opening Orders while its orders name one', async () => {
    connector.orderFilters = ['customerId'];
    await mount();
    expect(searchCustomersPage).not.toHaveBeenCalled();
  });
});

describe('Orders footer and Offline mark (AUDIT 18)', () => {
  const orders = Array.from({ length: 40 }, (_, index) => storeOrder(40 - index));
  const firstPage = page(orders.slice(0, 25), { hasMore: true, total: 40 });

  it("the count and ⟳ sit in a footer outside the list; Load more stays at the list's end", async () => {
    listOrders.mockResolvedValue(firstPage);
    await mount();
    const footer = screen.getByTestId('orders-footer');
    const scroll = screen.getByTestId('orders-scroll');
    expect(within(footer).getByTestId('orders-count').textContent).toBe('Showing 25 of 40');
    expect(within(footer).getByTestId('orders-refresh')).toBeTruthy();
    expect(scroll.contains(footer)).toBe(false);
    expect(within(scroll).getByTestId('orders-load-more')).toBeTruthy();
    expect(within(footer).queryByTestId('orders-load-more')).toBeNull();
  });

  it('groups a large order total using the device locale', async () => {
    listOrders.mockResolvedValue(page([storeOrder(1)], { hasMore: true, total: 106813 }));
    await mount();
    const expected = (106813).toLocaleString();
    expect(expected).not.toBe('106813');
    expect(screen.getByTestId('orders-count').textContent).toBe(`Showing 1 of ${expected}`);
  });

  it('a page without a total keeps Sync in the footer without a count', async () => {
    listOrders.mockResolvedValue(page([]));
    await mount();
    const footer = screen.getByTestId('orders-footer');
    const refresh = within(footer).getByTestId('orders-refresh');
    expect(screen.queryByTestId('orders-count')).toBeNull();
    listOrders.mockClear();
    fireEvent.contextMenu(refresh);
    fireEvent.click(screen.getByTestId('orders-sync-now'));
    await settle();
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 1, perPage: 25 });
  });

  it('shows no footer while the first store read is pending', async () => {
    listOrders.mockReturnValueOnce(new Promise(() => {}));
    await mount();
    expect(screen.getByTestId('orders-loading')).toBeTruthy();
    expect(screen.queryByTestId('orders-footer')).toBeNull();
  });

  it('keeps the store count through searches and replaces it when the search clears', async () => {
    listOrders.mockResolvedValueOnce(firstPage).mockResolvedValueOnce(page([], { total: 0 }))
      .mockResolvedValueOnce(page([storeOrder(1)], { total: 1 }))
      .mockResolvedValueOnce(page(orders.slice(0, 25), { hasMore: true, total: 39 }));
    await mount();
    const search = screen.getByTestId('orders-search');
    fireEvent.change(search, { target: { value: 'nobody' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(screen.getByTestId('orders-count').textContent).toBe('Showing 0 of 40');
    fireEvent.change(search, { target: { value: '1001' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(screen.getByTestId('orders-count').textContent).toBe('Showing 1 of 40');
    fireEvent.change(search, { target: { value: '' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(screen.getByTestId('orders-count').textContent).toBe('Showing 25 of 39');
    expect(listOrders).toHaveBeenCalledTimes(4);
  });

  it('keeps the store count for a status filter and uses the match count when opened already filtered', async () => {
    listOrders.mockResolvedValueOnce(firstPage).mockResolvedValueOnce(page([], { total: 0 }))
      .mockResolvedValue(page([storeOrder(1, { status: 'pending' })], { total: 1 }));
    const view = await mount();
    fireEvent.click(screen.getByTestId('order-filter-status'));
    fireEvent.click(screen.getByTestId('order-filter-status-pending'));
    await settle();
    expect(screen.getByTestId('orders-count').textContent).toBe('Showing 0 of 40');
    fireEvent.click(screen.getByTestId('orders-refresh'));
    await settle();
    expect(screen.getByTestId('orders-count').textContent).toBe('Showing 1 of 40');
    expect(listOrders).toHaveBeenCalledTimes(3);

    view.unmount();
    await mount();
    expect(listOrders).toHaveBeenCalledTimes(4);
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 1, perPage: 25, status: 'pending' });
    expect(screen.getByTestId('orders-count').textContent).toBe('Showing 1 of 1');
  });

  it('respects a larger or missing search total and forgets the store count on a new token', async () => {
    listOrders.mockResolvedValueOnce(firstPage).mockResolvedValueOnce(page(orders.slice(0, 25), { hasMore: true, total: 41 }))
      .mockResolvedValueOnce(page([])).mockResolvedValueOnce(page([], { total: 0 }));
    const view = await mount();
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'ada' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(screen.getByTestId('orders-count').textContent).toBe('Showing 25 of 41');
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'nobody' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(screen.queryByTestId('orders-count')).toBeNull();
    sessionState.session = { ...sessionState.session!, token: 'u' };
    view.rerender(<><OrdersScreen /><PortalHost /></>);
    await settle();
    expect(screen.getByTestId('orders-count').textContent).toBe('Showing 0 of 0');
    expect(listOrders).toHaveBeenCalledTimes(4);
  });

  it('⟳ reads page 1 again', async () => {
    listOrders.mockResolvedValueOnce(firstPage).mockResolvedValueOnce(page(orders.slice(25), { total: 40 })).mockResolvedValueOnce(firstPage);
    await mount();
    fireEvent.click(screen.getByTestId('orders-load-more'));
    await settle();
    expect(screen.getByTestId('orders-count').textContent).toBe('Showing 40 of 40');
    fireEvent.click(screen.getByTestId('orders-refresh'));
    await settle();
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 1, perPage: 25 });
    expect(screen.getByTestId('orders-count').textContent).toBe('Showing 25 of 40');
  });

  it('Sync in the footer menu reads again', async () => {
    listOrders.mockResolvedValue(page([], { total: 0 }));
    await mount();
    listOrders.mockClear();
    fireEvent.contextMenu(screen.getByTestId('orders-refresh'));
    fireEvent.click(screen.getByTestId('orders-sync-now'));
    await settle();
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 1, perPage: 25 });
  });

  it.each([true, false])('Clear and Refresh rereads the unfiltered first page (filters active: %s)', async (active) => {
    listOrders.mockResolvedValue(page([], { total: 0 }));
    await mount();
    const search = screen.getByTestId<HTMLInputElement>('orders-search');
    if (active) {
      fireEvent.change(search, { target: { value: 'ada' } });
      fireEvent.click(screen.getByTestId('order-filter-status'));
      fireEvent.click(screen.getByTestId('order-filter-status-pending'));
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(listOrders).toHaveBeenLastCalledWith(context, { page: 1, perPage: 25, search: 'ada', status: 'pending' });
    }
    const reads = listOrders.mock.calls.length;
    fireEvent.contextMenu(screen.getByTestId('orders-refresh'));
    fireEvent.click(screen.getByTestId('orders-clear-refresh'));
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(search.value).toBe('');
    expect(screen.getByTestId('order-filter-status').textContent).toContain('Status');
    expect(listOrders.mock.calls.length).toBeGreaterThan(reads);
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 1, perPage: 25 });
  });

  it('⟳ is disabled while a read is out', async () => {
    listOrders.mockResolvedValueOnce(firstPage);
    await mount();
    let finish!: (answer: StoreOrderPage) => void;
    listOrders.mockImplementationOnce(() => new Promise<StoreOrderPage>((resolve) => { finish = resolve; }));
    fireEvent.click(screen.getByTestId('orders-refresh'));
    await settle();
    expect(screen.getByTestId('orders-refresh').getAttribute('aria-disabled')).toBe('true');
    finish(firstPage);
    await settle();
    expect(screen.getByTestId('orders-refresh').getAttribute('aria-disabled')).not.toBe('true');
  });

  it('offline, the amber Offline mark sits before the search', async () => {
    vi.mocked(useNetworkOnline).mockReturnValue(false);
    await mount();
    const mark = screen.getByTestId('orders-offline');
    expect(mark.textContent).toBe(ORDERS_OFFLINE_MARK);
    expect(mark.compareDocumentPosition(screen.getByTestId('orders-search')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('online, there is no Offline mark', async () => {
    await mount();
    expect(screen.queryByTestId('orders-offline')).toBeNull();
  });

  it('a failed store read shows no footer', async () => {
    listOrders.mockRejectedValue(new CustomerServiceError('network', 'offline'));
    await mount();
    expect(screen.queryByTestId('orders-footer')).toBeNull();
    expect(screen.queryByTestId('orders-refresh')).toBeNull();
    expect(screen.getByTestId('orders-retry')).toBeTruthy();
  });
});

describe('Orders Register chips', () => {
  const capabilities = { orderCreate: 1, pluginContract: 3 };
  const other = { id: 'order_1', metadata: { tally_register_id: 'device-123456' } };
  beforeEach(() => {
    sessionState.session = { ...sessionState.session!, capabilities };
    saveOrderColumns(localStorage, context.baseUrl, { ...DEFAULT_ORDER_COLUMNS, register: true });
    listOrders.mockResolvedValue(page([storeOrder(1)]));
    billingFetch.mockResolvedValue(billingAnswer([other]));
  });

  it('R1: filters by the full register id without opening the store order', async () => {
    await mount();
    const chip = screen.getByTestId('orders-row-order_1-register-chip');
    expect(classes(chip)).toEqual(expect.arrayContaining(['h-8', 'px-2.5']));
    expect(classes(within(chip).getByText('Till 123456'))).toContain('text-sm');
    expect(chip.textContent).toBe('Till 123456');
    expect(chip.getAttribute('aria-label')).toBe('Filter orders by Till 123456');
    fireEvent.click(chip);
    await settle();
    expect(listOrders).toHaveBeenLastCalledWith({ ...context, capabilities }, { page: 1, perPage: 25, registerId: 'device-123456' });
    expect(screen.getByTestId('order-filter-register').textContent).toBe('Till 123456');
    expect(screen.queryByTestId('store-order-detail-sheet')).toBeNull();
  });

  it("R2: this till's unsent sale selects its name and keeps the store order's till in the menu", async () => {
    saveTillName(localStorage, context.baseUrl, 'Front counter');
    const mine = { ...sale('Red hat', 'pending'), registerId: 'till-a' };
    withSales(mine);
    await mount();
    fireEvent.click(screen.getByTestId(`orders-row-${mine.id}-register-chip`));
    await settle();
    expect(listOrders).toHaveBeenLastCalledWith({ ...context, capabilities }, { page: 1, perPage: 25, registerId: 'till-a' });
    expect(screen.queryByTestId('order-detail-sheet')).toBeNull();
    expect(screen.getByTestId('order-filter-register').textContent).toBe('Front counter');
    fireEvent.click(screen.getByTestId('order-filter-register'));
    expect(within(screen.getByTestId('order-filter-register-menu')).getAllByTestId(/^order-filter-register-/)
      .map(item => item.textContent)).toEqual(['Front counter', 'Till 123456']);
  });

  it('lists both other tills with the Register column off and keeps them after filtering', async () => {
    saveOrderColumns(localStorage, context.baseUrl, { ...DEFAULT_ORDER_COLUMNS, register: false });
    const second = { id: 'order_2', metadata: { tally_register_id: 'device-098765' } };
    listOrders.mockResolvedValue(page([storeOrder(1), storeOrder(2)]));
    billingFetch.mockResolvedValue(billingAnswer([other, second]));
    await mount();
    expect(screen.queryByTestId('orders-row-order_1-register-chip')).toBeNull();
    fireEvent.click(screen.getByTestId('order-filter-register'));
    expect(within(screen.getByTestId('order-filter-register-menu')).getAllByTestId(/^order-filter-register-/)
      .map(item => item.textContent)).toEqual(['This till', 'Till 123456', 'Till 098765']);
    listOrders.mockResolvedValue(page([storeOrder(2)]));
    billingFetch.mockResolvedValue(billingAnswer([second]));
    fireEvent.click(screen.getByTestId('order-filter-register-device-098765'));
    await settle();
    expect(listOrders).toHaveBeenLastCalledWith({ ...context, capabilities }, { page: 1, perPage: 25, registerId: 'device-098765' });
    expect(openButtons()).toEqual(['Open order #1002']);
    fireEvent.click(screen.getByTestId('order-filter-register'));
    expect(within(screen.getByTestId('order-filter-register-menu')).getAllByTestId(/^order-filter-register-/)
      .map(item => item.textContent)).toEqual(['This till', 'Till 123456', 'Till 098765']);
  });

  it('R3: lists this till first, restores the other till on return and keeps it on clear', async () => {
    const view = await mount();
    fireEvent.click(screen.getByTestId('orders-row-order_1-register-chip'));
    await settle();
    fireEvent.click(screen.getByTestId('order-filter-register'));
    expect(within(screen.getByTestId('order-filter-register-menu')).getAllByTestId(/^order-filter-register-/)
      .map(item => item.textContent)).toEqual(['This till', 'Till 123456']);
    view.unmount();
    listOrders.mockClear().mockResolvedValue(page([]));
    await mount();
    expect(listOrders).toHaveBeenLastCalledWith({ ...context, capabilities }, { page: 1, perPage: 25, registerId: 'device-123456' });
    expect(screen.getByTestId('order-filter-register').textContent).toBe('Till 123456');
    fireEvent.click(screen.getByTestId('order-filter-register-remove'));
    await settle();
    fireEvent.click(screen.getByTestId('order-filter-register'));
    expect(within(screen.getByTestId('order-filter-register-menu')).getAllByTestId(/^order-filter-register-/)
      .map(item => item.textContent)).toEqual(['This till', 'Till 123456']);
  });

  describe("the store's till names", () => {
    const nameReads = () => billingFetch.mock.calls.filter(([url]) => url.endsWith('/tally/v1/register-names'));
    const answerNames = (answer: () => Response) => billingFetch.mockImplementation(async url =>
      url.endsWith('/tally/v1/register-names') ? answer() : billingAnswer([other]));
    const names = () => Response.json({ registers: [{ id: 'device-123456', name: 'Back counter' }] });
    const useContract = (pluginContract: number) => {
      sessionState.session = { ...sessionState.session!, capabilities: { orderCreate: 1, pluginContract } };
    };

    it('shows the name in the column and the filter, and reads again on return without losing it', async () => {
      useContract(42);
      answerNames(names);
      const view = await mount();
      expect(nameReads()).toHaveLength(1);
      expect(cell('order_1', 'register')).toBe('Back counter');
      fireEvent.click(screen.getByTestId('orders-row-order_1-register-chip'));
      await settle();
      expect(screen.getByTestId('order-filter-register').textContent).toBe('Back counter');
      expect(nameReads()).toHaveLength(1);
      view.unmount();
      answerNames(() => new Response(null, { status: 500 }));
      await mount();
      expect(nameReads()).toHaveLength(2);
      expect(screen.getByTestId('order-filter-register').textContent).toBe('Back counter');
    });

    it('makes no request on contract 41 and shows the short id', async () => {
      useContract(41);
      answerNames(names);
      await mount();
      expect(nameReads()).toHaveLength(0);
      expect(cell('order_1', 'register')).toBe('Till 123456');
    });

    it('waits for the connection', async () => {
      useContract(42);
      answerNames(names);
      vi.mocked(useNetworkOnline).mockReturnValue(false);
      await mount();
      expect(nameReads()).toHaveLength(0);
    });
  });

  it('R4: shows plain text while details load and when the order has no register', async () => {
    const reads = holdBilling();
    await mount();
    expect(cell('order_1', 'register')).toBe('');
    expect(screen.queryByTestId('orders-row-order_1-register-chip')).toBeNull();
    await act(async () => { reads[0]!(billingAnswer([{ id: 'order_1' }])); });
    await settle();
    expect(cell('order_1', 'register')).toBe('—');
    expect(screen.queryByTestId('orders-row-order_1-register-chip')).toBeNull();
  });

  it('R4: shows a plain register label without connector support', async () => {
    connector.orderFilters = ['status'];
    await mount();
    expect(cell('order_1', 'register')).toBe('Till 123456');
    expect(screen.queryByTestId('orders-row-order_1-register-chip')).toBeNull();
  });

  it('R5: keeps the selected status when filtering by register', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('orders-row-order_1-status-chip'));
    await settle();
    fireEvent.click(screen.getByTestId('orders-row-order_1-register-chip'));
    await settle();
    expect(listOrders).toHaveBeenLastCalledWith({ ...context, capabilities },
      { page: 1, perPage: 25, status: 'completed', registerId: 'device-123456' });
  });
});

describe('Orders lists the whole store (row 10)', () => {
  it('saves the tapped sort for this store and restores it on remount', async () => {
    listOrders.mockResolvedValue(page([storeOrder(1)]));
    const view = await mount();
    fireEvent.click(screen.getByTestId('orders-sort-total'));
    expect(JSON.parse(localStorage.getItem('medusapos.order-sort.' + context.baseUrl) ?? 'null')).toEqual({ field: 'total', dir: 'asc' });
    view.unmount();
    await mount();
    const head = screen.getByTestId('orders-sort-total');
    expect(head.textContent).toBe('Total');
    expect(within(head).getByTestId('orders-sort-total-asc')).toBeTruthy();
    expect(within(head).queryByTestId('orders-sort-total-desc')).toBeNull();
  });

  it('lists the store\'s orders in the store\'s order with their cells; a guest reads Guest, the cashier —', async () => {
    const newer = storeOrder(2, { status: 'requires_action' });
    const guest = storeOrder(1, { customer: null });
    listOrders.mockResolvedValue(page([newer, guest]));
    await mount();
    expect(listOrders).toHaveBeenCalledExactlyOnceWith(context, { page: 1, perPage: 25 });
    expect(openButtons()).toEqual(['Open order #1002', 'Open order #1001']);
    expect(cell('order_2', 'status')).toBe('On hold');
    // v2's Order column has no "#"; the row's label keeps it.
    expect(cell('order_2', 'number')).toBe('1002');
    expect(cell('order_2', 'customer')).toBe('Ada Lovelace');
    expect(cell('order_2', 'date')).toBe(formatOrderDate(newer.placedAt));
    expect(cell('order_2', 'cashier')).toBe('—');
    expect(cell('order_2', 'payment')).toBe('Card reader');
    expect(cell('order_2', 'total')).toBe(formatMoney({ amount: 1500, currency: 'EUR' }));
    expect(cell('order_1', 'customer')).toBe('Guest');
    expect(cell('order_1', 'status')).toBe('Completed');
  });

  it('shows Guest until the row read supplies the billing name', async () => {
    const reads = holdBilling();
    listOrders.mockResolvedValue(page([storeOrder(1, { customer: null })]));
    await mount();
    expect(cell('order_1', 'customer')).toBe('Guest');
    await act(async () => {
      reads[0]!(billingAnswer([{ id: 'order_1', billing_address: { first_name: 'Grace', last_name: 'Hopper' } }]));
    });
    await settle();
    expect(cell('order_1', 'customer')).toBe('Grace Hopper');
  });

  it('sorts guest orders by the billing names shown in Customer', async () => {
    listOrders.mockResolvedValue(page([storeOrder(2, { customer: null }), storeOrder(1, { customer: null })]));
    billingFetch.mockResolvedValue(billingAnswer([
      { id: 'order_2', billing_address: { first_name: 'Grace', last_name: 'Hopper' } },
      { id: 'order_1', billing_address: { first_name: 'Ada', last_name: 'Lovelace' } },
    ]));
    await mount();
    expect(cell('order_2', 'customer')).toBe('Grace Hopper');
    expect(cell('order_1', 'customer')).toBe('Ada Lovelace');
    expect(openButtons()).toEqual(['Open order #1002', 'Open order #1001']);
    fireEvent.click(screen.getByTestId('orders-sort-customer'));
    expect(openButtons()).toEqual(['Open order #1001', 'Open order #1002']);
  });

  it('a store order this till rang up is one row, the till\'s own', async () => {
    const mine = sale('Red hat', 'applied');
    withSales(mine);
    listOrders.mockResolvedValue(page([storeOrder(9, { clientOrderId: mine.id }), storeOrder(8)]));
    await mount();
    expect(screen.getAllByTestId(`orders-row-${mine.id}`)).toHaveLength(1);
    expect(screen.queryByTestId('orders-row-order_9')).toBeNull();
    expect(cell(mine.id, 'number')).toBe(orderReference(mine));
    expect(openButtons()).toEqual([`Open order ${orderReference(mine)}`, 'Open order #1008']);
  });

  it("P1 Created Via carries the POS badge on the till's own sale and another till's order, and is empty on a web order", async () => {
    const mine = sale('Red hat', 'applied');
    withSales(mine);
    const other = storeOrder(8, { clientOrderId: 'other-till-sale' });
    const web = storeOrder(7);
    listOrders.mockResolvedValue(page([storeOrder(9, { clientOrderId: mine.id }), other, web]));
    await mount();
    for (const id of [mine.id, other.id]) {
      const source = within(screen.getByTestId(`orders-row-${id}-createdVia`));
      expect(source.getByRole('img', { name: 'Made at the POS' })).toBe(source.getByTestId(`orders-row-${id}-pos`));
      expect(within(screen.getByTestId(`orders-row-${id}-date`)).queryByTestId(`orders-row-${id}-pos`)).toBeNull();
    }
    expect(screen.getByTestId(`orders-row-${web.id}-createdVia`).firstChild).toBeNull();
    expect(screen.queryByTestId(`orders-row-${web.id}-pos`)).toBeNull();
    expect([cell(mine.id, 'date'), cell(other.id, 'date'), cell(web.id, 'date')]).toStrictEqual([formatOrderDate(mine.createdAt), formatOrderDate(other.placedAt), formatOrderDate(web.placedAt)]);
  });

  it('pressing the POS badge shows POS Store without opening the order', async () => {
    listOrders.mockResolvedValue(page([storeOrder(2, { clientOrderId: 'other-till-sale' })]));
    await mount();
    const badge = screen.getByTestId('orders-row-order_2-pos');
    expect(badge.tabIndex).toBe(-1);
    fireEvent.click(badge);
    await settle();
    expect(cell('order_2', 'pos-text')).toBe('POS Store');
    expect(screen.queryByTestId('store-order-detail-sheet')).toBeNull();
  });

  it('keeps the POS badge when Date Created is hidden', async () => {
    const mine = sale('Red hat', 'pending');
    withSales(mine);
    saveOrderColumns(localStorage, context.baseUrl, { ...DEFAULT_ORDER_COLUMNS, date: false, createdVia: true });
    await mount();
    expect(screen.queryByTestId(`orders-row-${mine.id}-date`)).toBeNull();
    expect(screen.getByTestId(`orders-row-${mine.id}-pos`)).toBeTruthy();
  });

  it('hides all POS badges when Created Via is off', async () => {
    const mine = sale('Red hat', 'pending');
    withSales(mine);
    listOrders.mockResolvedValue(page([storeOrder(8, { clientOrderId: 'other-till-sale' })]));
    saveOrderColumns(localStorage, context.baseUrl, { ...DEFAULT_ORDER_COLUMNS, createdVia: false });
    await mount();
    expect(screen.getByTestId(`orders-row-${mine.id}-date`)).toBeTruthy();
    expect(within(screen.getByTestId('orders-table')).queryAllByTestId(/-pos$/)).toHaveLength(0);
  });

  it('P2 madeAtTill: a local row, a store row with clientOrderId, a store row without', () => {
    const mine = sale('Red hat', 'applied');
    expect(madeAtTill({ kind: 'local', key: mine.id, order: mine })).toBe(true);
    expect(madeAtTill({ kind: 'store', key: 'order_8', order: storeOrder(8, { clientOrderId: 'other-till-sale' }) })).toBe(true);
    expect(madeAtTill({ kind: 'store', key: 'order_7', order: storeOrder(7) })).toBe(false);
  });

  it('a sale not yet in the store is above the store\'s orders, and its arrival reads page 1 again', async () => {
    const pending = sale('Red hat', 'pending');
    withSales(pending);
    listOrders.mockResolvedValue(page([storeOrder(1)]));
    const view = await mount();
    expect(openButtons()).toEqual([`Open order ${orderReference(pending)}`, 'Open order #1001']);
    expect(cell(pending.id, 'status')).toBe('Pending');
    const applied = { ...pending, syncStatus: 'applied' as const };
    withSales(applied);
    listOrders.mockResolvedValue(page([storeOrder(2, { clientOrderId: pending.id }), storeOrder(1)]));
    view.rerender(<><OrdersScreen /><PortalHost /></>);
    await settle();
    expect(listOrders).toHaveBeenCalledTimes(2);
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 1, perPage: 25 });
    expect(openButtons()).toEqual([`Open order ${orderReference(applied)}`, 'Open order #1001']);
    expect(cell(pending.id, 'status')).toBe('Completed');
  });

  it('O1: an applied till refund reads page 1 again', async () => {
    const records = new BehaviorSubject([{ status: 'pending' }]);
    const refunds = {
      count: ({ selector }: { selector: { status: string } }) => ({
        $: records.pipe(map((rows) => rows.filter((row) => row.status === selector.status).length)),
      }),
    };
    const outbox = useOutboxContext();
    vi.mocked(useOutboxContext).mockReturnValue({ ...outbox,
      orders: { database: { collections: { pos_refunds: refunds } } } as unknown as typeof outbox.orders,
    });
    listOrders.mockResolvedValue(page([storeOrder(1)]));
    await mount();
    expect(openButtons()).toEqual(['Open order #1001']);
    expect(listOrders).toHaveBeenCalledExactlyOnceWith(context, { page: 1, perPage: 25 });
    await act(async () => { records.next([{ status: 'applied' }]); });
    await settle();
    expect(listOrders).toHaveBeenCalledTimes(2);
    expect(listOrders).toHaveBeenLastCalledWith(...listOrders.mock.calls[0]);
  });

  describe('scrolling to the end of Orders', () => {
    let scroll: HTMLElement;
    beforeEach(async () => {
      listOrders.mockResolvedValueOnce(page([storeOrder(3)], { hasMore: true, total: 3 }));
      connector.getOrders = vi.fn().mockResolvedValue([storeOrder(3, { status: 'pending' })]);
      await mount();
      scroll = screen.getByTestId('orders-scroll');
      Object.defineProperties(scroll, {
        offsetHeight: { value: 400 },
        scrollHeight: { value: 1000, configurable: true },
      });
    });

    it('S1: scrolling to 10% of a viewport from the end appends page 2', async () => {
      listOrders.mockResolvedValueOnce(page([storeOrder(2)]));
      fireEvent.scroll(scroll, { target: { scrollTop: 560 } });
      await settle();
      expect(listOrders).toHaveBeenLastCalledWith(context, { page: 2, perPage: 25 });
      expect(openButtons()).toEqual(['Open order #1003', 'Open order #1002']);
    });

    it('S2: two scrolls before render and another during the read request only page 2 once', async () => {
      let finish!: (answer: StoreOrderPage) => void;
      listOrders.mockImplementationOnce(() => new Promise<StoreOrderPage>((resolve) => { finish = resolve; }));
      act(() => {
        fireEvent.scroll(scroll, { target: { scrollTop: 598 } });
        vi.advanceTimersByTime(16); // Pass React Native Web's throttle in the same React batch.
        fireEvent.scroll(scroll, { target: { scrollTop: 599 } });
      });
      await settle();
      vi.advanceTimersByTime(16);
      fireEvent.scroll(scroll, { target: { scrollTop: 600 } });
      await settle();
      expect(listOrders).toHaveBeenCalledTimes(2);
      expect(listOrders).toHaveBeenLastCalledWith(context, { page: 2, perPage: 25 });
      finish(page([storeOrder(2)]));
      await settle();
    });

    it('S3: after page 2, scrolling up near the end does nothing and scrolling down reads page 3', async () => {
      listOrders.mockResolvedValueOnce(page([storeOrder(2)], { hasMore: true }))
        .mockResolvedValueOnce(page([storeOrder(1)]));
      fireEvent.scroll(scroll, { target: { scrollTop: 600 } });
      await settle();
      expect(listOrders).toHaveBeenLastCalledWith(context, { page: 2, perPage: 25 });
      Object.defineProperty(scroll, 'scrollHeight', { value: 1020 });
      vi.advanceTimersByTime(16);
      fireEvent.scroll(scroll, { target: { scrollTop: 590 } });
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(listOrders).toHaveBeenCalledTimes(2);
      fireEvent.scroll(scroll, { target: { scrollTop: 620 } });
      await settle();
      expect(listOrders).toHaveBeenLastCalledWith(context, { page: 3, perPage: 25 });
      expect(openButtons()).toHaveLength(3);
    });

    it('S4: no read outside the threshold or at the end of the last page', async () => {
      fireEvent.scroll(scroll, { target: { scrollTop: 559 } });
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(listOrders).toHaveBeenCalledTimes(1);
      listOrders.mockResolvedValueOnce(page([storeOrder(2), storeOrder(1)]));
      fireEvent.click(screen.getByTestId('orders-load-more'));
      await settle();
      expect(screen.queryByTestId('orders-load-more')).toBeNull();
      fireEvent.scroll(scroll, { target: { scrollTop: 600 } });
      await settle();
      expect(listOrders).toHaveBeenCalledTimes(2);
    });

    it('waits for Try again after a scroll fails, even after syncing a listed order', async () => {
      listOrders.mockRejectedValueOnce(new CustomerServiceError('network', 'offline'));
      const scrollTo = async (scrollTop: number) => {
        vi.advanceTimersByTime(16);
        fireEvent.scroll(scroll, { target: { scrollTop } });
        await settle();
      };
      await scrollTo(560);
      expect(screen.getByTestId('orders-load-more-error')).toBeTruthy();
      await scrollTo(570);
      expect(listOrders).toHaveBeenCalledTimes(2);
      fireEvent.click(screen.getByRole('button', { name: 'Open order #1003' }));
      await settle();
      fireEvent.click(screen.getByTestId('order-detail-sync'));
      await settle();
      fireEvent.click(screen.getByTestId('store-order-dismiss'));
      await settle();
      expect(cell('order_3', 'status')).toBe('Pending');
      await scrollTo(580);
      expect(listOrders).toHaveBeenCalledTimes(2);
    });

    it('S5: a failed refresh leaves the fallback list with no scroll paging', async () => {
      listOrders.mockRejectedValueOnce(new CustomerServiceError('network', 'offline'));
      fireEvent.click(screen.getByTestId('orders-refresh'));
      await settle();
      expect(screen.getByTestId('orders-retry')).toBeTruthy();
      fireEvent.scroll(scroll, { target: { scrollTop: 600 } });
      await settle();
      expect(listOrders).toHaveBeenCalledTimes(2);
    });
  });

  it('Load more appends page 2, with the store\'s count', async () => {
    const all = Array.from({ length: 40 }, (_, i) => storeOrder(40 - i, { placedAt: '2026-11-24T09:00:00.000Z' }));
    listOrders.mockResolvedValueOnce(page(all.slice(0, 25), { hasMore: true, total: 40 }))
      .mockResolvedValueOnce(page(all.slice(25), { total: 40 }));
    await mount();
    expect(screen.getByTestId('orders-count').textContent).toBe('Showing 25 of 40');
    fireEvent.click(screen.getByTestId('orders-load-more'));
    await settle();
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 2, perPage: 25 });
    expect(openButtons()).toHaveLength(40);
    expect(openButtons()[25]).toBe('Open order #1015');
    expect(screen.getByTestId('orders-count').textContent).toBe('Showing 40 of 40');
    expect(screen.queryByTestId('orders-load-more')).toBeNull();
  });

  it('shows an order made in the store after a minute, with the new count, and keeps the open sheet open', async () => {
    listOrders.mockResolvedValueOnce(page([storeOrder(1)], { total: 1 }));
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Open order #1001' }));
    await settle();
    listOrders.mockResolvedValue(page([storeOrder(2), storeOrder(1)], { total: 2 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(cell('order_2', 'status')).toBe('Completed');
    expect(screen.getByTestId('orders-count').textContent).toBe('Showing 2 of 2');
    expect(within(screen.getByTestId('store-order-detail-sheet')).getAllByText(/1001/).length).toBeGreaterThan(0);
  });

  it('shows a loader in the list while page 2 is pending and hides it during refresh', async () => {
    const firstPage = page([storeOrder(3), storeOrder(2)], { hasMore: true, total: 3 });
    let finish!: (answer: StoreOrderPage) => void;
    listOrders.mockResolvedValueOnce(firstPage)
      .mockImplementationOnce(() => new Promise<StoreOrderPage>((resolve) => { finish = resolve; }));
    await mount();
    expect(screen.getByTestId('orders-count').textContent).toBe('Showing 2 of 3');
    fireEvent.click(screen.getByTestId('orders-load-more'));
    await settle();
    expect(within(screen.getByTestId('orders-scroll')).getByTestId('orders-loading-more')).toBeTruthy();
    expect(openButtons()).toEqual(['Open order #1003', 'Open order #1002']);
    expect(screen.getByTestId('orders-count').textContent).toBe('Showing 2 of 3');
    finish(page([storeOrder(1)], { total: 3 }));
    await settle();
    expect(screen.queryByTestId('orders-loading-more')).toBeNull();

    listOrders.mockImplementationOnce(() => new Promise<StoreOrderPage>((resolve) => { finish = resolve; }));
    fireEvent.click(screen.getByTestId('orders-refresh'));
    await settle();
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 1, perPage: 25 });
    expect(screen.queryByTestId('orders-loading-more')).toBeNull();
    finish(firstPage);
    await settle();
  });

  it('leaves no loader when page 2 fails', async () => {
    listOrders.mockResolvedValueOnce(page([storeOrder(2)], { hasMore: true, total: 2 }))
      .mockRejectedValueOnce(new CustomerServiceError('network', 'offline'));
    await mount();
    fireEvent.click(screen.getByTestId('orders-load-more'));
    await settle();
    expect(screen.getByRole('alert')).toBe(screen.getByTestId('orders-load-more-error'));
    expect(screen.getByRole('alert').textContent).toBe("Couldn't load more orders.");
    expect(screen.queryByText(ORDERS_OFFLINE_TEXT)).toBeNull();
    expect(screen.queryByText(ORDERS_FAILED_TEXT)).toBeNull();
    expect(screen.queryByTestId('orders-load-more')).toBeNull();
    expect(screen.queryByTestId('orders-loading-more')).toBeNull();
    expect(screen.getByTestId('orders-count').textContent).toBe('Showing 1 of 2');
    expect(openButtons()).toEqual(['Open order #1002']);
  });

  it('retries the failed page until it loads, then advances once', async () => {
    listOrders.mockResolvedValueOnce(page([storeOrder(3)], { hasMore: true }))
      .mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('still offline'));
    await mount();
    fireEvent.click(screen.getByTestId('orders-load-more'));
    await settle();
    fireEvent.click(screen.getByTestId('orders-load-more-retry'));
    await settle();
    expect(screen.getByTestId('orders-load-more-error')).toBeTruthy();
    expect(openButtons()).toEqual(['Open order #1003']);
    let finish!: (answer: StoreOrderPage) => void;
    listOrders.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    fireEvent.click(screen.getByTestId('orders-load-more-retry'));
    expect(screen.queryByTestId('orders-load-more-error')).toBeNull();
    expect(screen.getByTestId('orders-loading-more')).toBeTruthy();
    await act(async () => finish(page([storeOrder(2)], { hasMore: true })));
    expect(openButtons()).toEqual(['Open order #1003', 'Open order #1002']);
    expect(screen.queryByTestId('orders-load-more-error')).toBeNull();
    fireEvent.click(screen.getByTestId('orders-load-more'));
    await settle();
    expect(listOrders.mock.calls.map(([, query]) => query.page)).toEqual([1, 2, 2, 2, 3]);
  });

  it.each(['refresh', 'search'])('clears the failed page when %s starts reading page one', async action => {
    listOrders.mockResolvedValueOnce(page([storeOrder(3)], { hasMore: true }))
      .mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(new Promise(() => {}));
    await mount();
    fireEvent.click(screen.getByTestId('orders-load-more'));
    await settle();
    expect(screen.getByTestId('orders-load-more-error')).toBeTruthy();
    if (action === 'refresh') fireEvent.click(screen.getByTestId('orders-refresh'));
    else fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'Ada' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(listOrders).toHaveBeenCalledTimes(3);
    expect(listOrders).toHaveBeenLastCalledWith(expect.anything(), {
      page: 1, perPage: 25, ...(action === 'search' && { search: 'Ada' }),
    });
    expect(screen.queryByTestId('orders-load-more-error')).toBeNull();
  });

  it('reports a refused later page without a retry notice', async () => {
    listOrders.mockResolvedValueOnce(page([storeOrder(3)], { hasMore: true }))
      .mockRejectedValueOnce(new ConnectorUnauthorizedError('unauthorized', 401));
    await mount();
    fireEvent.click(screen.getByTestId('orders-load-more'));
    await settle();
    expect(sessionState.reportUnauthorized).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('orders-load-more-error')).toBeNull();
  });

  it('Load more counts and shows an order only once when pages overlap', async () => {
    const all = Array.from({ length: 41 }, (_, index) => storeOrder(41 - index, { placedAt: '2026-11-24T09:00:00.000Z' }));
    listOrders.mockResolvedValueOnce(page(all.slice(0, 25), { hasMore: true, total: 41 }))
      .mockResolvedValueOnce(page(all.slice(24), { total: 41 }));
    await mount();
    fireEvent.click(screen.getByTestId('orders-load-more'));
    await settle();
    expect(screen.getByTestId('orders-count').textContent).toBe('Showing 41 of 41');
    const buttons = openButtons();
    expect(buttons).toHaveLength(41);
    expect(buttons.filter((label) => label === 'Open order #1017')).toHaveLength(1);
  });

  describe('a partly returned order in the plain list', () => {
    const capabilities = { orderCreate: 1, pluginContract: 7 };
    const live = { ...storeOrder(1).lines[0], quantity: 3, totalMinor: 1000 };
    // Three sold for 15.00, one returned: Medusa's live figures cover two.
    const returned = (line: StoreOrder['lines'][number]) =>
      storeOrder(1, { totalMinor: 1000, lines: [line], refunds: [{ id: 'ref_1', amountMinor: 500 }] });
    const sold = returned({ ...live, soldTotalMinor: 1500, soldTaxMinor: 0, returnedQuantity: 1 });
    const shown = () => [cell('order_1', 'total'), screen.queryByTestId('orders-row-order_1-refunded')?.textContent];
    beforeEach(() => {
      sessionState.session = { ...sessionState.session!, capabilities };
      // As the connector: the sold figures come only to a read that carries the capabilities.
      listOrders.mockImplementation(async (sent: { capabilities?: ServerCapabilities }) =>
        page([(sent.capabilities?.pluginContract ?? 0) >= 7 ? sold : returned(live)]));
    });

    it('shows the amount as sold and its refund, also after a refresh pass', async () => {
      await mount();
      expect(listOrders).toHaveBeenCalledExactlyOnceWith({ ...context, capabilities }, { page: 1, perPage: 25 });
      expect(shown()).toEqual(['€15.00−€5.00', '−€5.00']);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(listOrders).toHaveBeenCalledTimes(2);
      expect(listOrders).toHaveBeenLastCalledWith({ ...context, capabilities }, { page: 1, perPage: 25 });
      expect(shown()).toEqual(['€15.00−€5.00', '−€5.00']);
    });

    it('reads page 2 with the capabilities', async () => {
      listOrders.mockResolvedValueOnce(page([storeOrder(2)], { hasMore: true }));
      await mount();
      fireEvent.click(screen.getByTestId('orders-load-more'));
      await settle();
      expect(listOrders).toHaveBeenLastCalledWith({ ...context, capabilities }, { page: 2, perPage: 25 });
      expect(shown()).toEqual(['€15.00−€5.00', '−€5.00']);
    });

    it.each([['status', { status: 'completed' }], ['customer', { customerId: 'ada' }]])('reads the %s filter with the capabilities', async (name, filter) => {
      await mount();
      fireEvent.click(screen.getByTestId(`orders-row-order_1-${name}-chip`));
      await settle();
      expect(listOrders).toHaveBeenLastCalledWith({ ...context, capabilities }, { page: 1, perPage: 25, ...filter });
      expect(shown()).toEqual(['€15.00−€5.00', '−€5.00']);
    });

    it.each([['has no capabilities', undefined], ['is older than contract 7', { orderCreate: 1, pluginContract: 6 }]])(
      'shows today\'s amount and no refund when the store %s', async (_name, older) => {
        sessionState.session = { ...sessionState.session!, capabilities: older };
        await mount();
        expect(listOrders).toHaveBeenCalledExactlyOnceWith({ ...context, capabilities: older }, { page: 1, perPage: 25 });
        expect(shown()).toEqual(['€10.00', undefined]);
      });
  });

  it('a search is sent once the cashier stops typing, and a slow older answer never replaces a newer one', async () => {
    const answers: Record<string, (value: StoreOrderPage) => void> = {};
    listOrders.mockImplementation((_context, query: { search?: string }) => query.search
      ? new Promise((resolve) => { answers[query.search!] = resolve; }) : Promise.resolve(page([])));
    await mount();
    const type = (value: string) => fireEvent.change(screen.getByTestId('orders-search'), { target: { value } });
    type('a');
    type('ad');
    type('ada');
    await act(async () => { await vi.advanceTimersByTimeAsync(249); });
    expect(listOrders).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(listOrders).toHaveBeenCalledTimes(2);
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 1, perPage: 25, search: 'ada' });
    type('adam');
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(listOrders).toHaveBeenCalledTimes(3);
    await act(async () => { answers.adam!(page([storeOrder(2)])); });
    await act(async () => { answers.ada!(page([storeOrder(1)])); });
    expect(openButtons()).toEqual(['Open order #1002']);
  });

  it('a status filter is sent to the store, and the bar has no payment-method field', async () => {
    await mount();
    expect(screen.queryByTestId('order-filter-payment-method')).toBeNull();
    fireEvent.click(screen.getByTestId('order-filter-status'));
    fireEvent.click(screen.getByTestId('order-filter-status-pending'));
    await settle();
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 1, perPage: 25, status: 'pending' });
  });

  it("the Receipt column's printer button opens the till sale's sheet on its reprint", async () => {
    saveOrderColumns(localStorage, context.baseUrl, { ...DEFAULT_ORDER_COLUMNS, receipt: true });
    const mine = sale('Red hat', 'pending');
    withSales(mine);
    await mount();
    fireEvent.click(within(screen.getByTestId('orders-table')).getByTestId(`orders-row-${mine.id}-receipt-button`));
    await settle();
    expect(within(screen.getByTestId('order-detail-sheet')).getByTestId('order-detail-receipt-view')).toBeTruthy();
  });

  it.each([
    [context.baseUrl, 'offline', 'Send when online'],
    [context.baseUrl, 'synced', 'Send'],
    ['https://other.test', 'offline', 'Send'],
  ] as const)('receipt email with %s %s shows %s', async (baseUrl, pullState, label) => {
    const snapshot: CatalogueSnapshot = { owner: 'sale', baseUrl, pullState, status: 'ready',
      products: [], traits: medusaProductTraits, currency: 'EUR' };
    publishCatalogue(snapshot);
    const mine = { ...sale('Red hat', 'applied'), serverRefs: { orderId: 'order_1', totalMinor: 1200 } };
    withSales(mine);
    const outbox = useOutboxContext();
    vi.mocked(useOutboxContext).mockReturnValue({ ...outbox,
      orders: { findOne: (id: string) => ({ exec: async () => id === mine.id ? mine : null }) } as unknown as typeof outbox.orders,
    });
    listOrders.mockResolvedValue(page([storeOrder(1, { clientOrderId: mine.id })]));
    saveOrderColumns(localStorage, context.baseUrl, { ...DEFAULT_ORDER_COLUMNS, receipt: true });
    await mount();
    fireEvent.click(screen.getByTestId(`orders-row-${mine.id}-receipt-button`));
    await settle();
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    await settle();
    const email = 'buyer@example.com';
    fireEvent.change(screen.getByTestId('receipt-email-field'), { target: { value: email } });
    const send = screen.getByTestId('receipt-email-send');
    expect(send.textContent).toBe(label);
    fireEvent.click(send);
    if (label === 'Send when online') {
      await settle();
      expect(emailReceipt).not.toHaveBeenCalled();
      expect(loadReceiptEmailQueue(localStorage, context.baseUrl)).toMatchObject([
        { saleId: mine.id, email, status: 'pending', attempts: 0 },
      ]);
      act(() => publishCatalogue({ ...snapshot, pullState: 'synced' }));
    } else {
      expect(emailReceipt).toHaveBeenCalledTimes(1);
    }
    await settle();
    expect(emailReceipt).toHaveBeenCalledExactlyOnceWith(writeContext, mine.serverRefs.orderId, email, { clientEmailId: expect.any(String) });
    expect(loadReceiptEmailQueue(localStorage, context.baseUrl)).toEqual([]);
  });

  it('a receipt e-mail the store never answers is still waiting after a minute', async () => {
    billingFetch.mockImplementation(() => new Promise(() => {}));
    vi.mocked(emailReceipt as (context: SyncContext) => Promise<void>).mockImplementationOnce(async (context) => {
      await (context.fetch ?? fetch)('https://store.test/email', { method: 'POST' });
    });
    listOrders.mockResolvedValue(page([storeOrder(1, { clientOrderId: 'other-till-sale' })]));
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Open order #1001' }));
    await settle();
    fireEvent.click(within(screen.getByTestId('store-order-detail-sheet')).getByTestId('order-detail-receipt'));
    await settle();
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    await settle();
    fireEvent.change(screen.getByTestId('receipt-email-field'), { target: { value: 'buyer@example.com' } });
    fireEvent.click(screen.getByTestId('receipt-email-send'));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    const post = billingFetch.mock.calls.find(([, init]) => init?.method === 'POST')!;
    expect(post[1]!.signal?.aborted ?? false).toBe(false);
    expect(screen.getByTestId('receipt-email-sending')).toBeTruthy();
    expect(screen.queryByTestId('receipt-email-failed')).toBeNull();
  });

  it.each(['synced', 'offline'] as const)("another till's order dates its payment and emails its receipt (%s)", async (pullState) => {
    const snapshot: CatalogueSnapshot = { owner: 'sale', baseUrl: context.baseUrl, pullState, status: 'ready',
      products: [], traits: medusaProductTraits, currency: 'EUR' };
    publishCatalogue(snapshot);
    const captured_at = '2026-11-26T14:15:00Z';
    billingFetch.mockImplementation(async () => billingAnswer([{ id: 'order_1', payment_collections: [{ payments: [{ captured_at }] }] }]));
    listOrders.mockResolvedValue(page([storeOrder(1, { clientOrderId: 'other-till-sale' })]));
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Open order #1001' }));
    await settle();
    expect(screen.getByTestId('store-order-detail-payment-pay_1-time').textContent).toBe(`Captured ${formatOrderDate(captured_at)}`);
    fireEvent.click(within(screen.getByTestId('store-order-detail-sheet')).getByTestId('order-detail-receipt'));
    await settle();
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    await settle();
    fireEvent.change(screen.getByTestId('receipt-email-field'), { target: { value: 'buyer@example.com' } });
    fireEvent.click(screen.getByTestId('receipt-email-send'));
    await settle();
    if (pullState === 'offline') {
      expect(emailReceipt).not.toHaveBeenCalled();
      expect(screen.getByTestId('receipt-email-queued')).toBeTruthy();
      act(() => publishCatalogue({ ...snapshot, pullState: 'synced' }));
      await settle();
    }
    expect(emailReceipt).toHaveBeenCalledExactlyOnceWith(writeContext, 'order_1', 'buyer@example.com', { clientEmailId: expect.any(String) });
    expect(screen.getByTestId('receipt-email-sent')).toBeTruthy();
    expect(loadReceiptEmailQueue(localStorage, context.baseUrl)).toEqual([]);
  });

  it("the Receipt column's printer button opens the store order's sheet on its reprint", async () => {
    saveOrderColumns(localStorage, context.baseUrl, { ...DEFAULT_ORDER_COLUMNS, receipt: true });
    listOrders.mockResolvedValue(page([storeOrder(1)]));
    await mount();
    const row = within(screen.getByTestId('orders-row-order_1'));
    fireEvent.click(row.getByTestId('orders-row-order_1-receipt-button'));
    await settle();
    expect(within(screen.getByTestId('store-order-detail-sheet')).getByTestId('store-order-receipt-view')).toBeTruthy();
  });

  it("pressing the store order's row opens its detail view instead of its reprint", async () => {
    saveOrderColumns(localStorage, context.baseUrl, { ...DEFAULT_ORDER_COLUMNS, receipt: true });
    listOrders.mockResolvedValue(page([storeOrder(1)]));
    await mount();
    fireEvent.click(within(screen.getByTestId('orders-row-order_1')).getByRole('button', { name: 'Open order #1001' }));
    await settle();
    expect(within(screen.getByTestId('store-order-detail-sheet')).queryByTestId('store-order-receipt-view')).toBeNull();
  });

  it('returns to detail when the same store order is reopened by its row after a reprint', async () => {
    saveOrderColumns(localStorage, context.baseUrl, { ...DEFAULT_ORDER_COLUMNS, receipt: true });
    listOrders.mockResolvedValue(page([storeOrder(1)]));
    await mount();
    fireEvent.click(screen.getByTestId('orders-row-order_1-receipt-button'));
    await settle();
    const sheet = within(screen.getByTestId('store-order-detail-sheet'));
    expect(sheet.getByTestId('store-order-receipt-view')).toBeTruthy();
    fireEvent.click(sheet.getByTestId('store-order-dismiss'));
    await settle();
    expect(screen.queryByTestId('store-order-detail-sheet')).toBeNull();
    fireEvent.click(within(screen.getByTestId('orders-row-order_1')).getByRole('button', { name: 'Open order #1001' }));
    await settle();
    expect(within(screen.getByTestId('store-order-detail-sheet')).queryByTestId('store-order-receipt-view')).toBeNull();
  });

  it('offers a status filter for On hold store orders but not archived orders', () => {
    const held = storeOrder(1, { status: 'requires_action' });
    const archived = storeOrder(2, { status: 'archived' });
    expect(orderRowFilterStatus({ kind: 'store', key: held.id, order: held })).toBe('requires_action');
    expect(orderRowFilterStatus({ kind: 'store', key: archived.id, order: archived })).toBeUndefined();
  });

  it("pressing a till sale's status chip in Needs attention sets the status filter", async () => {
    connector.orderFilters = ['status'];
    const refused = { ...sale('Red hat', 'rejected'), error: { code: 'platform_error', message: 'Refused' } };
    withSales(refused);
    await mount();
    const status = orderRowFilterStatus({ kind: 'local', key: refused.id, order: refused });
    listOrders.mockClear();
    fireEvent.click(screen.getByTestId(`orders-attention-row-${refused.id}-status-chip`));
    await settle();
    expect(listOrders).toHaveBeenNthCalledWith(1, context, { page: 1, perPage: 25, status });
    expect(screen.queryByTestId('order-detail-sheet')).toBeNull();
  });

  it("Needs attention: a refused till sale's printer button opens its sheet on the reprint", async () => {
    saveOrderColumns(localStorage, context.baseUrl, { ...DEFAULT_ORDER_COLUMNS, receipt: true });
    const refused = { ...sale('Red hat', 'rejected'), error: { code: 'platform_error', message: 'Refused' } };
    withSales(refused);
    await mount();
    const attention = within(screen.getByTestId('orders-attention'));
    fireEvent.click(attention.getByTestId(`orders-attention-row-${refused.id}-receipt-button`));
    await settle();
    expect(within(screen.getByTestId('order-detail-sheet')).getByTestId('order-detail-receipt-view')).toBeTruthy();
  });

  it('pressing a status chip keeps the selected customer without opening the sheet', async () => {
    connector.orderFilters = ['status', 'customerId'];
    listOrders.mockResolvedValue(page([storeOrder(1, { status: 'pending' })]));
    await mount();
    fireEvent.click(screen.getByTestId('orders-row-order_1-customer-chip'));
    await settle();
    fireEvent.click(screen.getByTestId('orders-row-order_1-status-chip'));
    await settle();
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 1, perPage: 25, customerId: 'ada', status: 'pending' });
    expect(screen.queryByTestId('store-order-detail-sheet')).toBeNull();
  });

  it('a connector without the status filter draws plain status badges', async () => {
    connector.orderFilters = ['customerId'];
    listOrders.mockResolvedValue(page([storeOrder(1)]));
    await mount();
    expect(screen.queryAllByTestId(/-status-chip$/)).toHaveLength(0);
    expect(cell('order_1', 'status')).toBe('Completed');
  });

  it('on a tablet, the customer chip filters the store by that customer and keeps the other filters', async () => {
    connector.orderFilters = ['status', 'customerId'];
    listOrders.mockResolvedValue(page([storeOrder(1, { status: 'pending' })]));
    await mount();
    fireEvent.click(screen.getByTestId('order-filter-status'));
    fireEvent.click(screen.getByTestId('order-filter-status-pending'));
    await settle();
    const chip = screen.getByTestId('orders-row-order_1-customer-chip');
    expect(classes(chip)).toEqual(expect.arrayContaining(['h-8', 'px-2.5']));
    expect(classes(within(chip).getByText('Ada Lovelace'))).toContain('text-sm');
    fireEvent.click(chip);
    await settle();
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 1, perPage: 25, customerId: 'ada', status: 'pending' });
    expect(screen.queryByTestId('store-order-detail-sheet')).toBeNull();
  });

  it('filters by Guest with contract 34 and drops the saved filter on reconnect to contract 33', async () => {
    const capabilities = { orderCreate: 1, pluginContract: 34 };
    sessionState.session = { ...sessionState.session!, capabilities };
    listOrders.mockResolvedValue(page([storeOrder(1, { customer: null })]));
    const view = await mount();
    fireEvent.click(screen.getByTestId('orders-row-order_1-customer-chip'));
    await settle();
    expect(listOrders).toHaveBeenLastCalledWith({ ...context, capabilities }, { page: 1, perPage: 25, customerId: 'guest' });
    const pill = screen.getByTestId('order-filter-customer');
    expect(pill.textContent).toBe('Guest');
    fireEvent.click(pill);
    const option = screen.getByTestId('order-filter-customer-guest');
    expect(option.textContent).toBe('Guest');
    expect(option.getAttribute('aria-selected')).toBe('true');
    view.unmount();

    sessionState.session = { ...sessionState.session!, capabilities: { ...capabilities, pluginContract: 33 } };
    listOrders.mockClear();
    await mount();
    expect(listOrders).toHaveBeenCalledExactlyOnceWith({ ...context, capabilities: { ...capabilities, pluginContract: 33 } }, { page: 1, perPage: 25 });
    expect(screen.queryByTestId('orders-row-order_1-customer-chip')).toBeNull();
    expect(cell('order_1', 'customer')).toBe('Guest');
    expect(screen.queryByTestId('order-filter-customer-remove')).toBeNull();
  });

  it('a connector without the customer filter draws no customer chip', async () => {
    connector.orderFilters = ['status'];
    listOrders.mockResolvedValue(page([storeOrder(1)]));
    await mount();
    expect(screen.queryAllByTestId(/-customer-chip$/)).toHaveLength(0);
    expect(cell('order_1', 'customer')).toBe('Ada Lovelace');
  });

  it('a connector advertising paymentMethod gets the Payment Method field', async () => {
    connector.orderFilters = ['status', 'paymentMethod', 'customerId', 'dateRange'];
    await mount();
    expect(screen.getByTestId('order-filter-payment-method')).toBeTruthy();
  });

  it('plugin contract 3: the Register pill lists this till\'s sales and hides another till\'s', async () => {
    const capabilities = { orderCreate: 1, pluginContract: 3 };
    sessionState.session = { ...sessionState.session!, capabilities };
    const mine = { ...sale('Red hat', 'pending'), registerId: 'till-a' };
    const theirs = { ...sale('Green hat', 'pending'), registerId: 'till-b' };
    withSales(mine, theirs);
    // The store answers the register query with this till's order only.
    listOrders.mockImplementation((_context, query: { registerId?: string }) => Promise.resolve(page(
      query.registerId === undefined ? [storeOrder(2), storeOrder(1)] : query.registerId === 'till-a' ? [storeOrder(2)] : [])));
    await mount();
    expect(openButtons()).toHaveLength(4);
    fireEvent.click(screen.getByTestId('order-filter-register'));
    const menu = screen.getByTestId('order-filter-register-menu');
    expect(Array.from(menu.querySelectorAll('[data-testid^="order-filter-register-"]'), (item) => item.getAttribute('data-testid')))
      .toEqual(['order-filter-register-till-a']);
    expect(screen.getByTestId('order-filter-register-till-a').textContent).toBe('This till');
    fireEvent.click(screen.getByTestId('order-filter-register-till-a'));
    await settle();
    expect(listOrders).toHaveBeenLastCalledWith({ ...context, capabilities }, { page: 1, perPage: 25, registerId: 'till-a' });
    expect(openButtons()).toEqual([`Open order ${orderReference(mine)}`, 'Open order #1002']);
    expect(screen.queryByTestId(`orders-row-${theirs.id}`)).toBeNull();
  });

  it('the Register pill\'s one option is labelled with the till name from Settings', async () => {
    sessionState.session = { ...sessionState.session!, capabilities: { orderCreate: 1, pluginContract: 3 } };
    saveTillName(localStorage, 'https://store.test', 'Front counter');
    await mount();
    fireEvent.click(screen.getByTestId('order-filter-register'));
    expect(screen.getByTestId('order-filter-register-till-a').textContent).toBe('Front counter');
  });

  it('plugin contract 3: a 1-6 digit search without a register filter keeps the old /admin/orders path', async () => {
    sessionState.session = { ...sessionState.session!, capabilities: { orderCreate: 1, pluginContract: 3 } };
    await mount();
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: '1042' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 1, perPage: 25, search: '1042' });
    // No capabilities in the context: listOrders sends the search to /admin/orders, as before contract 3.
    expect(listOrders.mock.lastCall![0]).not.toHaveProperty('capabilities');
  });

  it('plugin contract 26: a product-name search without a register filter carries the capabilities', async () => {
    const capabilities = { orderCreate: 1, pluginContract: 26 };
    sessionState.session = { ...sessionState.session!, capabilities };
    await mount();
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'Earl' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(listOrders).toHaveBeenLastCalledWith({ ...context, capabilities }, { page: 1, perPage: 25, search: 'Earl' });
  });

  it('plugin contract 26: a digit-only search without a register filter keeps the plain context', async () => {
    sessionState.session = { ...sessionState.session!, capabilities: { orderCreate: 1, pluginContract: 26 } };
    await mount();
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: '1042' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 1, perPage: 25, search: '1042' });
    expect(listOrders.mock.lastCall![0]).not.toHaveProperty('capabilities');
  });

  it('plugin contract 29: an 8-digit receipt reference carries the capabilities', async () => {
    const capabilities = { orderCreate: 1, pluginContract: 29 };
    sessionState.session = { ...sessionState.session!, capabilities };
    await mount();
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: '12345678' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(listOrders).toHaveBeenLastCalledWith({ ...context, capabilities }, { page: 1, perPage: 25, search: '12345678' });
  });

  it('plugin contract 28: an 8-digit search keeps the plain context', async () => {
    sessionState.session = { ...sessionState.session!, capabilities: { orderCreate: 1, pluginContract: 28 } };
    await mount();
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: '12345678' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 1, perPage: 25, search: '12345678' });
    expect(listOrders.mock.lastCall![0]).not.toHaveProperty('capabilities');
  });

  it('plugin contract 29: 7-digit and 9-digit searches keep the plain context', async () => {
    sessionState.session = { ...sessionState.session!, capabilities: { orderCreate: 1, pluginContract: 29 } };
    await mount();
    for (const search of ['1234567', '123456789']) {
      fireEvent.change(screen.getByTestId('orders-search'), { target: { value: search } });
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(listOrders).toHaveBeenLastCalledWith(context, { page: 1, perPage: 25, search });
      expect(listOrders.mock.lastCall![0]).not.toHaveProperty('capabilities');
    }
  });

  it('plugin contract 29: an 8-digit receipt reference with spaces is trimmed and carries the capabilities', async () => {
    const capabilities = { orderCreate: 1, pluginContract: 29 };
    sessionState.session = { ...sessionState.session!, capabilities };
    await mount();
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: ' 12345678 ' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(listOrders).toHaveBeenLastCalledWith({ ...context, capabilities }, { page: 1, perPage: 25, search: '12345678' });
  });

  it('a SKU search with digits and letters carries the capabilities', async () => {
    const capabilities = { orderCreate: 1, pluginContract: 26 };
    sessionState.session = { ...sessionState.session!, capabilities };
    await mount();
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'SHOW-MUG-2' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(listOrders).toHaveBeenLastCalledWith({ ...context, capabilities }, { page: 1, perPage: 25, search: 'SHOW-MUG-2' });
  });

  it('below plugin contract 3 there is no Register pill', async () => {
    for (const capabilities of [{ orderCreate: 1, pluginContract: 2 }, { orderCreate: 1 }]) {
      sessionState.session = { ...sessionState.session!, capabilities };
      const view = await mount();
      expect(screen.getByTestId('order-filter-status')).toBeTruthy();
      expect(screen.queryByTestId('order-filter-register')).toBeNull();
      view.unmount();
    }
  });

  it('shows card refunds to check and opens an unlisted order with its cashier', async () => {
    sessionState.session!.capabilities = { orderCreate: 1, pluginContract: 26 };
    const order = storeOrder(3, { totalMinor: 4200 });
    listOrders.mockResolvedValue(page([storeOrder(4)]));
    connector.getOrders = vi.fn().mockResolvedValue([order]);
    const check = { orderId: order.id, reference: order.reference, paymentId: 'pay_3', kind: 'stripe_more',
      stripeMinor: 400, medusaMinor: 0, currency: 'eur', checkedAt: order.placedAt };
    billingFetch.mockImplementation(async url => url.endsWith('/tally/v1/refund-checks') ? Response.json({ checks: [check] })
      : billingAnswer([{ id: order.id, metadata: { tally_cashier_ref: 'Grace Hopper' } }]));
    await mount();
    expect(screen.getByText(REFUND_CHECKS_TITLE)).toBeTruthy();
    fireEvent.click(screen.getByTestId('refund-check-row')); await settle();
    expect(connector.getOrders).toHaveBeenCalledWith(expect.anything(), [order.id]);
    const sheet = within(screen.getByTestId('store-order-detail-sheet'));
    expect(sheet.getByTestId('order-detail-meta').textContent).toContain('Grace Hopper');
    expect(sheet.getAllByText(formatMoney({ amount: 4200, currency: 'EUR' })!).length).toBeGreaterThan(0);
  });

  it('keeps the refund check beside a no-match search and lists orders again on Clear filters', async () => {
    sessionState.session!.capabilities = { orderCreate: 1, pluginContract: 26 };
    const order = storeOrder(3);
    const check = { orderId: order.id, reference: order.reference, paymentId: 'pay_3', kind: 'stripe_more',
      stripeMinor: 400, medusaMinor: 0, currency: 'eur', checkedAt: order.placedAt };
    billingFetch.mockImplementation(async url => url.endsWith('/tally/v1/refund-checks') ? Response.json({ checks: [check] }) : billingAnswer([]));
    listOrders.mockImplementation(async (_, query) => page(query.search ? [] : [storeOrder(4)]));
    await mount();
    expect(openButtons()).toEqual(['Open order #1004']);
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'nobody' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(screen.getByTestId('orders-empty').textContent).toBe(ORDERS_NO_MATCH_TEXT);
    expect(screen.getByTestId('refund-check-row')).toBeTruthy();
    fireEvent.click(screen.getByTestId('orders-clear-filters'));
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(openButtons()).toEqual(['Open order #1004']);
  });

  it('hides the empty state with a refund check and no orders or search', async () => {
    sessionState.session!.capabilities = { orderCreate: 1, pluginContract: 26 };
    const order = storeOrder(3);
    const check = { orderId: order.id, reference: order.reference, paymentId: 'pay_3', kind: 'stripe_more',
      stripeMinor: 400, medusaMinor: 0, currency: 'eur', checkedAt: order.placedAt };
    billingFetch.mockImplementation(async url => url.endsWith('/tally/v1/refund-checks') ? Response.json({ checks: [check] }) : billingAnswer([]));
    await mount();
    expect(screen.getByTestId('refund-check-row')).toBeTruthy();
    expect(screen.queryByTestId('orders-empty')).toBeNull();
  });

  describe('opening unlisted refund checks', () => {
    const read = vi.fn();
    beforeEach(() => {
      sessionState.session!.capabilities = { orderCreate: 1, pluginContract: 26 };
      connector.getOrders = read.mockReset();
      const checks = [1, 2].map(n => ({
        orderId: storeOrder(n).id, reference: storeOrder(n).reference, paymentId: `pay_${n}`, kind: 'stripe_more',
        stripeMinor: 400, medusaMinor: 0, currency: 'eur', checkedAt: storeOrder(n).placedAt,
      }));
      billingFetch.mockImplementation(async url => url.endsWith('/tally/v1/refund-checks') ? Response.json({ checks }) : billingAnswer([]));
    });

    it('keeps only the newest row busy and drops the previous failure', async () => {
      let fail!: (error: Error) => void;
      let finish!: (orders: StoreOrder[]) => void;
      read.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }))
        .mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValue([storeOrder(2)]);
      await mount();
      const [first, second] = screen.getAllByTestId('refund-check-row');
      fireEvent.click(first);
      expect(first.getAttribute('aria-busy')).toBe('true');
      expect(first.getAttribute('aria-disabled')).toBe('true');
      expect(within(first).getByTestId('refund-check-loader')).toBeTruthy();
      expect(second.getAttribute('aria-disabled')).not.toBe('true');
      expect(second.getAttribute('aria-busy')).not.toBe('true');
      fireEvent.click(first);
      expect(read).toHaveBeenCalledTimes(1);
      fireEvent.click(second);
      expect(first.getAttribute('aria-busy')).not.toBe('true');
      expect(second.getAttribute('aria-busy')).toBe('true');
      await act(async () => fail(new Error('offline')));
      expect(screen.queryByTestId('refund-check-error')).toBeNull();
      expect(second.getAttribute('aria-busy')).toBe('true');
      await act(async () => finish([storeOrder(2)]));
      expect(screen.getByTestId('store-order-detail-sheet').textContent).toContain('Order #1002');
      expect(second.getAttribute('aria-busy')).not.toBe('true');
      expect(screen.queryByTestId('refund-check-loader')).toBeNull();
    });

    it('shows a failed read in its row until the next press', async () => {
      read.mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(new Promise(() => {}));
      await mount();
      const [first, second] = screen.getAllByTestId('refund-check-row');
      fireEvent.click(first);
      await settle();
      expect(within(first).getByRole('alert')).toBe(screen.getByTestId('refund-check-error'));
      expect(within(first).getByRole('alert').textContent).toBe("Couldn't open this order. Try again.");
      expect(within(second).queryByRole('alert')).toBeNull();
      expect(first.getAttribute('aria-busy')).not.toBe('true');
      expect(first.getAttribute('aria-disabled')).not.toBe('true');
      fireEvent.click(second);
      expect(screen.queryByTestId('refund-check-error')).toBeNull();
    });

    it('closes a missing check without changing the address or stepping back', async () => {
      read.mockResolvedValue([]);
      const back = vi.spyOn(window.history, 'back');
      await mount();
      const [first] = screen.getAllByTestId('refund-check-row');
      fireEvent.click(first);
      await settle();
      expect(screen.getByTestId('orders-not-found')).toBeTruthy();
      fireEvent.click(screen.getByTestId('store-order-dismiss'));
      await settle();
      expect(screen.queryByTestId('orders-not-found')).toBeNull();
      expect(router.setParams).not.toHaveBeenCalled();
      expect(back).not.toHaveBeenCalled();
      back.mockRestore();
      fireEvent.click(first);
      await settle();
      expect(read).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('orders-not-found')).toBeTruthy();
    });
  });

  it('keeps the order opened while an unlisted refund check was being read', async () => {
    sessionState.session!.capabilities = { orderCreate: 1, pluginContract: 26 };
    const order = storeOrder(3);
    listOrders.mockResolvedValue(page([storeOrder(4)]));
    let finish!: (orders: StoreOrder[]) => void;
    connector.getOrders = (_context, [id]) => id === order.id
      ? new Promise(resolve => { finish = resolve; }) : Promise.resolve([storeOrder(4)]);
    const check = { orderId: order.id, reference: order.reference, paymentId: 'pay_3', kind: 'stripe_more',
      stripeMinor: 400, medusaMinor: 0, currency: 'eur', checkedAt: order.placedAt };
    billingFetch.mockImplementation(async url => url.endsWith('/tally/v1/refund-checks') ? Response.json({ checks: [check] }) : billingAnswer([]));
    await mount();
    fireEvent.click(screen.getByTestId('refund-check-row'));
    fireEvent.click(screen.getByRole('button', { name: 'Open order #1004' }));
    await settle();
    expect(screen.queryByTestId('refund-check-loader')).toBeNull();
    await act(async () => finish([order]));
    expect(screen.getByTestId('store-order-detail-sheet').textContent).toContain('Order #1004');
    fireEvent.click(screen.getByTestId('store-order-dismiss'));
    await settle();
    expect(screen.getByTestId('refund-check-row').getAttribute('aria-busy')).not.toBe('true');
  });

  it('opens an order only the store has in its own read-only sheet, and the till\'s own sale in the till\'s sheet', async () => {
    const mine = sale('Red hat', 'applied');
    withSales(mine);
    listOrders.mockResolvedValue(page([storeOrder(9, { clientOrderId: mine.id }), storeOrder(3, { totalMinor: 4200 })]));
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Open order #1003' }));
    await settle();
    const sheet = within(screen.getByTestId('store-order-detail-sheet'));
    expect(sheet.getAllByText(formatMoney({ amount: 4200, currency: 'EUR' })!).length).toBeGreaterThan(0);
    expect(sheet.getByText('Card reader')).toBeTruthy();
    expect(sheet.getByText('Receipt')).toBeTruthy();
    const actions = within(sheet.getByTestId('order-detail-actions'));
    expect(actions.queryByTestId('order-detail-sync')).toBeNull();
    expect(actions.getByTestId('order-detail-receipt')).toBeTruthy();
    fireEvent.click(actions.getByTestId('order-detail-close'));
    await settle();
    expect(screen.queryByTestId('store-order-detail-sheet')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: `Open order ${orderReference(mine)}` }));
    await settle();
    expect(screen.getByTestId('order-detail-sheet')).toBeTruthy();
    expect(screen.queryByTestId('store-order-detail-sheet')).toBeNull();
  });
});

describe("This till's sale past its latest 50", () => {
  const recent = Array.from({ length: 50 }, (_, n) => sale(`Hat ${n}`, 'applied'));
  const plain = sale('Red hat', 'applied', '2026-10-01T11:00:00.000Z');
  const old: PosOrder = { ...plain, taxMinor: 300, totalMinor: 1500, payments: [{ ...plain.payments[0], amountMinor: 1500 }],
    taxByRate: [{ ratePpm: 250_000, label: 'Danish VAT 25%', netMinor: 1200, amountMinor: 300, grossMinor: 1500 }],
    serverRefs: { orderId: 'order_1', totalMinor: 1500 } };
  const copy = storeOrder(1, { clientOrderId: old.id, taxLines: [{ label: 'Momsen', ratePpm: 250_000, amountMinor: 300 }], taxMinor: 300 });
  let db: RxDatabase;
  beforeEach(async () => {
    vi.useRealTimers();
    db = await createRxDatabase({ name: `past50${randomToken(8)}`, multiInstance: false, storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }) });
    const orders = await addPosOrderCollection(db);
    await orders.bulkInsert([...recent, old]);
    vi.useFakeTimers();
    withSales(...recent);
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), orders });
    listOrders.mockResolvedValue(page([copy, storeOrder(2, { clientOrderId: 'other-till-sale' })]));
  });
  afterEach(async () => { cleanup(); vi.useRealTimers(); await db.remove(); });

  it("is a row of its own that opens and prints the till's copy, and the list is read once", async () => {
    await mount();
    await settle();
    expect(screen.queryByTestId('orders-row-order_1')).toBeNull();
    fireEvent.click(within(screen.getByTestId(`orders-row-${old.id}`)).getByRole('button', { name: /^Open order / }));
    await settle();
    expect(screen.queryByTestId('store-order-detail-sheet')).toBeNull();
    fireEvent.click(within(screen.getByTestId('order-detail-sheet')).getByTestId('order-detail-receipt'));
    await settle();
    const receipt = screen.getByTestId('order-detail-receipt-view').textContent;
    expect(receipt).toContain('Danish VAT 25%');
    expect(receipt).not.toContain('Momsen');
    expect(listOrders).toHaveBeenCalledOnce();
  });

  it("leaves another till's sale the store's order", async () => {
    await mount();
    await settle();
    fireEvent.click(within(screen.getByTestId('orders-row-order_2')).getByRole('button', { name: /^Open order / }));
    await settle();
    expect(screen.getByTestId('store-order-detail-sheet')).toBeTruthy();
    expect(screen.queryByTestId('order-detail-sheet')).toBeNull();
  });

  it('opens from its address when the list does not hold it', async () => {
    listOrders.mockResolvedValue(page([storeOrder(3)]));
    vi.mocked(useLocalSearchParams).mockReturnValueOnce({ saleId: old.id });
    await mount();
    await settle();
    expect(screen.getByTestId('order-detail-sheet').textContent).toContain(orderReference(old));
  });

  it.each([['canceled', 'Cancelled', 'canceled'], ['completed', 'Completed', 'completed']])(
    "reads the store's %s as %s in the row and the sheet, and its badge filters by it", async (status, label, filter) => {
      connector.orderFilters = ['status'];
      listOrders.mockResolvedValue(page([storeOrder(2, { clientOrderId: recent[0].id, status }), { ...copy, status }]));
      await mount();
      await settle();
      for (const { id } of [recent[0], old]) {
        expect(screen.getByTestId(`orders-row-${id}-status-chip`).textContent).toBe(label);
        fireEvent.click(within(screen.getByTestId(`orders-row-${id}`)).getByRole('button', { name: /^Open order / }));
        await settle();
        const sheet = within(screen.getByTestId('order-detail-sheet'));
        expect(sheet.getByText(/^(Cancelled|Completed)$/).textContent).toBe(label);
        fireEvent.click(sheet.getByTestId('order-detail-dismiss'));
        await settle();
      }
      listOrders.mockClear();
      fireEvent.click(screen.getByTestId(`orders-row-${old.id}-status-chip`));
      await settle();
      expect(listOrders).toHaveBeenNthCalledWith(1, context, { page: 1, perPage: 25, status: filter });
    });
});

describe('The store copy of an open till sale', () => {
  const mine: PosOrder = { ...sale('Red hat', 'applied'), serverRefs: { orderId: 'order_9', totalMinor: 1200 } };
  const order = storeOrder(9, { clientOrderId: mine.id, totalMinor: 1200, refunds: [{ id: 'refund_1', amountMinor: 300 }] });

  beforeEach(() => {
    withSales(mine);
    vi.mocked(useLocalSearchParams).mockReturnValueOnce({ saleId: mine.id });
    connector.getOrders = vi.fn().mockResolvedValue([order]);
  });

  it('opens immediately, then reads a missing order once after the page settles and shows its refund and Net Payment', async () => {
    let finish!: (answer: StoreOrderPage) => void;
    listOrders.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    await mount();
    expect(screen.getByTestId('order-detail-sheet').textContent).toContain(orderReference(mine));
    expect(screen.queryByTestId('order-refunds')).toBeNull();
    expect(connector.getOrders).not.toHaveBeenCalled();
    await act(async () => finish(page([storeOrder(1)], { total: 30, hasMore: true })));
    await settle();
    expect(connector.getOrders).toHaveBeenCalledExactlyOnceWith(expect.anything(), [order.id]);
    expect(screen.getByTestId('order-refunds-card-0-amount').textContent).toBe(`−${formatMoney({ amount: 300, currency: 'EUR' })}`);
    expect(screen.getByTestId('order-detail-net-payment').textContent).toBe(formatMoney({ amount: 900, currency: 'EUR' }));
    expect(screen.getByTestId('orders-count').textContent).toBe('Showing 1 of 30');
    expect(screen.queryByTestId('orders-row-order_9')).toBeNull();
  });

  it('uses the listed sale without another read', async () => {
    listOrders.mockResolvedValue(page([order]));
    await mount();
    expect(screen.getByTestId('order-refunds')).toBeTruthy();
    expect(connector.getOrders).not.toHaveBeenCalled();
  });

  it('does not read a pending sale', async () => {
    withSales({ ...mine, syncStatus: 'pending' });
    await mount();
    expect(screen.getByTestId('order-detail-sheet')).toBeTruthy();
    expect(connector.getOrders).not.toHaveBeenCalled();
  });

  it('waits offline and reads once when the network returns', async () => {
    vi.mocked(useNetworkOnline).mockReturnValue(false);
    const view = await mount();
    expect(connector.getOrders).not.toHaveBeenCalled();
    vi.mocked(useNetworkOnline).mockReturnValue(true);
    view.rerender(<><OrdersScreen /><PortalHost /></>);
    await settle();
    expect(connector.getOrders).toHaveBeenCalledExactlyOnceWith(expect.anything(), [order.id]);
    expect(screen.getByTestId('order-refunds')).toBeTruthy();
  });

  it('reads again after a failure once the network has been away and is back', async () => {
    connector.getOrders = vi.fn().mockRejectedValueOnce(new Error('Read failed')).mockResolvedValue([order]);
    const view = await mount();
    expect(connector.getOrders).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('order-refunds')).toBeNull();
    for (const online of [false, true]) {
      vi.mocked(useNetworkOnline).mockReturnValue(online);
      view.rerender(<><OrdersScreen /><PortalHost /></>);
      await settle();
    }
    expect(connector.getOrders).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('order-refunds')).toBeTruthy();
  });

  it('stays closed when a late read answers', async () => {
    let finish!: (orders: StoreOrder[]) => void;
    connector.getOrders = vi.fn(() => new Promise<StoreOrder[]>(resolve => { finish = resolve; }));
    await mount();
    expect(connector.getOrders).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTestId('order-detail-dismiss'));
    await settle();
    await act(async () => finish([order]));
    expect(screen.queryByTestId('order-detail-sheet')).toBeNull();
    expect(screen.queryByTestId('store-order-detail-sheet')).toBeNull();
  });

  it('ignores an answer for another till sale', async () => {
    connector.getOrders = vi.fn().mockResolvedValue([{ ...order, clientOrderId: 'another-sale' }]);
    await mount();
    expect(connector.getOrders).toHaveBeenCalledOnce();
    expect(screen.getByTestId('order-detail-sheet').textContent).toContain(orderReference(mine));
    expect(screen.queryByTestId('order-refunds')).toBeNull();
    expect(screen.queryByTestId('order-detail-net-payment')).toBeNull();
  });

  it('keeps the sheet without refunds after a failure and does not repeat the read on a list refresh', async () => {
    connector.getOrders = vi.fn().mockRejectedValue(new Error('Read failed'));
    listOrders.mockResolvedValue(page([storeOrder(1)], { total: 30 }));
    await mount();
    fireEvent.click(screen.getByTestId('orders-refresh'));
    await settle();
    expect(listOrders).toHaveBeenCalledTimes(2);
    expect(connector.getOrders).toHaveBeenCalledOnce();
    expect(screen.getByTestId('order-detail-sheet')).toBeTruthy();
    expect(screen.queryByTestId('order-refunds')).toBeNull();
    expect(screen.queryByTestId('order-detail-net-payment')).toBeNull();
  });

  const since: StoreOrder = { ...order, refunds: [...order.refunds, { id: 'refund_2', amountMinor: 200 }] };
  const sync = async () => { fireEvent.click(screen.getByTestId('order-detail-sync')); await settle(); };
  const refunded = () => screen.getByTestId('order-detail-refunded').textContent;
  const minus = (amount: number) => `−${formatMoney({ amount, currency: 'EUR' })}`;

  it.each([['on the listed page', order], ['outside it', storeOrder(1)]])('Sync shows a refund made since on a sale %s', async (_where, listed) => {
    sessionState.session!.capabilities = { orderCreate: 1, pluginContract: PARTIAL_REFUND_PLUGIN_CONTRACT };
    listOrders.mockResolvedValue(page([listed]));
    await mount();
    expect(refunded()).toBe(minus(300));
    const reads = vi.mocked(connector.getOrders!).mockClear().mockResolvedValue([since]).mock.calls;
    await sync();
    const kinds = reads.map(([context, ids]) => `${ids} ${(context as { signal?: AbortSignal }).signal ? 'refunds' : 'order'}`);
    expect(new Set(kinds)).toEqual(new Set([`${order.id} order`, `${order.id} refunds`]));
    expect(refunded()).toBe(minus(500));
  });

  it.each([['no answer', () => Promise.reject(new Error('offline'))], ['no order', async () => []],
    ["another sale's order", async () => [{ ...since, clientOrderId: 'another-sale' }]]])('Sync with %s fails and keeps the copy', async (_name, answer) => {
    await mount();
    vi.mocked(connector.getOrders!).mockImplementation(answer);
    await sync();
    expect([!!screen.queryByTestId('order-sync-failed'), refunded()]).toEqual([true, minus(300)]);
  });

  it('the late answer of the opening read does not replace the copy Sync got', async () => {
    let late!: (orders: StoreOrder[]) => void;
    connector.getOrders = vi.fn().mockReturnValueOnce(new Promise(resolve => { late = resolve; })).mockResolvedValue([since]);
    await mount().then(sync);
    await act(async () => late([order]));
    expect(refunded()).toBe(minus(500));
  });

  it('a late Sync answer leaves the sale the browser has moved on to its own read', async () => {
    const next: PosOrder = { ...sale('Blue hat', 'applied'), serverRefs: { orderId: 'order_8', totalMinor: 1200 } };
    const nextOrder = storeOrder(8, { clientOrderId: next.id, totalMinor: 1200, refunds: [{ id: 'refund_8', amountMinor: 100 }] });
    withSales(mine, next);
    const answers: Record<string, (orders: StoreOrder[]) => void> = {};
    window.history.pushState({ id: 'orders' }, '', `/orders?saleId=${mine.id}`);
    try {
      await mount();
      vi.mocked(connector.getOrders!).mockImplementation((_context, ids) => new Promise(resolve => { answers[ids[0]] ??= resolve; }));
      await sync();
      window.history.pushState({ id: 'orders' }, '', `/orders?saleId=${next.id}`);
      await act(async () => { window.dispatchEvent(new PopStateEvent('popstate')); });
      await settle();
      expect(screen.getByTestId('order-detail-sheet').textContent).toContain(orderReference(next));
      await act(async () => answers.order_9([since]));
      await act(async () => answers.order_8([nextOrder]));
      expect(refunded()).toBe(minus(100));
    } finally { window.history.pushState(null, '', '/'); }
  });

  it.each(['applied', 'pending'] as const)('pictures follow the till line id, not the place in the store copy (%s)', async (syncStatus) => {
    withSales({ ...mine, syncStatus, lines: [mine.lines[0], { ...mine.lines[0], id: 'cap' }] });
    const lines = ['cap', mine.lines[0].id].map(clientLineId => ({ ...order.lines[0], id: `line_${clientLineId}`, clientLineId }));
    listOrders.mockResolvedValue(page(syncStatus === 'applied' ? [{ ...order, lines }] : []));
    billingFetch.mockResolvedValue(billingAnswer([{ id: order.id, items: [{ id: 'line_cap', thumbnail: 'https://store.test/cap.jpg' }] }]));
    await mount();
    expect([0, 1].map(index => !!screen.queryByTestId(`order-detail-line-image-${index}`))).toEqual([false, syncStatus === 'applied']);
  });

  it('names Medusa Admin only once the copy with the sold figures is read', async () => {
    sessionState.session!.capabilities = { orderCreate: 1, orderRefund: 1, pluginContract: PARTIAL_REFUND_PLUGIN_CONTRACT } as ServerCapabilities;
    const pos_refunds = { find: () => ({ $: new BehaviorSubject([]) }), count: () => ({ $: new BehaviorSubject(0) }) };
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), orders: { database: { collections: { pos_refunds } } } as never });
    const plain = { ...order, refunds: [], lines: [{ ...order.lines[0], clientLineId: mine.lines[0].id }] };
    listOrders.mockResolvedValue(page([plain]));
    connector.getOrders = vi.fn().mockRejectedValue(new Error('offline'));
    await mount();
    expect(screen.queryByTestId('order-refund-admin')).toBeNull();
    vi.mocked(connector.getOrders!).mockImplementation(async () => [{ ...plain }]);
    await sync();
    expect(screen.getByTestId('order-refund-admin').textContent).toBe('Refund it in Medusa Admin.');
  });

  describe('when it could not be read', () => {
    const next: PosOrder = { ...sale('Blue hat', 'applied'), serverRefs: { orderId: 'order_8', totalMinor: 1200 } };
    const unread = () => screen.queryByTestId('order-store-unread') !== null;
    const press = async (id: string) => { fireEvent.click(screen.getByTestId(id)); await settle(); };
    const tryAgain = () => press('order-store-unread-retry');
    const reads = () => vi.mocked(connector.getOrders!).mock.calls.length;
    const failing = () => { connector.getOrders = vi.fn().mockRejectedValue(new Error('Read failed')); };
    // Holds each read until the test answers it, in the order they were sent.
    const holdReads = () => {
      const held: { answer: (orders: StoreOrder[]) => Promise<void>; fail: () => Promise<void> }[] = [];
      const read = () => new Promise<StoreOrder[]>((resolve, reject) => {
        held.push({ answer: orders => act(async () => resolve(orders)), fail: () => act(async () => reject(new Error('Read failed'))) });
      });
      if (connector.getOrders) vi.mocked(connector.getOrders).mockImplementation(read);
      return held;
    };
    const browseTo = async (id: string) => {
      window.history.pushState({ id: 'orders' }, '', `/orders?saleId=${id}`);
      await act(async () => { window.dispatchEvent(new PopStateEvent('popstate')); });
      await settle();
    };
    const network = async (view: Awaited<ReturnType<typeof mount>>, online: boolean) => {
      vi.mocked(useNetworkOnline).mockReturnValue(online);
      view.rerender(<><OrdersScreen /><PortalHost /></>);
      await settle();
    };
    beforeEach(() => { window.history.pushState({ id: 'orders' }, '', `/orders?saleId=${mine.id}`); });
    afterEach(() => { window.history.pushState(null, '', '/'); });

    it('says so among the other notices, with Try again', async () => {
      withSales({ ...mine, countedInClosureOf: 'reg_1' });
      failing();
      await mount();
      const notices = within(screen.getByTestId('order-detail-notices'));
      const notice = notices.getByTestId('order-store-unread');
      expect(notice.getAttribute('role')).toBe('alert');
      expect(within(notice).getByTestId('order-store-unread-title').textContent)
        .toBe("Couldn't read this order from the store. Its refunds and some actions are missing here.");
      expect(within(notice).getAllByRole('button').map(button => button.textContent)).toEqual(['Try again']);
      expect(notices.getByText(/^Recorded after the register closed/)).toBeTruthy();
    });

    it('Try again reads once per press, and the notice stays while the read runs and when it fails', async () => {
      failing();
      await mount();
      const held = holdReads();
      await tryAgain();
      await tryAgain();
      expect([reads(), unread()]).toEqual([2, true]);
      await held[0].fail();
      expect(unread()).toBe(true);
      await tryAgain();
      expect(reads()).toBe(3);
      await held[1].answer([order]);
      expect([unread(), refunded()]).toEqual([false, minus(300)]);
    });

    it('a Try again that worked brings Edit, Refund and Re-open', async () => {
      sessionState.session!.capabilities = { orderCreate: 1, orderRefund: 1, pluginContract: 31 } as ServerCapabilities;
      const pos_refunds = { find: () => ({ $: new BehaviorSubject([]) }), count: () => ({ $: new BehaviorSubject(0) }) };
      vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), orders: { database: { collections: { pos_refunds } } } as never });
      billingFetch.mockImplementation(async url => url.endsWith('/permissions')
        ? Response.json({ permissions: { editProducts: true, editOrders: true } }) : billingAnswer([address('order_9', 'Old St 1')]));
      connector.orderEdit = { fields: ['billingAddress'], read: vi.fn(), update: vi.fn() };
      const line = { ...order.lines[0], clientLineId: mine.lines[0].id, totalMinor: 1200, subtotalMinor: 1200,
        soldTotalMinor: 1200, soldTaxMinor: 0, returnedQuantity: 0 };
      failing();
      await mount();
      const offered = () => [!!screen.queryByTestId('order-detail-tab-edit'),
        ...['Refund', 'Re-open'].map(name => !!screen.queryByRole('button', { name }))];
      expect(offered()).toEqual([false, false, false]);
      vi.mocked(connector.getOrders!).mockResolvedValue([{ ...order, refunds: [], lines: [line],
        payments: [{ id: 'pay_9', method: 'Cash', amountMinor: 1200 }] }]);
      await tryAgain();
      await settle();
      expect([unread(), ...offered()]).toEqual([false, true, true, true]);
    });

    it('goes when Sync read the copy; a failed Sync leaves it', async () => {
      failing();
      await mount();
      await sync();
      expect([!!screen.queryByTestId('order-sync-failed'), unread()]).toEqual([true, true]);
      vi.mocked(connector.getOrders!).mockResolvedValue([order]);
      await sync();
      expect([unread(), refunded()]).toEqual([false, minus(300)]);
      // With a copy, a failed Sync shows its toast only.
      vi.mocked(connector.getOrders!).mockRejectedValue(new Error('Read failed'));
      await sync();
      expect([!!screen.queryByTestId('order-sync-failed'), unread(), refunded()]).toEqual([true, false, minus(300)]);
    });

    it('a list refresh, a search or a filter reads nothing again, and the notice goes once the list holds the sale', async () => {
      connector.orderFilters = ['status'];
      failing();
      listOrders.mockResolvedValue(page([storeOrder(1, { status: 'pending' })], { total: 30 }));
      await mount();
      await press('orders-refresh');
      await press('orders-row-order_1-status-chip');
      fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'hat' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect([listOrders.mock.calls.length, reads(), unread()]).toEqual([4, 1, true]);
      listOrders.mockResolvedValue(page([order]));
      await press('orders-refresh');
      expect([reads(), unread(), refunded()]).toEqual([1, false, minus(300)]);
    });

    it('goes offline, and comes back only when the read on returning fails', async () => {
      failing();
      const view = await mount();
      await network(view, false);
      await sync();
      expect([!!screen.queryByTestId('order-sync-failed'), unread()]).toEqual([true, false]);
      const held = holdReads();
      await network(view, true);
      expect([held.length, unread()]).toEqual([1, false]);
      await held[0].fail();
      expect(unread()).toBe(true);
    });

    it('a failed Sync before the list has answered brings it, until the first read starts', async () => {
      let finish!: (answer: StoreOrderPage) => void;
      listOrders.mockReturnValue(new Promise(resolve => { finish = resolve; }));
      failing();
      await mount();
      await sync();
      expect(unread()).toBe(true);
      const held = holdReads();
      await act(async () => finish(page([storeOrder(1)])));
      await settle();
      expect([held.length, unread()]).toEqual([1, false]);
      // A Sync that fails while the first read runs leaves the answer to that read.
      await sync();
      await held[1].fail();
      expect(unread()).toBe(false);
      await held[0].fail();
      expect(unread()).toBe(true);
    });

    it('says nothing when the store has no such order, also when Try again or Sync finds that out', async () => {
      connector.getOrders = vi.fn().mockResolvedValue([]);
      await mount();
      expect([reads(), unread()]).toEqual([1, false]);
      for (const again of [tryAgain, sync]) {
        cleanup();
        vi.mocked(useLocalSearchParams).mockReturnValueOnce({ saleId: mine.id });
        connector.getOrders = vi.fn().mockRejectedValueOnce(new Error('Read failed')).mockResolvedValue([]);
        await mount();
        expect(unread()).toBe(true);
        await again();
        expect([reads(), unread()]).toEqual([2, false]);
      }
    });

    it('says nothing without getOrders', async () => {
      connector.getOrders = null;
      await mount();
      expect(screen.getByTestId('order-detail-sheet')).toBeTruthy();
      expect(unread()).toBe(false);
    });

    it.each([['Try again', tryAgain], ['Sync', sync]])('a late failure of %s changes nothing on the sale opened since', async (_name, again) => {
      withSales(mine, next);
      failing();
      await mount();
      const held = holdReads();
      await again();
      await browseTo(next.id);
      expect([held.length, unread()]).toEqual([2, false]);
      await held[1].answer([]);
      await held[0].fail();
      expect(screen.getByTestId('order-detail-sheet').textContent).toContain(orderReference(next));
      expect(unread()).toBe(false);
    });

    it.each([['Try again', tryAgain], ['Sync', sync]])('a late answer of %s changes nothing once its sale was closed and opened again', async (_name, again) => {
      failing();
      await mount();
      const held = holdReads();
      await again();
      await press('order-detail-dismiss');
      await browseTo(mine.id);
      expect([held.length, unread()]).toEqual([2, false]);
      await held[1].fail();
      await held[0].answer([order]);
      expect([unread(), screen.queryByTestId('order-refunds')]).toEqual([true, null]);
    });
  });
});

describe('Sync a saved store order (AUDIT 18)', () => {
  const updated = storeOrder(1, { status: 'requires_action', totalMinor: 4200 });
  const sync = () => screen.getByTestId('order-detail-sync');
  const warning = () => screen.queryByTestId('store-order-sync-failed');
  async function open(getOrders: typeof connector.getOrders) {
    connector.getOrders = getOrders;
    listOrders.mockResolvedValue(page([storeOrder(1), storeOrder(2)], { total: 30, hasMore: true }));
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Open order #1001' }));
    await settle();
  }

  it('Y1 reads just the open order and updates View, JSON and its row in place', async () => {
    const capabilities = { orderCreate: 1, pluginContract: 5 };
    sessionState.session!.capabilities = capabilities;
    await open(vi.fn().mockResolvedValue([updated]));
    fireEvent.click(sync());
    await settle();
    expect(connector.getOrders).toHaveBeenCalledExactlyOnceWith({ ...context, capabilities }, ['order_1']);
    const sheet = within(screen.getByTestId('store-order-detail-sheet'));
    const total = formatMoney({ amount: 4200, currency: 'EUR' });
    expect(sheet.getByTestId('order-detail-status').textContent).toBe('On hold');
    expect(sheet.getByTestId('order-detail-totals').textContent).toContain(total);
    expect(cell('order_1', 'status')).toBe('On hold');
    expect(cell('order_1', 'total')).toBe(total);
    expect(screen.getByTestId('orders-count').textContent).toBe('Showing 2 of 30');
    expect(listOrders).toHaveBeenCalledOnce();
    fireEvent.click(sheet.getByTestId('store-order-tab-json'));
    fireEvent.click(sheet.getByTestId('store-order-json-mode'));
    expect(JSON.parse(sheet.getByTestId('store-order-json-raw').textContent!)).toMatchObject({ totalMinor: 4200, status: 'requires_action' });
  });

  it('rereads page 1 when Sync completes a Pending order and keeps its sheet open', async () => {
    const pending = storeOrder(1, { status: 'pending' });
    const other = storeOrder(2, { status: 'pending' });
    connector.getOrders = vi.fn().mockResolvedValue([storeOrder(1)]);
    listOrders.mockResolvedValue(page([other], { total: 2, hasMore: true }));
    await mount();
    fireEvent.click(screen.getByTestId('orders-row-order_2-status-chip'));
    await settle();
    listOrders.mockResolvedValueOnce(page([pending], { total: 2 }));
    fireEvent.click(screen.getByTestId('orders-load-more'));
    await settle();
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 2, perPage: 25, status: 'pending' });
    expect(screen.getByTestId('orders-count').textContent).toBe('Showing 2 of 2');
    fireEvent.click(screen.getByRole('button', { name: 'Open order #1001' }));
    await settle();

    let finish!: (answer: StoreOrderPage) => void;
    listOrders.mockClear().mockImplementationOnce(() => new Promise<StoreOrderPage>(resolve => { finish = resolve; }));
    fireEvent.click(sync());
    await settle();
    expect(listOrders).toHaveBeenCalledExactlyOnceWith(context, { page: 1, perPage: 25, status: 'pending' });
    expect(cell('order_1', 'status')).toBe('Completed');
    expect(sync().getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => finish(page([other], { total: 1 })));
    expect(screen.queryByTestId('orders-row-order_1')).toBeNull();
    expect(screen.getByTestId('orders-count').textContent).toMatch(/^Showing 1 of \d$/);
    expect(within(screen.getByTestId('store-order-detail-sheet')).getByTestId('order-detail-status').textContent).toBe('Completed');
  });

  it('updates the row without rereading the list when Sync still matches Status', async () => {
    connector.getOrders = vi.fn().mockResolvedValue([storeOrder(1, { totalMinor: 4200 })]);
    listOrders.mockResolvedValue(page([storeOrder(1)]));
    await mount();
    fireEvent.click(screen.getByTestId('orders-row-order_1-status-chip'));
    await settle();
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 1, perPage: 25, status: 'completed' });
    fireEvent.click(screen.getByRole('button', { name: 'Open order #1001' }));
    await settle();
    listOrders.mockClear();
    fireEvent.click(sync());
    await settle();
    expect(cell('order_1', 'total')).toBe(formatMoney({ amount: 4200, currency: 'EUR' }));
    expect(listOrders).not.toHaveBeenCalled();
  });

  it('Y2 reads the note again for the open order', async () => {
    billingFetch.mockResolvedValueOnce(billingAnswer([{ id: 'order_1', metadata: { tally_note: 'Old note' } }]))
      .mockResolvedValueOnce(billingAnswer([{ id: 'order_1', metadata: { tally_note: 'New note' } }]));
    await open(vi.fn().mockResolvedValue([updated]));
    expect(screen.getByTestId('store-order-detail-note-text').textContent).toBe('Old note');
    fireEvent.click(sync());
    await settle();
    expect(screen.getByTestId('store-order-detail-note-text').textContent).toBe('New note');
  });

  it('Y3 disables Sync until the read finishes', async () => {
    let finish!: () => void;
    await open(vi.fn(() => new Promise<StoreOrder[]>(resolve => { finish = () => resolve([updated]); })));
    fireEvent.click(sync());
    expect(sync().getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(sync());
    expect(connector.getOrders).toHaveBeenCalledOnce();
    await act(async () => finish());
    expect(sync().getAttribute('aria-disabled')).not.toBe('true');
  });

  it('Y4 keeps the copy on failure or a missing order and clears the warning on Sync or after six seconds', async () => {
    await open(vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([storeOrder(2)]));
    for (let attempt = 0; attempt < 2; attempt++) {
      fireEvent.click(sync());
      expect(warning()).toBeNull();
      await settle();
      expect(screen.getByTestId('order-detail-status').textContent).toBe('Completed');
      expect(cell('order_1', 'total')).toBe(formatMoney({ amount: 1500, currency: 'EUR' }));
      const toast = within(screen.getByTestId('store-order-detail-sheet')).getByTestId('store-order-sync-failed');
      expect(toast.getAttribute('role')).toBe('alert');
      expect(toast.textContent).toContain("Couldn't refresh this order.");
      expect(toast.textContent).toContain('The copy on this device is unchanged. Check your connection and try again.');
      await act(async () => { await vi.advanceTimersByTimeAsync(5999); });
      expect(warning()).toBeTruthy();
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(warning()).toBeNull();
  });

  it('Y5 reports an unauthorized read and keeps the copy', async () => {
    await open(vi.fn().mockRejectedValue(new ConnectorUnauthorizedError('unauthorized', 401)));
    fireEvent.click(sync());
    await settle();
    expect(sessionState.reportUnauthorized).toHaveBeenCalledExactlyOnceWith();
    expect(screen.getByTestId('order-detail-status').textContent).toBe('Completed');
    expect(cell('order_1', 'status')).toBe('Completed');
  });

  it('Y6 refreshes a linked order without adding it to the table', async () => {
    vi.mocked(useLocalSearchParams).mockReturnValueOnce({ orderId: 'order_1' });
    connector.getOrders = vi.fn().mockResolvedValueOnce([storeOrder(1)]).mockResolvedValueOnce([updated]);
    listOrders.mockResolvedValue(page([storeOrder(2)]));
    await mount();
    fireEvent.click(sync());
    await settle();
    expect(screen.getByTestId('order-detail-status').textContent).toBe('On hold');
    expect(screen.queryByTestId('orders-row-order_1')).toBeNull();
    expect(screen.getByTestId('orders-row-order_2')).toBeTruthy();
  });

  it('Y9 reads the refund copy again, so Refund offers what the store has now', async () => {
    sessionState.session!.capabilities = { orderCreate: 1, pluginContract: PARTIAL_REFUND_PLUGIN_CONTRACT };
    await open(vi.fn().mockResolvedValue([updated]));
    const refundReads = () => vi.mocked(connector.getOrders!).mock.calls.filter(([context]) => (context as { signal?: AbortSignal }).signal !== undefined).length;
    expect(refundReads()).toBe(1);
    fireEvent.click(sync());
    await settle();
    expect(refundReads()).toBe(2);
  });

  it('Y10 dates a refund that only the sheet\'s fresh copy knows', async () => {
    sessionState.session!.capabilities = { orderCreate: 1, pluginContract: PARTIAL_REFUND_PLUGIN_CONTRACT };
    billingFetch.mockImplementation(async url => url.includes('payment_collections.payments.refunds.created_at')
      ? Response.json({ order: { payment_collections: [{ payments: [{ refunds: [{ id: 'ref_new', created_at: '2026-11-20T10:00:00.000Z' }] }] }] } })
      : billingAnswer([]));
    // The list was read before the refund was made on another till.
    connector.getOrders = vi.fn().mockResolvedValue([storeOrder(1, { clientOrderId: 'sale-1', refunds: [{ id: 'ref_new', amountMinor: 500 }] })]);
    listOrders.mockResolvedValue(page([storeOrder(1, { clientOrderId: 'sale-1' })]));
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Open order #1001' }));
    await settle();
    await settle();
    expect(screen.getByTestId('store-order-refunds-card-0-title').textContent).toBe('Refund #ref_new');
    expect(screen.getByTestId('store-order-refunds-card-0-date')).toBeTruthy();
  });

  it('Y7 hides Sync without getOrders', async () => {
    await open(null);
    expect(within(screen.getByTestId('store-order-detail-sheet')).queryByTestId('order-detail-sync')).toBeNull();
  });

  it('Y8 ignores a failure after another order opens', async () => {
    let fail!: () => void;
    await open(vi.fn(() => new Promise<StoreOrder[]>((_, reject) => { fail = () => reject(new Error('offline')); })));
    fireEvent.click(sync());
    fireEvent.click(screen.getByTestId('store-order-dismiss'));
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Open order #1002' }));
    await settle();
    await act(async () => fail());
    expect(sync().getAttribute('aria-disabled')).not.toBe('true');
    expect(warning()).toBeNull();
  });
});

describe('An open store order the list drops', () => {
  const hats = (quantity: number) => storeOrder(1, { totalMinor: quantity * 250,
    lines: [{ id: 'line_1', name: 'Red hat', quantity, subtotalMinor: quantity * 250, subtotalTaxMinor: 0, totalMinor: quantity * 250, taxMinor: 0 }] });
  const money = (quantity: number) => formatMoney({ amount: quantity * 250, currency: 'EUR' });
  const totals = () => within(screen.getByTestId('store-order-detail-sheet')).getByTestId('order-detail-totals').textContent;
  const sync = async () => { fireEvent.click(screen.getByTestId('order-detail-sync')); await settle(); };
  const press = async (name: string) => { fireEvent.click(screen.getByRole('button', { name })); await settle(); };
  const close = async () => { fireEvent.click(screen.getByTestId('store-order-dismiss')); await settle(); };
  async function list(...orders: StoreOrder[]) {
    listOrders.mockResolvedValue(page(orders));
    fireEvent.click(screen.getByTestId('orders-refresh'));
    await settle();
  }
  async function open(from: 'the list' | 'its address') {
    connector.getOrders = vi.fn().mockResolvedValue([hats(3)]);
    listOrders.mockResolvedValue(page(from === 'the list' ? [hats(2), storeOrder(2)] : [storeOrder(2)]));
    if (from === 'its address') vi.mocked(useLocalSearchParams).mockReturnValueOnce({ orderId: 'order_1' });
    await mount();
    if (from === 'the list') await press('Open order #1001').then(sync);
    expect(totals()).toContain(money(3));
  }

  it.each(['the list', 'its address'] as const)("opened from %s keeps the list's newer copy", async (from) => {
    await open(from);
    await list(hats(5), storeOrder(2));
    expect(totals()).toContain(money(5));
    await list(storeOrder(2));
    expect(screen.queryByTestId('orders-row-order_1')).toBeNull();
    expect(totals()).toContain(money(5));
    expect(totals()).not.toContain(money(3));
  });

  it.each(['the list', 'its address'] as const)('opened from %s, one read of the order serves a refresh and the drop', async (from) => {
    await open(from);
    await list(hats(5), storeOrder(2));
    await list(storeOrder(2));
    expect(connector.getOrders).toHaveBeenCalledOnce();
  });

  it('shows a Sync answer that arrives after the list dropped it', async () => {
    await open('the list');
    let finish!: (orders: StoreOrder[]) => void;
    vi.mocked(connector.getOrders!).mockReturnValue(new Promise(resolve => { finish = resolve; }));
    await sync();
    await list(hats(5), storeOrder(2));
    await list(storeOrder(2));
    await act(async () => finish([hats(7)]));
    expect(totals()).toContain(money(7));
  });

  it('keeps the read copy of an order the list never held', async () => {
    await open('its address');
    await list(storeOrder(3));
    expect(totals()).toContain(money(3));
    expect(connector.getOrders).toHaveBeenCalledOnce();
  });

  it('shows the next order opened its own copy', async () => {
    await open('the list');
    await list(hats(5), storeOrder(2));
    await close();
    await press('Open order #1002');
    await list(storeOrder(3));
    expect(totals()).toContain(formatMoney({ amount: 1500, currency: 'EUR' }));
    expect(totals()).not.toContain(money(5));
  });

  it("the browser's Forward to an order dropped since shows the list's last copy without a read", async () => {
    window.history.pushState({ id: 'orders' }, '', '/orders?orderId=order_1');
    try {
      await open('its address');
      await list(hats(5), storeOrder(2));
      await close();
      await list(storeOrder(2));
      await act(async () => { window.dispatchEvent(new PopStateEvent('popstate')); });
      await settle();
      expect(totals()).toContain(money(5));
      expect(connector.getOrders).toHaveBeenCalledOnce();
    } finally { window.history.pushState(null, '', '/'); }
  });
});

// v2's Re-open (row 10.3), Medusa's way: a new sale with the order's lines, started by the Sale screen (lib/reopen-order.ts).
describe('Reopen a store order (row 10.3)', () => {
  const sheet = (onReopen?: (order: StoreOrder) => void) => render(<><StoreOrderDetailSheet order={storeOrder(4)}
    onClose={vi.fn()} formatDate={formatDate} onReopen={onReopen} /><PortalHost /></>);

  it('shows Reopen and hands it the order', async () => {
    const onReopen = vi.fn();
    sheet(onReopen);
    await settle();
    fireEvent.click(within(screen.getByTestId('store-order-detail-sheet')).getByRole('button', { name: 'Re-open' }));
    expect(onReopen).toHaveBeenCalledWith(storeOrder(4));
  });

  it('has no Reopen without onReopen', async () => {
    sheet();
    await settle();
    expect(screen.getByTestId('store-order-detail-sheet')).toBeTruthy();
    expect(screen.queryByTestId('order-detail-reopen')).toBeNull();
    expect(screen.queryByText('Re-open')).toBeNull();
  });

  it.each([['O1', false], ['O2', true]] as const)('%s gates Edit on editOrders=%s and O3 keeps Re-open', async (_case, editOrders) => {
    sessionState.session = { ...sessionState.session!, capabilities: { orderCreate: 1, pluginContract: 31 } };
    const permissions = 'https://store.test/tally/v1/permissions';
    billingFetch.mockImplementation(async url => url === permissions
      ? new Response(JSON.stringify({ permissions: { editProducts: true, editOrders } })) : billingAnswer([]));
    const placed = storeOrder(3);
    listOrders.mockResolvedValue(page([placed]));
    await mount();
    expect(billingFetch).toHaveBeenCalledWith(permissions, expect.anything());
    fireEvent.click(screen.getByRole('button', { name: 'Open order #1003' }));
    await settle();
    const sheet = within(screen.getByTestId('store-order-detail-sheet'));
    expect(!!sheet.queryByTestId('store-order-tab-edit')).toBe(editOrders);
    fireEvent.click(sheet.getByRole('button', { name: 'Re-open' }));
    await settle();
    expect(screen.queryByTestId('store-order-detail-sheet')).toBeNull();
    expect(takeReopen(sessionState.session!.baseUrl)).toEqual(placed);
  });

  it.each([['listed', true], ['not on the loaded page', true], ['listed', false]] as const)(
    "this till's own sale, %s, has Edit on editOrders=%s and View follows a saved address", async (where, editOrders) => {
      const [mine, next] = [9, 8].map((n): PosOrder => ({ ...sale(`Hat ${n}`, 'applied'), serverRefs: { orderId: `order_${n}`, totalMinor: 1200 },
        customer: { id: 'ada', name: 'Ada', billing: { address1: 'Old St 1' } } }));
      const copies = [storeOrder(9, { clientOrderId: mine.id }), storeOrder(8, { clientOrderId: next.id })];
      sessionState.session = { ...sessionState.session!, capabilities: { orderCreate: 1, pluginContract: 31 } };
      let street = 'Old St 1', gate = Promise.resolve(), open = () => {};
      billingFetch.mockImplementation(async url => url.endsWith('/permissions') ? Response.json({ permissions: { editProducts: true, editOrders } })
        : billingAnswer([address('order_9', street), address('order_8', 'Next St 8')]));
      withSales(mine, next);
      listOrders.mockResolvedValue(page(where === 'listed' ? copies : []));
      const getOrders = connector.getOrders = vi.fn(async (_context: unknown, ids: readonly string[]) =>
        (ids[0] === 'order_9' ? gate : Promise.resolve()).then(() => copies.filter(({ id }) => ids.includes(id))));
      const snapshot = () => ({ billingAddress: { address1: street }, readOnly: {} });
      connector.orderEdit = { fields: ['billingAddress'], read: async () => snapshot(), update: async () => ({ status: 'saved', snapshot: snapshot() }) };
      const save = async (value: string) => {
        fireEvent.click(screen.getByTestId('order-detail-tab-edit'));
        await settle();
        street = value;
        fireEvent.change(screen.getByTestId('order-detail-edit-form-billing-fields-address1'), { target: { value } });
        fireEvent.click(screen.getByTestId('order-detail-edit-form-billing-save'));
        await settle();
      };
      vi.mocked(useLocalSearchParams).mockReturnValueOnce({ saleId: mine.id });
      window.history.pushState({ id: 'orders' }, '', `/orders?saleId=${mine.id}`);
      try {
        await mount();
        expect([!!screen.queryByTestId('order-detail-sheet'), !!screen.queryByTestId('order-detail-tab-edit')]).toEqual([true, editOrders]);
        if (!editOrders) return;
        getOrders.mockClear();
        await save('New St 2');
        expect(new Set(getOrders.mock.calls.map(([, ids]) => ids.join()))).toEqual(new Set(['order_9']));
        fireEvent.click(screen.getByTestId('order-detail-tab-view'));
        expect(screen.getByTestId('order-detail-billing').textContent).toContain('New St 2');
        if (where === 'listed') expect(cell(mine.id, 'billing')).toContain('New St 2');
        // JSON keeps the sale as it was sent.
        fireEvent.click(screen.getByTestId('order-detail-tab-json'));
        fireEvent.click(screen.getByTestId('order-detail-json-mode'));
        expect(JSON.parse(screen.getByTestId('order-detail-json-raw').textContent!).customer.billing).toEqual({ address1: 'Old St 1' });
        gate = new Promise(resolve => { open = resolve; });
        await save('Late St 3');
        window.history.pushState({ id: 'orders' }, '', `/orders?saleId=${next.id}`);
        await act(async () => { window.dispatchEvent(new PopStateEvent('popstate')); });
        await act(async () => open());
        await settle();
        expect(screen.getByTestId('order-detail-sheet').textContent).toContain(orderReference(next));
        expect(screen.getByTestId('order-detail-billing').textContent).toContain('Next St 8');
      } finally { window.history.pushState(null, '', '/'); }
    });

  it.each([['own', 35], ['own', 34], ['store', 35], ['store', 34]] as const)(
    'the note of an %s order at contract %i: saved from the Edit tab, or left alone', async (kind, contract) => {
      const mine: PosOrder = { ...sale('Hat', 'applied'), note: 'Ring', serverRefs: { orderId: 'order_9', totalMinor: 1200 } };
      const placed = storeOrder(9, kind === 'own' ? { clientOrderId: mine.id } : {});
      const [key, view, prefix] = kind === 'own' ? [mine.id, 'order-detail', 'order-detail'] : ['order_9', 'store-order-detail', 'store-order'];
      const form = `${prefix}-edit-form`;
      sessionState.session = { ...sessionState.session!, capabilities: { orderCreate: 1, pluginContract: contract } };
      let note = 'Ring';
      billingFetch.mockImplementation(async (url, init) => {
        if (url.endsWith('/permissions')) return Response.json({ permissions: { editProducts: true, editOrders: true } });
        if (!url.endsWith('/note')) return billingAnswer([{ ...address('order_9', 'Old St 1'), metadata: { tally_note: note } }]);
        if (init?.method === 'POST') note = JSON.parse(String(init.body)).note;
        return Response.json({ orderId: 'order_9', note });
      });
      if (kind === 'own') withSales(mine);
      listOrders.mockResolvedValue(page([placed]));
      connector.getOrders = vi.fn(async () => [placed]);
      connector.orderEdit = { fields: ['billingAddress'], read: async () => ({ billingAddress: { address1: 'Old St 1' } }), update: vi.fn() };
      await mount();
      fireEvent.click(within(screen.getByTestId(`orders-row-${key}`)).getByRole('button', { name: /^Open order / }));
      await settle();
      fireEvent.click(screen.getByTestId(`${prefix}-tab-edit`));
      await settle();
      expect(screen.getByTestId(`${form}-billing`)).toBeTruthy();
      const asked = () => billingFetch.mock.calls.filter(([url]) => url.endsWith('/note')).map(([url, init]) => [url, init?.method]);
      expect(!!screen.queryByTestId(`${form}-note`)).toBe(contract === 35);
      if (contract === 34) return expect(asked()).toEqual([]);
      fireEvent.change(screen.getByTestId(`${form}-note-input`), { target: { value: 'Knock' } });
      // The list answers without the order, as for one from a later page: the save must read the order itself.
      if (kind === 'store') listOrders.mockResolvedValue(page([]));
      fireEvent.click(screen.getByTestId(`${form}-note-save`));
      await settle();
      expect(asked()).toEqual(['GET', 'POST'].map(method => ['https://store.test/tally/v1/orders/order_9/note', method]));
      fireEvent.click(screen.getByTestId(`${prefix}-tab-view`));
      expect(screen.getByTestId(`${view}-note-text`).textContent).toBe('Knock');
      fireEvent.click(screen.getByTestId(`orders-row-${key}-note-icon`));
      expect(cell(key, 'note-text')).toBe('Knock');
    });

  describe.each(['own', 'store'] as const)('the saved note of an %s order, without waiting for a read', (kind) => {
    const [view, prefix] = kind === 'own' ? ['order-detail', 'order-detail'] : ['store-order-detail', 'store-order'];
    const form = `${prefix}-edit-form`;
    const row = (note: string, street = 'Old St 1') => billingAnswer([{ ...address('order_9', street), metadata: { tally_note: note } }]);
    /** Opens the order on its Edit tab. `details` answers the row-details reads and `noteRoute` the note's, once open. */
    async function openEdit() {
      const mine: PosOrder = { ...sale('Hat', 'applied'), note: 'Ring', serverRefs: { orderId: 'order_9', totalMinor: 1200 } };
      const placed = storeOrder(9, kind === 'own' ? { clientOrderId: mine.id } : {});
      const store = {
        details: async () => row('Ring'),
        noteRoute: async (body?: { note: string | null }) => Response.json({ orderId: 'order_9', note: body ? body.note : 'Ring' }),
      };
      sessionState.session = { ...sessionState.session!, capabilities: { orderCreate: 1, pluginContract: 35 } };
      billingFetch.mockImplementation(async (url, init) => url.endsWith('/permissions') ? Response.json({ permissions: { editProducts: true, editOrders: true } })
        : url.endsWith('/note') ? store.noteRoute(init?.body ? JSON.parse(String(init.body)) : undefined) : store.details());
      if (kind === 'own') withSales(mine);
      listOrders.mockResolvedValue(page([placed]));
      connector.getOrders = vi.fn(async () => [placed]);
      const read = vi.fn(async () => ({ billingAddress: { address1: 'Old St 1' } }));
      connector.orderEdit = { fields: ['billingAddress'], read, update: async () => ({ status: 'saved', snapshot: { billingAddress: { address1: 'New St 2' } } }) };
      await mount();
      const key = kind === 'own' ? mine.id : 'order_9';
      fireEvent.click(within(screen.getByTestId(`orders-row-${key}`)).getByRole('button', { name: /^Open order / }));
      await settle();
      const tab = async (name: string) => { fireEvent.click(screen.getByTestId(`${prefix}-tab-${name}`)); await settle(); };
      await tab('edit');
      const type = (value: string) => fireEvent.change(screen.getByTestId(`${form}-note-input`), { target: { value } });
      const save = async (value: string) => { type(value); fireEvent.click(screen.getByTestId(`${form}-note-save`)); await settle(); };
      const shown = async () => {
        await tab('view');
        const icon = screen.queryByTestId(`orders-row-${key}-note-icon`);
        if (icon && !screen.queryByTestId(`orders-row-${key}-note-text`)) fireEvent.click(icon);
        return [screen.queryByTestId(`${view}-note-text`)?.textContent, icon ? cell(key, 'note-text') : undefined];
      };
      return { store, read, key, tab, type, save, shown };
    }
    const failed = async () => billingAnswer([], 500), waiting = () => new Promise<Response>(() => {});

    it.each([
      ['succeeds', async () => row('Knock'), 'Knock', 'Knock'], ['answers 500', failed, 'Knock', 'Knock'],
      ['cannot reach the store', () => Promise.reject(new Error('offline')), 'Knock', 'Knock'], ['is still waiting', waiting, 'Knock', 'Knock'],
      ["brings another till's newer note", async () => row('Bell'), 'Knock', 'Bell'], ['fails after the note was cleared', failed, '', undefined],
    ] as const)('when the read after it %s', async (_name, details, to, expected) => {
      const { store, read, save, shown } = await openEdit();
      store.details = details;
      await save(to);
      expect(await shown()).toEqual([expected, expected]);
      // One for the tab and one for the save: the tab never opened again on a new connector.
      expect(read).toHaveBeenCalledTimes(2);
    });

    it('when a read sent before it answers last: only that read\'s other details land', async () => {
      const { store, key, tab, save, shown } = await openEdit();
      let answer!: (response: Response) => void;
      store.details = () => new Promise(resolve => { answer = resolve; });
      await tab('view');
      fireEvent.click(screen.getByTestId('order-detail-sync'));
      await settle();
      const answerEarlier = answer;
      expect(answerEarlier).toBeTypeOf('function');
      store.details = failed;
      await tab('edit');
      await save('Knock');
      await act(async () => answerEarlier(row('Ring', 'Late St 3')));
      await settle();
      expect(await shown()).toEqual(['Knock', 'Knock']);
      expect(screen.getByTestId(`${view}-billing`).textContent).toContain('Late St 3');
      expect(cell(key, 'billing')).toContain('Late St 3');
    });

    it.each([['conflict', { code: 'note_changed', note: 'Side door' }, 409], ['refusal', { code: 'forbidden' }, 403]])(
      'is not there after a %s', async (_name, body, status) => {
        const { store, tab, save, shown } = await openEdit();
        store.noteRoute = async () => Response.json(body, { status });
        await save('Knock');
        // The refused note is still unsaved, so leaving the tab asks first.
        await tab('view');
        fireEvent.click(screen.getByTestId('order-edit-discard-confirm'));
        await settle();
        expect(await shown()).toEqual(['Ring', 'Ring']);
      });

    it('keeps note text typed but not saved when an address is saved and the note cannot be read', async () => {
      const { store, type } = await openEdit();
      type('Knock');
      store.noteRoute = async () => Response.json({}, { status: 500 });
      fireEvent.change(screen.getByTestId(`${form}-billing-fields-address1`), { target: { value: 'New St 2' } });
      fireEvent.click(screen.getByTestId(`${form}-billing-save`));
      await settle();
      expect((screen.getByTestId(`${form}-note-input`) as HTMLTextAreaElement).value).toBe('Knock');
    });
  });

  it('a note the store never got stays on the sale and its receipt, marked as not sent', async () => {
    const mine: PosOrder = { ...sale('Hat', 'applied'), note: 'Ring', sentVersion: 6, serverRefs: { orderId: 'order_9', totalMinor: 1200 } };
    billingFetch.mockImplementation(async () => billingAnswer([address('order_9', 'Old St 1')]));
    withSales(mine);
    listOrders.mockResolvedValue(page([storeOrder(9, { clientOrderId: mine.id })]));
    await mount();
    await settle();
    fireEvent.click(within(screen.getByTestId(`orders-row-${mine.id}`)).getByRole('button', { name: /^Open order / }));
    await settle();
    expect(screen.getByTestId('order-detail-note-text').textContent).toBe('Ring');
    fireEvent.click(screen.getByTestId('order-detail-receipt'));
    await settle();
    expect(screen.getByTestId('receipt-note').textContent).toContain('Ring');
    expect(screen.getByTestId('receipt-note-not-sent')).toBeTruthy();
  });

  it("takes the order's own step back before Reopen leaves for the Sale screen", async () => {
    window.history.pushState({ id: 'sale' }, '', '/');
    window.history.pushState({ id: 'orders' }, '', '/orders');
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    try {
      listOrders.mockResolvedValue(page([storeOrder(3)]));
      await mount();
      fireEvent.click(screen.getByRole('button', { name: 'Open order #1003' }));
      await settle();
      fireEvent.click(within(screen.getByTestId('store-order-detail-sheet')).getByRole('button', { name: 'Re-open' }));
      await settle();
      expect(back).toHaveBeenCalledOnce();
      expect(router.dismissTo).not.toHaveBeenCalled();
      await act(async () => { window.dispatchEvent(new PopStateEvent('popstate')); });
      expect(router.dismissTo).toHaveBeenCalledExactlyOnceWith('/');
      takeReopen(sessionState.session!.baseUrl);
    } finally { back.mockRestore(); window.history.pushState(null, '', '/'); }
  });

  it('Reopen on a store order closes the sheet and asks the Sale screen to reopen it', async () => {
    const placed = storeOrder(3);
    listOrders.mockResolvedValue(page([placed]));
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Open order #1003' }));
    await settle();
    fireEvent.click(within(screen.getByTestId('store-order-detail-sheet')).getByRole('button', { name: 'Re-open' }));
    await settle();
    expect(screen.queryByTestId('store-order-detail-sheet')).toBeNull();
    expect(vi.mocked(router.dismissTo)).toHaveBeenCalledWith('/');
    expect(takeReopen(sessionState.session!.baseUrl)).toEqual(placed);
    expect(takeReopen(sessionState.session!.baseUrl)).toBeNull();
  });

  it('Reopen on this till’s applied sale closes the sheet and sends its store order to Sale', async () => {
    const mine = sale('Blue shirt', 'applied');
    const placed = storeOrder(3, { clientOrderId: mine.id });
    withSales(mine);
    listOrders.mockResolvedValue(page([placed]));
    await mount();
    fireEvent.click(screen.getByRole('button', { name: `Open order ${orderReference(mine)}` }));
    await settle();
    fireEvent.click(within(screen.getByTestId('order-detail-sheet')).getByRole('button', { name: 'Re-open' }));
    await settle();
    expect(screen.queryByTestId('order-detail-sheet')).toBeNull();
    expect(vi.mocked(router.dismissTo)).toHaveBeenCalledWith('/');
    expect(takeReopen(sessionState.session!.baseUrl)).toEqual(placed);
  });

  it.each([['pending', true], ['rejected', true], ['applied', false]] as const)(
    'hides Re-open in the till sheet for a %s sale with store order loaded=%s', async (status, loaded) => {
      const mine = sale('Blue shirt', status);
      withSales(mine);
      if (loaded) listOrders.mockResolvedValue(page([storeOrder(3, { clientOrderId: mine.id })]));
      vi.mocked(useLocalSearchParams).mockReturnValueOnce({ saleId: mine.id });
      await mount();
      expect(within(screen.getByTestId('order-detail-sheet')).queryByRole('button', { name: 'Re-open' })).toBeNull();
    });
});

describe('Orders states', () => {
  it('marks a pending search and dims the previous rows until the answer arrives', async () => {
    let finish!: (answer: StoreOrderPage) => void;
    listOrders.mockResolvedValueOnce(page([storeOrder(1)]))
      .mockImplementationOnce(() => new Promise<StoreOrderPage>((resolve) => { finish = resolve; }));
    await mount();
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'ada' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 1, perPage: 25, search: 'ada' });
    expect(screen.getByTestId('orders-searching-line')).toBeTruthy();
    expect(screen.queryByTestId('orders-search-pending')).toBeNull();
    expect(screen.getByTestId('orders-table-frame').getAttribute('data-class')).toContain('grow');
    expect(screen.getByTestId('orders-table-frame').getAttribute('data-class')).toContain('opacity-60');
    expect(openButtons()).toEqual(['Open order #1001']);
    await act(async () => { finish(page([storeOrder(2)])); });
    expect(openButtons()).toEqual(['Open order #1002']);
    expect(screen.queryByTestId('orders-searching-line')).toBeNull();
    expect(screen.getByTestId('orders-table-frame').getAttribute('data-class')).toContain('grow');
    expect(screen.getByTestId('orders-table-frame').getAttribute('data-class')).not.toContain('opacity-60');
  });

  it('keeps the table undimmed without a searching line while loading page 2', async () => {
    listOrders.mockResolvedValueOnce(page([storeOrder(1)], { hasMore: true }))
      .mockReturnValueOnce(new Promise(() => {}));
    await mount();
    fireEvent.click(screen.getByTestId('orders-load-more'));
    await settle();
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 2, perPage: 25 });
    expect(screen.queryByTestId('orders-searching-line')).toBeNull();
    expect(screen.getByTestId('orders-table-frame').getAttribute('data-class')).toContain('grow');
    expect(screen.getByTestId('orders-table-frame').getAttribute('data-class')).not.toContain('opacity-60');
  });

  it('shows no searching line on the first load with no rows', async () => {
    listOrders.mockReturnValueOnce(new Promise(() => {}));
    await mount();
    expect(screen.getByTestId('orders-loading')).toBeTruthy();
    expect(screen.queryByTestId('orders-searching-line')).toBeNull();
  });

  it('shows no searching line when a search is pending over an empty page', async () => {
    listOrders.mockResolvedValueOnce(page([])).mockReturnValueOnce(new Promise(() => {}));
    await mount();
    expect(screen.getByTestId('orders-empty').textContent).toBe(ORDERS_EMPTY_TEXT);
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'ada' } });
    expect(screen.getByTestId('orders-search-pending').textContent).toBe(ORDERS_SEARCHING_TEXT);
    expect(screen.queryByTestId('orders-empty')).toBeNull();
    expect(screen.queryByTestId('orders-clear-filters')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(listOrders).toHaveBeenLastCalledWith(context, { page: 1, perPage: 25, search: 'ada' });
    expect(screen.queryByTestId('orders-searching-line')).toBeNull();
    expect(screen.getByTestId('orders-search-pending').textContent).toBe(ORDERS_SEARCHING_TEXT);
    expect(screen.queryByTestId('orders-empty')).toBeNull();
    expect(screen.queryByTestId('orders-clear-filters')).toBeNull();
  });

  it('replaces Searching… with no matches and Clear filters when the search returns empty', async () => {
    let finish!: (answer: StoreOrderPage) => void;
    await mount();
    listOrders.mockImplementationOnce(() => new Promise<StoreOrderPage>((resolve) => { finish = resolve; }));
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'ada' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(screen.getByTestId('orders-search-pending').textContent).toBe(ORDERS_SEARCHING_TEXT);
    await act(async () => { finish(page([])); });
    expect(screen.queryByTestId('orders-search-pending')).toBeNull();
    expect(screen.getByTestId('orders-empty').textContent).toBe(ORDERS_NO_MATCH_TEXT);
    expect(screen.getByTestId('orders-clear-filters')).toBeTruthy();
  });

  it('removes Searching… when the search fails with a network error', async () => {
    let fail!: (error: CustomerServiceError) => void;
    await mount();
    listOrders.mockImplementationOnce(() => new Promise<StoreOrderPage>((_, reject) => { fail = reject; }));
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'ada' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(screen.getByTestId('orders-search-pending').textContent).toBe(ORDERS_SEARCHING_TEXT);
    await act(async () => { fail(new CustomerServiceError('network', 'offline')); });
    expect(screen.queryByTestId('orders-search-pending')).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe(ORDERS_OFFLINE_TEXT);
  });

  it('shows Loading orders… under the till\'s unsent sales while the first page is on its way', async () => {
    const pending = sale('Red hat', 'pending');
    withSales(pending);
    listOrders.mockReturnValue(new Promise(() => {}));
    await mount();
    expect(screen.getByTestId('orders-loading').getAttribute('aria-label')).toBe(ORDERS_LOADING_TEXT);
    expect(screen.queryByText(ORDERS_LOADING_TEXT)).toBeNull();
    expect(screen.getByTestId(`orders-row-${pending.id}`)).toBeTruthy();
    expect(screen.queryByTestId('orders-empty')).toBeNull();
  });

  it('reads No orders yet for an empty store, and the no-match line for an empty search', async () => {
    await mount();
    expect(screen.getByTestId('orders-empty').textContent).toBe(ORDERS_EMPTY_TEXT);
    expect(screen.getByTestId('orders-empty-description').textContent).toBe('Sales you take will appear here.');
    expect(screen.queryByTestId('orders-clear-filters')).toBeNull();
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'nobody' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(screen.getByTestId('orders-empty').textContent).toBe(ORDERS_NO_MATCH_TEXT);
  });

  it('offline, the table is every sale this till holds, under a muted alert; Retry asks the store again', async () => {
    const synced = sale('Blue shirt', 'applied');
    withSales(synced);
    listOrders.mockRejectedValueOnce(new CustomerServiceError('network', 'offline'));
    await mount();
    expect(screen.queryByTestId('orders-load-more-error')).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe(ORDERS_OFFLINE_TEXT);
    expect(screen.getByTestId(`orders-row-${synced.id}`)).toBeTruthy();
    expect(screen.queryByTestId('orders-empty')).toBeNull();
    listOrders.mockResolvedValueOnce(page([storeOrder(1)]));
    fireEvent.click(screen.getByTestId('orders-retry'));
    await settle();
    expect(listOrders).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('orders-row-order_1')).toBeTruthy();
    expect(screen.queryByTestId(`orders-row-${synced.id}`)).toBeNull();
  });

  it('any other failure shows the till\'s sales under its own line', async () => {
    const synced = sale('Blue shirt', 'applied');
    withSales(synced);
    listOrders.mockRejectedValue(new CustomerServiceError('server', 'boom', { status: 500 }));
    await mount();
    expect(screen.getByRole('alert').textContent).toBe(ORDERS_FAILED_TEXT);
    expect(screen.getByTestId(`orders-row-${synced.id}`)).toBeTruthy();
  });

  it('a refused session is reported to sign the till out, and nothing else is shown', async () => {
    listOrders.mockRejectedValue(new ConnectorUnauthorizedError('expired', 401));
    await mount();
    expect(sessionState.reportUnauthorized).toHaveBeenCalledExactlyOnceWith();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('orders-retry')).toBeNull();
    expect(screen.queryByTestId('orders-empty')).toBeNull();
    expect(screen.queryByText(ORDERS_EMPTY_TEXT)).toBeNull();
  });

  describe('a login that may not read the orders', () => {
    const forbidden = () => new ConnectorUnauthorizedError('forbidden', 403);
    const till = sale('Blue shirt', 'applied');
    async function refusedList() {
      withSales(till);
      listOrders.mockRejectedValueOnce(forbidden()).mockResolvedValue(page([storeOrder(1)]));
      const view = await mount();
      expect(screen.getByRole('alert').textContent).toBe(ORDERS_FORBIDDEN_TEXT);
      return view;
    }
    const showsTheOrders = () => {
      expect(listOrders).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(openButtons()).toEqual(['Open order #1001']);
    };

    it("is told who can change that, with this till's sales and no Retry", async () => {
      await refusedList();
      expect(ORDERS_FORBIDDEN_TEXT).toBe("Your account isn't allowed to read the store's orders. Ask the store owner to update the POS roles. Showing this till's sales.");
      expect(screen.queryByTestId('orders-retry')).toBeNull();
      expect(screen.getByTestId(`orders-row-${till.id}`)).toBeTruthy();
      expect(sessionState.reportUnauthorized).not.toHaveBeenCalled();
    });

    it("sees the orders after the screen's own refresh, which keeps asking until then", async () => {
      withSales(till);
      listOrders.mockRejectedValue(forbidden());
      await mount();
      const refresh = () => act(async () => { await vi.advanceTimersByTimeAsync(STORE_ORDERS_REFRESH_MS); });
      await refresh();
      expect(listOrders).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('alert').textContent).toBe(ORDERS_FORBIDDEN_TEXT);
      listOrders.mockResolvedValue(page([storeOrder(1)]));
      await refresh();
      expect(listOrders).toHaveBeenCalledTimes(3);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(openButtons()).toEqual(['Open order #1001']);
    });

    it('refused on page 2 is told the same, and the next refresh asks for page 1 again', async () => {
      withSales(till);
      listOrders.mockResolvedValueOnce(page([storeOrder(2)], { hasMore: true, total: 2 })).mockRejectedValueOnce(forbidden())
        .mockResolvedValue(page([storeOrder(1)]));
      await mount();
      fireEvent.click(screen.getByTestId('orders-load-more'));
      await settle();
      expect(screen.getByRole('alert').textContent).toBe(ORDERS_FORBIDDEN_TEXT);
      expect(screen.getByTestId(`orders-row-${till.id}`)).toBeTruthy();
      expect(openButtons()).not.toContain('Open order #1002');
      for (const id of ['orders-load-more-error', 'orders-load-more-retry', 'orders-load-more', 'orders-retry']) expect(screen.queryByTestId(id)).toBeNull();
      expect(sessionState.reportUnauthorized).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(STORE_ORDERS_REFRESH_MS); });
      expect(listOrders.mock.calls.map(([, query]) => query.page)).toEqual([1, 2, 1]);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(openButtons()).toEqual(['Open order #1001']);
    });

    it('sees the orders when the connection returns', async () => {
      const view = await refusedList();
      for (const online of [false, true]) {
        vi.mocked(useNetworkOnline).mockReturnValue(online);
        view.rerender(<><OrdersScreen /><PortalHost /></>);
        await settle();
      }
      showsTheOrders();
    });

    it('sees the orders when the area is opened again', async () => {
      (await refusedList()).unmount();
      await mount();
      showsTheOrders();
    });
  });

  it('counts the orders the store could not read', async () => {
    listOrders.mockResolvedValue(page([storeOrder(1)], { unreadable: 2 }));
    await mount();
    expect(screen.getByTestId('orders-unreadable').textContent).toBe("2 orders couldn't be read.");
  });

  it('redirects to /login without a session', async () => {
    sessionState.session = null;
    await mount();
    expect(screen.getByText('redirect:/login')).toBeTruthy();
    expect(listOrders).not.toHaveBeenCalled();
  });
});

describe('Orders when the connection returns (AUDIT 18)', () => {
  const offline = () => new CustomerServiceError('network', 'offline');
  const refused = () => new ConnectorUnauthorizedError('unauthorized', 401);
  async function network(view: Awaited<ReturnType<typeof mount>>, ...states: boolean[]) {
    for (const online of states) {
      vi.mocked(useNetworkOnline).mockReturnValue(online);
      view.rerender(<><OrdersScreen /><PortalHost /></>);
      await settle();
    }
  }
  const loadMore = async () => { fireEvent.click(screen.getByTestId('orders-load-more')); await settle(); };

  it.each([['opened offline', false], ['opened online', true]])('%s, a failed first page is read again once', async (_, online) => {
    vi.mocked(useNetworkOnline).mockReturnValue(online);
    listOrders.mockRejectedValueOnce(offline()).mockResolvedValue(page([storeOrder(1)]));
    const view = await mount();
    await network(view, false);
    expect(screen.getByRole('alert').textContent).toBe(ORDERS_OFFLINE_TEXT);
    expect(listOrders).toHaveBeenCalledTimes(1);
    await network(view, true, true);
    expect(listOrders).toHaveBeenCalledTimes(2);
    expect(listOrders.mock.calls[1]).toEqual(listOrders.mock.calls[0]);
    expect(openButtons()).toEqual(['Open order #1001']);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the search text and the filters', async () => {
    connector.orderFilters = ['status'];
    listOrders.mockRejectedValue(offline());
    const view = await mount();
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'ada' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    fireEvent.click(screen.getByTestId('order-filter-status'));
    fireEvent.click(screen.getByTestId('order-filter-status-completed'));
    await settle();
    const before = listOrders.mock.calls.length;
    expect(listOrders.mock.lastCall![1]).toMatchObject({ page: 1, search: 'ada', status: 'completed' });
    await network(view, false, true);
    expect(listOrders).toHaveBeenCalledTimes(before + 1);
    expect(listOrders.mock.calls[before]).toEqual(listOrders.mock.calls[before - 1]);
  });

  it('a failed next page is asked for once and added to the rows', async () => {
    listOrders.mockResolvedValueOnce(page([storeOrder(3)], { hasMore: true })).mockRejectedValueOnce(offline())
      .mockResolvedValue(page([storeOrder(2)]));
    const view = await mount();
    await loadMore();
    await network(view, false);
    expect(screen.getByTestId('orders-load-more-error')).toBeTruthy();
    await network(view, true);
    expect(listOrders.mock.calls.map(([, query]) => query.page)).toEqual([1, 2, 2]);
    expect(openButtons()).toEqual(['Open order #1003', 'Open order #1002']);
    expect(screen.queryByTestId('orders-load-more-error')).toBeNull();
  });

  it('a loaded list is left alone', async () => {
    listOrders.mockResolvedValue(page([storeOrder(1)], { hasMore: true }));
    await network(await mount(), false, true);
    expect(listOrders).toHaveBeenCalledTimes(1);
  });

  it('a failed first page is left alone while the connection stays', async () => {
    listOrders.mockRejectedValue(offline());
    await network(await mount(), true, true);
    expect(listOrders).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('orders-retry')).toBeTruthy();
  });

  it('a refused first page is left alone, also when an earlier read had failed', async () => {
    listOrders.mockRejectedValueOnce(offline()).mockRejectedValue(refused());
    const view = await mount();
    fireEvent.click(screen.getByTestId('orders-retry'));
    await settle();
    expect(sessionState.reportUnauthorized).toHaveBeenCalledOnce();
    await network(view, false, true);
    expect(listOrders).toHaveBeenCalledTimes(2);
  });

  it('a refused next page is left alone', async () => {
    listOrders.mockResolvedValueOnce(page([storeOrder(3)], { hasMore: true })).mockRejectedValue(refused());
    const view = await mount();
    await loadMore();
    await network(view, false, true);
    expect(listOrders).toHaveBeenCalledTimes(2);
  });

  it('says so again when the new read fails, and the next return tries again', async () => {
    listOrders.mockRejectedValue(offline());
    const view = await mount();
    await network(view, false, true);
    expect(listOrders).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('alert').textContent).toBe(ORDERS_OFFLINE_TEXT);
    expect(screen.getByTestId('orders-retry')).toBeTruthy();
    listOrders.mockResolvedValue(page([storeOrder(1)]));
    await network(view, false, true);
    expect(listOrders).toHaveBeenCalledTimes(3);
    expect(openButtons()).toEqual(['Open order #1001']);
  });

  describe.each([['a store order', 'store-order-refunds', false], ["this till's sale", 'order-refunds', true]])('the refund details of %s', (_, section, till) => {
    const getOrders = vi.fn<(context: unknown, ids: readonly string[]) => Promise<StoreOrder[]>>();
    const mine = sale('Till sale', 'applied');
    const refund = { id: 'ref_1', amountMinor: 500 };
    const listed = storeOrder(1, { clientOrderId: till ? mine.id : 'sale-1', refunds: [refund] });
    const read = [{ ...listed, refunds: [{ ...refund, lines: [] }] }];
    const reads = () => getOrders.mock.calls.filter(([context]) => (context as { signal?: AbortSignal }).signal !== undefined).length;
    const failed = () => screen.queryByTestId(`${section}-failed`);
    // Mounted online; the order is opened after the connection went to `online`.
    async function open(online: boolean) {
      sessionState.session!.capabilities = { orderCreate: 1, pluginContract: PARTIAL_REFUND_PLUGIN_CONTRACT };
      connector.getOrders = getOrders;
      if (till) withSales(mine);
      listOrders.mockResolvedValue(page([listed]));
      const view = await mount();
      await network(view, online);
      fireEvent.click(screen.getByRole('button', { name: `Open order ${till ? orderReference(mine) : '#1001'}` }));
      await settle();
      expect(screen.getByTestId(section)).toBeTruthy();
      expect(reads()).toBe(1);
      return view;
    }
    beforeEach(() => { getOrders.mockReset().mockRejectedValue(offline()); });

    it('that failed are read once, and not again while it stays', async () => {
      const view = await open(false);
      expect(failed()).toBeTruthy();
      getOrders.mockResolvedValue(read);
      await network(view, true, true);
      expect(reads()).toBe(2);
      expect(failed()).toBeNull();
      await network(view, false, true);
      expect(reads()).toBe(2);
    });

    it('that fail again say so and keep Retry, and the next return tries again', async () => {
      const view = await open(false);
      await network(view, true, true);
      expect(reads()).toBe(2);
      expect(failed()!.textContent).toContain('Could not load refund details.');
      expect(screen.getByTestId(`${section}-retry`)).toBeTruthy();
      await network(view, false, true);
      expect(reads()).toBe(3);
    });

    it('that failed online are left alone until the connection was gone', async () => {
      const view = await open(true);
      await network(view, true, true);
      expect(failed()).toBeTruthy();
      expect(reads()).toBe(1);
      await network(view, false, true);
      expect(reads()).toBe(2);
    });

    it('that are being read are not asked for twice', async () => {
      const view = await open(false);
      getOrders.mockReturnValue(new Promise(() => {}));
      fireEvent.click(screen.getByTestId(`${section}-retry`));
      await settle();
      expect(screen.getByTestId(`${section}-loading`)).toBeTruthy();
      await network(view, true);
      expect(reads()).toBe(2);
    });
  });
});

describe('Billing Address column and day headers (row 10.1)', () => {
  const at = (...parts: [number, number, number, number, number]) => new Date(...parts).toISOString();
  const table = () => screen.getByTestId('orders-table');
  // The day headers and rows of the main table, in screen order.
  const layout = (keys: string[]) => Array.from(table().querySelectorAll('[data-testid^="orders-row-"]'),
    (element) => element.getAttribute('data-testid')!.replace('orders-row-', ''))
    .filter((id) => id.startsWith('day-') || keys.includes(id));

  it('rows show before the addresses arrive, then fill in; an order without one reads —', async () => {
    const reads = holdBilling();
    listOrders.mockResolvedValue(page([storeOrder(2), storeOrder(1)]));
    await mount();
    expect(within(table()).getByText('Billing Address', { exact: true })).toBeTruthy();
    expect(openButtons()).toEqual(['Open order #1002', 'Open order #1001']);
    expect(cell('order_2', 'billing')).toBe('');
    expect(cell('order_1', 'billing')).toBe('');
    expect(billingFetch).toHaveBeenCalledOnce();
    expect(billingFetch.mock.calls[0]![0]).toContain('/admin/orders?id[]=order_2&id[]=order_1&limit=2&fields=id,billing_address.');
    expect(billingFetch.mock.calls[0]![1]).toMatchObject({ headers: { Authorization: 'Bearer t' } });
    await act(async () => { reads[0]!(billingAnswer([address('order_2', 'Nørregade 1'), { id: 'order_1', billing_address: null }])); });
    await settle();
    expect(cell('order_2', 'billing')).toBe('Nørregade 1, Copenhagen, DK');
    expect(cell('order_1', 'billing')).toBe('—');
  });

  it('VA6: shows the web order recipient and company on separate lines only in the sheet', async () => {
    listOrders.mockResolvedValue(page([storeOrder(2)]));
    billingFetch.mockResolvedValue(billingAnswer([{ id: 'order_2', billing_address: {
      first_name: 'Grace', last_name: 'Hopper', company: 'Engines', address_1: 'Main St 5', city: 'Berlin', country_code: 'de',
    } }]));
    await mount();
    expect(cell('order_2', 'billing')).toBe('Main St 5, Berlin, DE');
    fireEvent.click(within(screen.getByTestId('orders-row-order_2')).getByRole('button', { name: 'Open order #1002' }));
    await settle();
    expect(screen.getByTestId('store-order-detail-billing').textContent).toBe('Billing addressGrace Hopper\nEngines\nMain St 5\nBerlin\nDE');
  });

  it('opens the store note from row details and leaves the cell empty without metadata', async () => {
    listOrders.mockResolvedValue(page([storeOrder(2), storeOrder(1)]));
    billingFetch.mockResolvedValue(billingAnswer([{ id: 'order_2', metadata: { tally_note: 'Ring the bell' } }, { id: 'order_1' }]));
    await mount();
    fireEvent.click(screen.getByTestId('orders-row-order_2-note-icon'));
    expect(cell('order_2', 'note-text')).toBe('Ring the bell');
    expect(screen.getByTestId('orders-row-order_1-note').hasChildNodes()).toBe(false);
  });

  it('another till\'s sale names its tender kind from the row read; a read with no single kind reads as the sheet does', async () => {
    const reads = holdBilling();
    listOrders.mockResolvedValue(page([
      storeOrder(2, { clientOrderId: 'other-till-2', payments: [{ id: 'p2', method: 'pp_system_default', amountMinor: 1500 }] }),
      storeOrder(1, { clientOrderId: 'other-till-1', payments: [{ id: 'p1', method: 'pp_system_default', amountMinor: 1500 }] }),
    ]));
    await mount();
    expect(cell('order_2', 'payment')).toBe('');
    expect(cell('order_1', 'payment')).toBe('');

    await act(async () => { reads[0]!(billingAnswer([
      { id: 'order_2', metadata: { tally_payments: [{ method: 'cash' }] },
        payment_collections: [{ payments: [{ id: 'p2', canceled_at: null }] }] },
      { id: 'order_1', metadata: { tally_payments: [{ method: 'cash' }, { method: 'external' }] },
        payment_collections: [{ payments: [{ id: 'p1', canceled_at: null }, { id: 'p3', canceled_at: null }] }] },
    ])); });
    await settle();
    expect(cell('order_2', 'payment')).toBe('Cash');
    expect(cell('order_1', 'payment')).toBe('Manual payment');

    fireEvent.click(within(screen.getByTestId('orders-row-order_2')).getByRole('button', { name: 'Open order #1002' }));
    await settle();
    const sheet = within(screen.getByTestId('store-order-detail-sheet'));
    expect(sheet.getByText('Cash')).toBeTruthy();
    expect(sheet.queryByText('Manual payment')).toBeNull();
    fireEvent.click(sheet.getByTestId('order-detail-close'));
    await settle();
    fireEvent.click(within(screen.getByTestId('orders-row-order_1')).getByRole('button', { name: 'Open order #1001' }));
    await settle();
    expect(within(screen.getByTestId('store-order-detail-sheet')).getByText('Manual payment')).toBeTruthy();
  });

  it('shows the line picture when the row read answers and an empty box on an order without one', async () => {
    const reads = holdBilling();
    listOrders.mockResolvedValue(page([storeOrder(2), storeOrder(1)]));
    await mount();
    fireEvent.click(within(screen.getByTestId('orders-row-order_2')).getByRole('button', { name: 'Open order #1002' }));
    await settle();
    const sheet = within(screen.getByTestId('store-order-detail-sheet'));
    expect(sheet.queryByTestId('order-detail-line-image-0')).toBeNull();
    await act(async () => { reads[0]!(billingAnswer([
      { id: 'order_2', items: [{ id: 'line_2', thumbnail: 'https://store.test/shirt.jpg' }] },
      { id: 'order_1', items: [{ id: 'line_1', thumbnail: null }] },
    ])); });
    await settle();
    expect(sheet.getByTestId('order-detail-line-image-0')).toBeTruthy();
    fireEvent.click(sheet.getByTestId('order-detail-close'));
    await settle();
    fireEvent.click(within(screen.getByTestId('orders-row-order_1')).getByRole('button', { name: 'Open order #1001' }));
    await settle();
    const plain = within(screen.getByTestId('store-order-detail-sheet'));
    expect(plain.getByTestId('order-detail-line-thumb-0')).toBeTruthy();
    expect(plain.queryByTestId('order-detail-line-image-0')).toBeNull();
  });

  describe('another till\'s sale shows its one tender\'s Tendered · change, as the till\'s own sheet does', () => {
    const cash = { method: 'cash', amountMinor: 1500, tenderedMinor: 2000, changeMinor: 450 };
    const openWith = async (extra: Partial<StoreOrder>, entries: unknown[]) => {
      listOrders.mockResolvedValue(page([storeOrder(2, { payments: [{ id: 'p2', method: 'pp_system_default', amountMinor: 1500 }], ...extra })]));
      billingFetch.mockResolvedValue(billingAnswer([{ id: 'order_2', metadata: { tally_payments: entries },
        payment_collections: [{ payments: [{ id: 'p2', canceled_at: null }] }] }]));
      await mount();
      fireEvent.click(within(screen.getByTestId('orders-row-order_2')).getByRole('button', { name: 'Open order #1002' }));
      await settle();
      return within(screen.getByTestId('store-order-detail-sheet'));
    };
    it('one cash tender draws the line under its payment', async () => {
      const sheet = await openWith({ clientOrderId: 'other-till-2' }, [cash]);
      expect(sheet.getByTestId('store-order-detail-payment-tendered').textContent).toBe('Tendered €20.00 · change €4.50');
    });
    it('two tenders draw no line', async () => {
      const sheet = await openWith({ clientOrderId: 'other-till-2' }, [cash, cash]);
      expect(sheet.getAllByText('€15.00').length).toBeGreaterThan(0);
      expect(sheet.queryByTestId('store-order-detail-payment-tendered')).toBeNull();
    });
    it('a web order draws no line, even with a good entry', async () => {
      const sheet = await openWith({}, [cash]);
      expect(sheet.getAllByText('€15.00').length).toBeGreaterThan(0);
      expect(sheet.queryByTestId('store-order-detail-payment-tendered')).toBeNull();
    });
  });

  it('a sent sale shows its store order\'s billing address, also over the address it was sent with', async () => {
    const own = { ...sale('Red hat', 'applied'), customer: { id: 'c1', name: 'Ada', billing: { address1: 'Main St 5', city: 'Berlin', country: 'DE' } } };
    const plain = sale('Blue shirt', 'applied');
    withSales(own, plain);
    listOrders.mockResolvedValue(page([storeOrder(9, { clientOrderId: own.id }), storeOrder(8, { clientOrderId: plain.id })]));
    billingFetch.mockImplementation(async () => billingAnswer([address('order_9', 'Shop St 1'), address('order_8', 'Shop St 1')]));
    await mount();
    await settle();
    expect(cell(own.id, 'billing')).toBe('Shop St 1, Copenhagen, DK');
    expect(cell(plain.id, 'billing')).toBe('Shop St 1, Copenhagen, DK');
  });

  it.each([[11, '—'], [10, 'Main St 5, Berlin, DE']] as const)(
    "a sale sent at order.create %i whose store order has the shop's address shows %s", async (sentVersion, shown) => {
      const own = { ...sale('Red hat', 'applied'), sentVersion, customer: { id: 'c1', name: 'Ada', billing: { address1: 'Main St 5', city: 'Berlin', country: 'DE' } } };
      const shop = { address_1: 'Shop St 1', city: 'Copenhagen', country_code: 'dk' };
      withSales(own);
      listOrders.mockResolvedValue(page([storeOrder(9, { clientOrderId: own.id })]));
      billingFetch.mockImplementation(async () => billingAnswer([{ ...address('order_9', '', shop), shipping_address: shop, metadata: { tally_client_id: own.id } }]));
      await mount();
      await settle();
      expect(cell(own.id, 'billing')).toBe(shown);
      fireEvent.click(within(screen.getByTestId(`orders-row-${own.id}`)).getByRole('button', { name: /^Open order / }));
      await settle();
      expect(!!screen.queryByTestId('order-detail-billing')?.textContent?.includes('Main St 5')).toBe(shown !== '—');
    });

  it.each([
    ['no answer yet', () => new Promise<Response>(() => {})],
    ['a failed read', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a server error', async () => billingAnswer([], 500)],
    ['an answer without the order', async () => billingAnswer([])],
  ])('%s keeps the address a sale was sent with', async (_, outcome) => {
    const own: PosOrder = { ...sale('Red hat', 'applied'), sentVersion: 11, customer: { id: 'c1', name: 'Ada', billing: { address1: 'Main St 5', city: 'Berlin', country: 'DE' } } };
    withSales(own);
    listOrders.mockResolvedValue(page([storeOrder(9, { clientOrderId: own.id })]));
    billingFetch.mockImplementation(outcome);
    await mount();
    await settle();
    expect(cell(own.id, 'billing')).toBe('Main St 5, Berlin, DE');
  });

  it.each([
    ['a failed read', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a server error', async () => billingAnswer([], 500)],
    ['a 403', async () => billingAnswer([], 403)],
  ])('%s leaves the list whole with empty cells, no alert and no second read', async (_, outcome) => {
    billingFetch.mockImplementation(outcome);
    listOrders.mockResolvedValue(page([storeOrder(2), storeOrder(1)]));
    await mount();
    await settle();
    expect(openButtons()).toEqual(['Open order #1002', 'Open order #1001']);
    expect(cell('order_2', 'billing')).toBe('');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(sessionState.reportUnauthorized).not.toHaveBeenCalled();
    expect(billingFetch).toHaveBeenCalledOnce();
  });

  it('a 401 on the read reports the refused session', async () => {
    billingFetch.mockImplementation(async () => billingAnswer([], 401));
    listOrders.mockResolvedValue(page([storeOrder(1)]));
    await mount();
    await settle();
    expect(sessionState.reportUnauthorized).toHaveBeenCalledExactlyOnceWith();
  });

  it('Load more while page 1\'s addresses are out still fills page 1, and page 2', async () => {
    const reads = holdBilling();
    const all = Array.from({ length: 30 }, (_, i) => storeOrder(30 - i, { placedAt: '2026-11-24T09:00:00.000Z' }));
    listOrders.mockResolvedValueOnce(page(all.slice(0, 25), { hasMore: true, total: 30 })).mockResolvedValueOnce(page(all.slice(25), { total: 30 }));
    await mount();
    fireEvent.click(screen.getByTestId('orders-load-more'));
    await settle();
    expect(billingFetch).toHaveBeenCalledTimes(2);
    expect(billingFetch.mock.calls[1]![0]).toContain('id[]=order_5&id[]=order_4&id[]=order_3&id[]=order_2&id[]=order_1&limit=5&');
    await act(async () => { reads[1]!(billingAnswer([address('order_1', 'Page Two 2')])); });
    await settle();
    await act(async () => { reads[0]!(billingAnswer([address('order_30', 'Page One 1')])); });
    await settle();
    expect(cell('order_30', 'billing')).toBe('Page One 1, Copenhagen, DK');
    expect(cell('order_1', 'billing')).toBe('Page Two 2, Copenhagen, DK');
  });

  it('an earlier read answering late does not replace a later read\'s address', async () => {
    const reads = holdBilling();
    listOrders.mockResolvedValue(page([storeOrder(1)]));
    await mount();
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'ada' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(billingFetch).toHaveBeenCalledTimes(2);
    await act(async () => { reads[1]!(billingAnswer([address('order_1', 'New St 2')])); });
    await settle();
    expect(cell('order_1', 'billing')).toBe('New St 2, Copenhagen, DK');
    await act(async () => { reads[0]!(billingAnswer([address('order_1', 'Old St 1')])); });
    await settle();
    expect(cell('order_1', 'billing')).toBe('New St 2, Copenhagen, DK');
  });

  it('a change of token empties the addresses and drops an answer read with the old one', async () => {
    const reads = holdBilling();
    listOrders.mockResolvedValue(page([storeOrder(1)]));
    billingFetch.mockImplementationOnce(async () => billingAnswer([address('order_1', 'Old St 1')]));
    const view = await mount();
    await settle();
    expect(cell('order_1', 'billing')).toBe('Old St 1, Copenhagen, DK');
    // A second read under the old token is still out when the token changes.
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'ada' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    sessionState.session = { ...sessionState.session!, token: 'u' };
    view.rerender(<><OrdersScreen /><PortalHost /></>);
    await settle();
    expect(cell('order_1', 'billing')).toBe('');
    expect(reads).toHaveLength(2);
    await act(async () => { reads[0]!(billingAnswer([address('order_1', 'Stale St 3')])); });
    await settle();
    expect(cell('order_1', 'billing')).toBe('');
    await act(async () => { reads[1]!(billingAnswer([address('order_1', 'New St 2')])); });
    await settle();
    expect(cell('order_1', 'billing')).toBe('New St 2, Copenhagen, DK');
  });

  it('an old token\'s read answering after the new token\'s does not replace its address', async () => {
    const reads = holdBilling();
    listOrders.mockResolvedValue(page([storeOrder(1)]));
    const view = await mount();
    sessionState.session = { ...sessionState.session!, token: 'u' };
    view.rerender(<><OrdersScreen /><PortalHost /></>);
    await settle();
    expect(reads).toHaveLength(2);
    await act(async () => { reads[1]!(billingAnswer([address('order_1', 'New St 2')])); });
    await settle();
    expect(cell('order_1', 'billing')).toBe('New St 2, Copenhagen, DK');
    await act(async () => { reads[0]!(billingAnswer([address('order_1', 'Stale St 3')])); });
    await settle();
    expect(cell('order_1', 'billing')).toBe('New St 2, Copenhagen, DK');
  });

  it('a 401 on an old token\'s read does not report the new session, whose read still fills the cell', async () => {
    const reads = holdBilling();
    listOrders.mockResolvedValue(page([storeOrder(1)]));
    const view = await mount();
    sessionState.session = { ...sessionState.session!, token: 'u' };
    view.rerender(<><OrdersScreen /><PortalHost /></>);
    await settle();
    expect(reads).toHaveLength(2);
    await act(async () => { reads[0]!(billingAnswer([], 401)); });
    await settle();
    expect(sessionState.reportUnauthorized).not.toHaveBeenCalled();
    await act(async () => { reads[1]!(billingAnswer([address('order_1', 'New St 2')])); });
    await settle();
    expect(cell('order_1', 'billing')).toBe('New St 2, Copenhagen, DK');
    expect(sessionState.reportUnauthorized).not.toHaveBeenCalled();
  });

  it('one Today and one Yesterday header, each above its own rows; an unsent sale of today first in its day', async () => {
    vi.setSystemTime(new Date(2026, 10, 25, 15, 0));
    const pending = sale('Red hat', 'pending', at(2026, 10, 25, 14, 0));
    withSales(pending);
    listOrders.mockResolvedValue(page([storeOrder(4, { placedAt: at(2026, 10, 25, 9, 0) }), storeOrder(3, { placedAt: at(2026, 10, 25, 8, 0) }),
      storeOrder(2, { placedAt: at(2026, 10, 24, 18, 0) }), storeOrder(1, { placedAt: at(2026, 10, 24, 9, 0) })]));
    await mount();
    expect(layout([pending.id, 'order_4', 'order_3', 'order_2', 'order_1'])).toEqual(
      ['day-2026-11-25', pending.id, 'order_4', 'order_3', 'day-2026-11-24', 'order_2', 'order_1']);
    const today = screen.getByTestId('orders-row-day-2026-11-25');
    expect(within(today).getByRole('heading').textContent).toBe('Today');
    expect(within(screen.getByTestId('orders-row-day-2026-11-24')).getByRole('heading').textContent).toBe('Yesterday');
    expect(cell('order_2', 'date')).toMatch(/^Yesterday · /);
    expect(within(today).queryByRole('button')).toBeNull();
    expect(screen.getAllByText('Today', { exact: true })).toHaveLength(1);
    expect(screen.getAllByText('Yesterday', { exact: true })).toHaveLength(1);
  });

  it('the offline list has day headers, and its rows read — without an address of their own', async () => {
    vi.setSystemTime(new Date(2026, 10, 25, 15, 0));
    const today = sale('Red hat', 'applied', at(2026, 10, 25, 10, 0));
    const older = sale('Blue shirt', 'applied', at(2026, 10, 20, 10, 0));
    withSales(today, older);
    listOrders.mockRejectedValue(new CustomerServiceError('network', 'offline'));
    await mount();
    expect(screen.getByRole('alert').textContent).toBe(ORDERS_OFFLINE_TEXT);
    expect(layout([today.id, older.id])).toEqual(['day-2026-11-25', today.id, 'day-2026-11-20', older.id]);
    expect(within(screen.getByTestId('orders-row-day-2026-11-20')).getByRole('heading').textContent)
      .toBe(new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(2026, 10, 20, 10, 0)));
    expect(cell(today.id, 'billing')).toBe('—');
    expect(billingFetch).not.toHaveBeenCalled();
  });

  it('Needs attention has the Billing Address column and day headers', async () => {
    const refused = { ...sale('Red hat', 'rejected'), error: { code: 'platform_error', message: 'Refused' } };
    withSales(refused);
    await mount();
    const attention = screen.getByTestId('orders-attention');
    expect(within(attention).getByText('Billing Address', { exact: true })).toBeTruthy();
    expect(screen.getByTestId(`orders-attention-row-${refused.id}-billing`).textContent).toBe('—');
    expect(attention.querySelector('[data-testid^="orders-attention-row-day-"]')).not.toBeNull();
    expect(within(attention).getByRole('heading')).toBeTruthy();
  });

  it('a search that leaves only a Needs attention sale shows no empty state', async () => {
    const refused = { ...sale('Red hat', 'rejected'), error: { code: 'platform_error', message: 'Refused' } };
    withSales(refused);
    await mount();
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'Red hat' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(within(screen.getByTestId('orders-attention')).getByTestId(`orders-attention-row-${refused.id}`)).toBeTruthy();
    expect(screen.queryByTestId('orders-empty')).toBeNull();
    expect(screen.queryByTestId('orders-clear-filters')).toBeNull();
  });

  it('a search with no matches keeps refused sales in Needs attention above Clear filters', async () => {
    const refused = { ...sale('Red hat', 'rejected'), error: { code: 'platform_error', message: 'Refused' } };
    withSales(refused);
    await mount();
    const search = screen.getByTestId<HTMLInputElement>('orders-search');
    fireEvent.change(search, { target: { value: 'nobody' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(within(screen.getByTestId('orders-attention')).getByTestId(`orders-attention-row-${refused.id}`)).toBeTruthy();
    expect(screen.getByTestId('orders-empty').textContent).toBe(ORDERS_NO_MATCH_TEXT);
    fireEvent.click(screen.getByTestId('orders-clear-filters'));
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(search.value).toBe('');
    expect(screen.queryByTestId('orders-empty')).toBeNull();
  });

  it('the Pending filter keeps a refused sale in Needs attention until Handled', async () => {
    const refused = { ...sale('Red hat', 'rejected'), error: { code: 'platform_error', message: 'Refused' } };
    withSales(refused);
    const { rerender } = await mount();
    fireEvent.click(screen.getByTestId('order-filter-status'));
    fireEvent.click(screen.getByTestId('order-filter-status-pending'));
    await settle();
    const attention = within(screen.getByTestId('orders-attention'));
    await act(async () => { fireEvent.click(attention.getByTestId(`orders-attention-row-${refused.id}-handled`)); });
    expect(useOutboxContext().markAttentionHandled).toHaveBeenCalledExactlyOnceWith(refused.id);
    withSales({ ...refused, attentionHandledFor: refused.commandId });
    rerender(<><OrdersScreen /><PortalHost /></>);
    await settle();
    expect(screen.getByTestId('order-filter-status').textContent).toContain('Pending');
    expect(screen.queryByTestId('orders-attention')).toBeNull();
  });

  it('offline, a search hides a refused sale from the table but keeps it in Needs attention', async () => {
    const refused = { ...sale('Red hat', 'rejected'), error: { code: 'platform_error', message: 'Refused' } };
    withSales(refused);
    listOrders.mockRejectedValue(new CustomerServiceError('network', 'offline'));
    await mount();
    expect(screen.getByTestId(`orders-row-${refused.id}`)).toBeTruthy();
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'nobody' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(screen.getByRole('alert').textContent).toBe(ORDERS_OFFLINE_TEXT);
    expect(within(screen.getByTestId('orders-attention')).getByTestId(`orders-attention-row-${refused.id}`)).toBeTruthy();
    expect(screen.queryByTestId(`orders-row-${refused.id}`)).toBeNull();
  });

  it('an applied sale with a store warning shows its store order\'s billing address in Needs attention', async () => {
    const warned: PosOrder = { ...sale('Red hat', 'applied'), warnings: [{ code: 'insufficient_stock', variantId: 'Red hat', quantity: 1 }] };
    withSales(warned);
    listOrders.mockResolvedValue(page([storeOrder(9, { clientOrderId: warned.id })]));
    billingFetch.mockImplementation(async () => billingAnswer([address('order_9', 'Shop St 1')]));
    await mount();
    await settle();
    expect(screen.getByTestId(`orders-attention-row-${warned.id}-billing`).textContent).toBe('Shop St 1, Copenhagen, DK');
  });

  it('a warned applied sale without a local note shows its store note in Needs attention', async () => {
    const warned: PosOrder = { ...sale('Red hat', 'applied'), warnings: [{ code: 'insufficient_stock', variantId: 'Red hat', quantity: 1 }] };
    withSales(warned);
    listOrders.mockResolvedValue(page([storeOrder(9, { clientOrderId: warned.id })]));
    billingFetch.mockResolvedValue(billingAnswer([{ id: 'order_9', metadata: { tally_note: 'Leave at the door' } }]));
    await mount();
    await settle();
    fireEvent.click(screen.getByTestId(`orders-attention-row-${warned.id}-note-icon`));
    expect(screen.getByTestId(`orders-attention-row-${warned.id}-note-text`).textContent).toBe('Leave at the door');
  });

  it('a warned sale cancelled in Medusa Admin reads Cancelled in Needs attention', async () => {
    const warned: PosOrder = { ...sale('Red hat', 'applied'), warnings: [{ code: 'insufficient_stock', variantId: 'Red hat', quantity: 1 }] };
    withSales(warned);
    listOrders.mockResolvedValue(page([storeOrder(9, { clientOrderId: warned.id, status: 'canceled' })]));
    await mount();
    await settle();
    expect(screen.getByTestId(`orders-attention-row-${warned.id}-status-chip`).textContent).toBe('Cancelled');
  });

  it('a warned sale whose store order is not listed reads — in Needs attention', async () => {
    const warned: PosOrder = { ...sale('Red hat', 'applied'), warnings: [{ code: 'insufficient_stock', variantId: 'Red hat', quantity: 1 }] };
    withSales(warned);
    listOrders.mockResolvedValue(page([storeOrder(9)]));
    billingFetch.mockImplementation(async () => billingAnswer([address('order_9', 'Shop St 1')]));
    await mount();
    await settle();
    expect(screen.getByTestId(`orders-attention-row-${warned.id}-billing`).textContent).toBe('—');
  });

  it('the Billing Address head and its cells take the same double width', async () => {
    listOrders.mockResolvedValue(page([storeOrder(1)]));
    await mount();
    const head = within(table()).getByText('Billing Address', { exact: true }).closest<HTMLElement>('[role="columnheader"]');
    expect(head?.style.flexGrow).toBe('2');
    expect(screen.getByTestId('orders-row-order_1-billing').style.flexGrow).toBe('2');
  });
});

describe('orders on a phone (row 10.5)', () => {
  it('shows the plain list skeleton without headings on first load', async () => {
    setWindowWidth(390);
    listOrders.mockReturnValueOnce(new Promise(() => {}));
    await mount();
    const loading = screen.getByTestId('orders-loading');
    expect(loading).toBe(screen.getByRole('progressbar', { name: ORDERS_LOADING_TEXT, busy: true }));
    expect(within(loading).getAllByTestId('list-skeleton-line')).toHaveLength(15);
    expect(screen.queryByRole('columnheader')).toBeNull();
  });

  it('on a phone a store order\'s detail shows its Billing Address', async () => {
    setWindowWidth(390, 844);
    listOrders.mockResolvedValue(page([storeOrder(2)]));
    billingFetch.mockImplementation(async () => billingAnswer([address('order_2', 'Nørregade 1')]));
    await mount();
    await settle();
    const row = screen.getByTestId('orders-row-order_2');
    expect(screen.queryByTestId('orders-row-order_2-billing')).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: 'Open order #1002' }));
    await settle();
    const sheet = within(screen.getByTestId('store-order-detail-sheet'));
    expect(sheet.getByTestId('store-order-detail-billing').textContent).toBe('Billing addressNørregade 1\nCopenhagen\nDK');
  });
});

describe("a store order's tax IDs (TU 6.32.0 StoreOrder.customer.taxIds)", () => {
  it("the detail sheet lists the customer's tax IDs the store order carries", async () => {
    setWindowWidth(390, 844);
    const taxIds = [{ type: 'eu_vat', value: 'DE123456789', country: 'DE' }];
    listOrders.mockResolvedValue(page([storeOrder(2, { customer: { id: 'ada', name: 'Ada Lovelace', taxIds } })]));
    await mount();
    await settle();
    fireEvent.click(within(screen.getByTestId('orders-row-order_2')).getByRole('button', { name: 'Open order #1002' }));
    await settle();
    const sheet = within(screen.getByTestId('store-order-detail-sheet'));
    expect(sheet.getByTestId('store-order-detail-tax-ids').textContent).toContain('DE123456789');
  });
});

describe('Order Settings (row 10.1)', () => {
  const open = () => fireEvent.click(screen.getByTestId('orders-settings-button'));
  const column = (id: string) => screen.getByTestId(`orders-settings-column-${id}`);
  const heads = () => within(screen.getByTestId('orders-table')).getAllByRole('columnheader').map((head) => head.textContent);
  beforeEach(() => { listOrders.mockResolvedValue(page([storeOrder(1)])); });

  it('keeps the configured headings and five lines per column until the first rows enable sorting', async () => {
    localStorage.setItem('medusapos.order-column-order.' + context.baseUrl, JSON.stringify(['number', 'status']));
    let finish!: (answer: StoreOrderPage) => void;
    listOrders.mockReturnValueOnce(new Promise<StoreOrderPage>((resolve) => { finish = resolve; }));
    await mount();
    const loading = screen.getByTestId('orders-loading');
    expect(loading).toBe(screen.getByRole('progressbar', { name: ORDERS_LOADING_TEXT, busy: true }));
    const labels = ['Order Number', 'Status', 'Customer', 'Billing Address', '', 'Date Created', '', 'Cashier', 'Payment Method', 'Total', ''];
    expect(heads()).toEqual(labels);
    expect(within(loading).queryByRole('button')).toBeNull();
    expect(within(loading).getAllByTestId('list-skeleton-line')).toHaveLength(5 * labels.length);
    open();
    fireEvent.click(column('cashier'));
    fireEvent.click(screen.getByTestId('orders-settings-close'));
    expect(heads()).toEqual(labels.filter((label) => label !== 'Cashier'));
    expect(within(loading).getAllByTestId('list-skeleton-line')).toHaveLength(5 * (labels.length - 1));
    await act(async () => { finish(page([storeOrder(1)])); });
    expect(screen.getByTestId('orders-row-order_1')).toBeTruthy();
    expect(screen.queryByTestId('orders-loading')).toBeNull();
    fireEvent.click(screen.getByTestId('orders-sort-total'));
    expect(screen.getByTestId('orders-sort-total-asc')).toBeTruthy();
  });

  it('shows Order Settings on hover and opens the sheet on press', async () => {
    await mount();
    const button = screen.getByTestId('orders-settings-button');
    fireEvent.pointerEnter(button, { pointerType: 'mouse' });
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    expect(screen.getByRole('tooltip').textContent).toBe('Order Settings');
    fireEvent.click(button);
    expect(screen.getByTestId('orders-settings-sheet')).toBeTruthy();
  });

  it('lists the switches in order with Payment Method under Total, and hides and saves Cashier', async () => {
    await mount();
    open();
    const sheet = within(screen.getByTestId('orders-settings-sheet'));
    expect(sheet.getByText('Order Settings')).toBeTruthy();
    expect(sheet.getAllByRole('switch').map((toggle) => toggle.getAttribute('data-testid'))).toEqual(
      ['status', 'number', 'customer', 'customerBilling', 'customerShipping', 'billing', 'shipping', 'note', 'date', 'dateModified', 'datePaid', 'createdVia', 'cashier', 'register', 'payment', 'total', 'totalPayment', 'receipt', 'actions'].map((id) => `orders-settings-column-${id}`));
    expect(sheet.getByTestId('orders-settings-drag-total')).toBeTruthy();
    expect(sheet.queryByTestId('orders-settings-total')).toBeNull();
    expect(heads()).toContain('Cashier');
    fireEvent.click(column('cashier'));
    expect(heads()).not.toContain('Cashier');
    expect(screen.queryByTestId('orders-row-order_1-cashier')).toBeNull();
    expect(heads()).toEqual(expect.arrayContaining(['Status', 'Customer', 'Total']));
    expect(JSON.parse(localStorage.getItem('medusapos.order-columns.https://store.test|admin@store.test') ?? 'null')).toMatchObject({ cashier: false });
  });

  it('M3: enabling Date Modified shows each store order’s updated date in the Date Created format', async () => {
    const reads = holdBilling();
    const first = '2026-11-26T14:15:00Z';
    const second = '2026-11-25T10:30:00Z';
    listOrders.mockResolvedValue(page([storeOrder(2), storeOrder(1)]));
    await mount();
    expect(heads()).not.toContain('Date Modified');
    open();
    fireEvent.click(column('dateModified'));
    fireEvent.click(screen.getByTestId('orders-settings-close'));
    expect(heads()[heads().indexOf('Date Created') + 1]).toBe('Date Modified');
    expect(cell('order_1', 'dateModified')).toBe('');
    await act(async () => { reads[0]!(billingAnswer([{ id: 'order_1', updated_at: first }, { id: 'order_2', updated_at: second }])); });
    await settle();
    expect([cell('order_1', 'dateModified'), cell('order_2', 'dateModified')]).toStrictEqual([formatOrderDate(first), formatOrderDate(second)]);
    expect(screen.getByTestId('orders-row-order_1-dateModified').getAttribute('data-class'))
      .toBe(screen.getByTestId('orders-row-order_1-date').getAttribute('data-class'));
  });

  it('enabling Date paid shows the store capture time after Date Modified and leaves unpaid orders empty', async () => {
    const reads = holdBilling();
    const captured_at = '2026-11-26T14:15:00Z';
    listOrders.mockResolvedValue(page([storeOrder(2), storeOrder(1)]));
    await mount();
    expect(heads()).not.toContain('Date paid');
    open();
    expect(column('datePaid').getAttribute('aria-checked')).toBe('false');
    fireEvent.click(column('dateModified'));
    fireEvent.click(column('datePaid'));
    fireEvent.click(screen.getByTestId('orders-settings-close'));
    expect(heads()[heads().indexOf('Date Modified') + 1]).toBe('Date paid');
    expect(cell('order_1', 'datePaid')).toBe('');
    await act(async () => { reads[0]!(billingAnswer([
      { id: 'order_1', payment_collections: [{ payments: [{ captured_at }] }] },
      { id: 'order_2', payment_collections: [{ payments: [{ captured_at: null }] }] },
    ])); });
    await settle();
    expect(cell('order_1', 'datePaid')).toBe(formatOrderDate(captured_at));
    expect(cell('order_2', 'datePaid')).toBe('');
    expect(screen.getByTestId('orders-row-order_1-datePaid').getAttribute('data-class'))
      .toBe(screen.getByTestId('orders-row-order_1-dateModified').getAttribute('data-class'));
    expect(within(screen.getByRole('columnheader', { name: 'Date paid' })).queryByRole('button')).toBeNull();
    expect(billingFetch).toHaveBeenCalledOnce();
  });

  it('shows the latest payment time for an unsent till sale only when payments cover the total', async () => {
    const unsent = sale('Red hat', 'pending');
    const partial = sale('Blue shirt', 'pending');
    const takenAt = '2026-11-24T11:15:00.000Z';
    unsent.payments = [
      { ...unsent.payments[0], amountMinor: 700, takenAt },
      { ...unsent.payments[0], id: 'second', amountMinor: 500, takenAt: '2026-11-24T11:10:00.000Z' },
    ];
    partial.payments = [{ ...partial.payments[0], amountMinor: 700, takenAt }];
    withSales(unsent, partial);
    saveOrderColumns(localStorage, context.baseUrl, { ...DEFAULT_ORDER_COLUMNS, datePaid: true });
    await mount();
    expect(cell(unsent.id, 'datePaid')).toBe(formatOrderDate(takenAt));
    expect(cell(partial.id, 'datePaid')).toBe('');
  });

  it('M4: a matched till sale uses its store order’s modified date and an unsent sale has an empty cell', async () => {
    const mine = sale('Red hat', 'applied');
    const unsent = sale('Blue shirt', 'pending');
    const updated = '2026-11-26T11:00:00Z';
    withSales(mine, unsent);
    listOrders.mockResolvedValue(page([storeOrder(9, { clientOrderId: mine.id })]));
    billingFetch.mockResolvedValue(billingAnswer([{ id: 'order_9', updated_at: updated }]));
    saveOrderColumns(localStorage, context.baseUrl, { ...DEFAULT_ORDER_COLUMNS, dateModified: true });
    await mount();
    expect(cell(mine.id, 'dateModified')).toBe(formatOrderDate(updated));
    expect(cell(unsent.id, 'dateModified')).toBe('');
  });

  it("M6: page 1 keeps its modified dates once page 2's have arrived", async () => {
    const reads = holdBilling();
    const first = '2026-11-26T14:15:00Z';
    const second = '2026-11-25T10:30:00Z';
    saveOrderColumns(localStorage, context.baseUrl, { ...DEFAULT_ORDER_COLUMNS, dateModified: true });
    listOrders.mockResolvedValueOnce(page([storeOrder(2)], { hasMore: true })).mockResolvedValueOnce(page([storeOrder(1)]));
    await mount();
    await act(async () => { reads[0]!(billingAnswer([{ id: 'order_2', updated_at: first }])); });
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await settle();
    await act(async () => { reads[1]!(billingAnswer([{ id: 'order_1', updated_at: second }])); });
    await settle();
    expect([cell('order_1', 'dateModified'), cell('order_2', 'dateModified')]).toStrictEqual([formatOrderDate(second), formatOrderDate(first)]);
  });

  it('M5: pressing Date Modified keeps the current sort and sends no new read', async () => {
    saveOrderColumns(localStorage, context.baseUrl, { ...DEFAULT_ORDER_COLUMNS, dateModified: true });
    await mount();
    const head = screen.getByRole('columnheader', { name: 'Date Modified' });
    expect(within(head).queryByRole('button')).toBeNull();
    fireEvent.click(head);
    await settle();
    expect(screen.getByTestId('orders-sort-date-desc')).toBeTruthy();
    expect(listOrders).toHaveBeenCalledOnce();
    expect(billingFetch).toHaveBeenCalledOnce();
  });

  it('hides and saves Total and keeps its Payment Method choice when shown again', async () => {
    await mount();
    open();
    const sheet = within(screen.getByTestId('orders-settings-sheet'));
    expect(sheet.getByRole('switch', { name: 'Total', checked: true })).toBe(column('total'));
    fireEvent.click(column('totalPayment'));
    fireEvent.click(column('total'));
    expect(heads()).not.toContain('Total');
    expect(screen.queryByTestId('orders-row-order_1-total')).toBeNull();
    expect(screen.queryByTestId('orders-settings-column-totalPayment')).toBeNull();
    expect(JSON.parse(localStorage.getItem('medusapos.order-columns.' + context.baseUrl + '|admin@store.test')!)).toMatchObject({ total: false, totalPayment: true });
    fireEvent.click(column('total'));
    expect(heads()).toContain('Total');
    expect(cell('order_1', 'total')).toContain(formatMoney({ amount: 1500, currency: 'EUR' }));
    expect(column('totalPayment').getAttribute('aria-checked')).toBe('true');
    expect(cell('order_1', 'total-payment')).toBe('Card reader');
  });

  it('keeps sorting by Total after its column is hidden', async () => {
    listOrders.mockResolvedValue(page([storeOrder(2), storeOrder(1, { totalMinor: 900 })]));
    await mount();
    expect(openButtons()).toEqual(['Open order #1002', 'Open order #1001']);
    fireEvent.click(screen.getByTestId('orders-sort-total'));
    open();
    fireEvent.click(column('total'));
    fireEvent.click(screen.getByTestId('orders-settings-close'));
    expect(heads()).not.toContain('Total');
    expect(openButtons()).toEqual(['Open order #1001', 'Open order #1002']);
  });

  it('saves Payment Method under Total independently of the Payment Method column', async () => {
    await mount();
    open();
    const sheet = within(screen.getByTestId('orders-settings-sheet'));
    expect(sheet.getByText('Total')).toBeTruthy();
    expect(sheet.getByRole('switch', { name: 'Payment Method', checked: false })).toBe(column('totalPayment'));
    expect(screen.queryByTestId('orders-row-order_1-total-payment')).toBeNull();
    fireEvent.click(column('totalPayment'));
    expect(JSON.parse(localStorage.getItem('medusapos.order-columns.https://store.test|admin@store.test') ?? 'null')).toMatchObject({ totalPayment: true });
    expect(cell('order_1', 'total-payment')).toBe('Card reader');
    expect(cell('order_1', 'payment')).toBe('Card reader');
    fireEvent.click(column('payment'));
    expect(screen.queryByTestId('orders-row-order_1-payment')).toBeNull();
    expect(cell('order_1', 'total-payment')).toBe('Card reader');
  });

  it('turns off Payment Method under Total when restoring defaults', async () => {
    await mount();
    open();
    fireEvent.click(column('totalPayment'));
    expect(cell('order_1', 'total-payment')).toBe('Card reader');
    fireEvent.click(screen.getByTestId('orders-settings-restore'));
    expect(column('totalPayment').getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByTestId('orders-row-order_1-total-payment')).toBeNull();
  });

  it('restores and saves Date descending after sorting by Total', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('orders-sort-total'));
    expect(screen.getByTestId('orders-sort-total-asc')).toBeTruthy();
    open();
    fireEvent.click(screen.getByTestId('orders-settings-restore'));
    expect(screen.getByTestId('orders-sort-date-desc')).toBeTruthy();
    expect(screen.queryByTestId('orders-sort-total-asc')).toBeNull();
    expect(JSON.parse(localStorage.getItem('medusapos.order-sort.' + context.baseUrl) ?? 'null')).toEqual({ field: 'date', dir: 'desc' });
  });

  it('shows the billing address under Customer only when enabled and keeps its choice while hidden', async () => {
    billingFetch.mockResolvedValue(billingAnswer([address('order_1', 'Shop St 1')]));
    await mount();
    open();
    expect(column('customerBilling').getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByTestId('orders-row-order_1-customer-billing')).toBeNull();
    fireEvent.click(column('customerBilling'));
    const customer = within(screen.getByTestId('orders-row-order_1-customer'));
    expect(customer.getByTestId('orders-row-order_1-customer-billing').textContent).toBe('Shop St 1, Copenhagen, DK');
    fireEvent.click(column('customer'));
    expect(screen.queryByTestId('orders-settings-column-customerBilling')).toBeNull();
    expect(screen.queryByTestId('orders-settings-column-customerShipping')).toBeNull();
    expect(JSON.parse(localStorage.getItem('medusapos.order-columns.https://store.test|admin@store.test') ?? 'null')).toEqual({
      ...DEFAULT_ORDER_COLUMNS, customerBilling: true, customer: false,
    });
    expect(heads()).not.toContain('Customer');
    expect(screen.queryByTestId('orders-row-order_1-customer')).toBeNull();
    expect(cell('order_1', 'billing')).toBe('Shop St 1, Copenhagen, DK');
    fireEvent.click(column('customer'));
    expect(column('customerBilling').getAttribute('aria-checked')).toBe('true');
    expect(column('customerShipping').getAttribute('aria-checked')).toBe('false');
  });

  it('shows the shipping address under Customer only when enabled and keeps its choice while hidden', async () => {
    billingFetch.mockResolvedValue(billingAnswer([{ ...address('order_1', 'Shop St 1'), shipping_address: { address_1: 'Home St 2', country_code: 'de' } }]));
    await mount();
    open();
    expect(column('customerShipping').getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByTestId('orders-row-order_1-customer-shipping')).toBeNull();
    fireEvent.click(column('customerShipping'));
    const customer = within(screen.getByTestId('orders-row-order_1-customer'));
    expect(customer.getByTestId('orders-row-order_1-customer-shipping').textContent).toBe('Home St 2, DE');
    fireEvent.click(column('customer'));
    expect(screen.queryByTestId('orders-settings-column-customerBilling')).toBeNull();
    expect(screen.queryByTestId('orders-settings-column-customerShipping')).toBeNull();
    fireEvent.click(column('customer'));
    expect(column('customerBilling').getAttribute('aria-checked')).toBe('false');
    expect(column('customerShipping').getAttribute('aria-checked')).toBe('true');
  });

  it('keeps the separate address columns and Payment Method under Total usable with Customer off', async () => {
    await mount();
    open();
    fireEvent.click(column('customer'));
    fireEvent.click(column('billing'));
    expect(heads()).not.toContain('Billing Address');
    fireEvent.click(column('shipping'));
    expect(heads()).toContain('Shipping Address');
    const sheet = within(screen.getByTestId('orders-settings-sheet'));
    fireEvent.click(sheet.getByRole('switch', { name: 'Payment Method', checked: false }));
    expect(cell('order_1', 'total-payment')).toBe('Card reader');
  });

  it('reloads a saved choice on remount and restores the defaults', async () => {
    const view = await mount();
    open();
    fireEvent.click(column('customerBilling'));
    fireEvent.click(column('cashier'));
    fireEvent.click(screen.getByTestId('orders-settings-close'));
    view.unmount();
    await mount();
    expect(heads()).not.toContain('Cashier');
    open();
    expect(column('customerBilling').getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByTestId('orders-settings-restore'));
    expect(column('customerBilling').getAttribute('aria-checked')).toBe('false');
    expect(heads()).toContain('Cashier');
    expect(cell('order_1', 'cashier')).toBe('—');
  });

  it('has no column settings button on a phone and shows the amount even with Total off', async () => {
    setWindowWidth(390, 844);
    saveOrderColumns(localStorage, context.baseUrl, { ...DEFAULT_ORDER_COLUMNS, total: false });
    await mount();
    expect(screen.queryByTestId('orders-settings-button')).toBeNull();
    expect(cell('order_1', 'total')).toBe(formatMoney({ amount: 1500, currency: 'EUR' }));
  });
});
