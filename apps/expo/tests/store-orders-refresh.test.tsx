// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { AppState, type AppStateStatus } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConnectorUnauthorizedError, CustomerServiceError, type StoreOrder, type StoreOrderPage, type SyncContext } from '@tallyui/core';
import { createOrderBuilder, finalizeOrder } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import OrdersScreen, { ORDERS_OFFLINE_TEXT } from '../components/orders-screen';
import { useStoreOrders } from '../lib/store-orders';
import { setWindowWidth } from './window-width';

const { listOrders, route, session, reportUnauthorized, till } = vi.hoisted(() => ({
  till: { recent: [] as unknown[] }, listOrders: vi.fn(), route: { pathname: '/orders' }, reportUnauthorized: vi.fn(),
  session: { baseUrl: 'https://store.test', email: 'admin@store.test', token: 't' },
}));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('expo-router', () => ({
  router: { setParams: vi.fn() }, usePathname: () => route.pathname, useLocalSearchParams: () => ({}),
  Stack: { Screen: () => null }, Redirect: () => null,
}));
vi.mock('../lib/pos-connector', () => ({
  createPosConnector: () => ({ id: 'medusa', listOrders, searchCustomers: vi.fn() }),
  authHeaders: () => ({ Authorization: 'Bearer t' }), storeOrderFilters: () => [],
}));
vi.mock('../lib/session-context', () => ({ useSession: () => ({ session, reportUnauthorized }) }));
vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: () => true }));
vi.mock('../lib/outbox-context', () => ({
  useOutboxContext: () => ({ orders: null, recent: till.recent, state: { pending: 0, sending: false }, stuckCommandIds: [] }),
  useOutboxOrders: () => null,
}));
vi.mock('expo-linking', () => ({ openURL: vi.fn() }));

const order = (id: string, status = 'pending'): StoreOrder => ({
  id, status, reference: id, placedAt: '2026-11-24T09:00:00.000Z', currency: 'EUR', pricesIncludeTax: false,
  customer: null, lines: [], fees: [], shipping: [], coupons: [], taxLines: [], discountMinor: 0,
  discountTaxMinor: 0, taxMinor: 0, totalMinor: 1500, payments: [], refunds: [],
});
const page = (...orders: StoreOrder[]): StoreOrderPage => ({ orders, hasMore: false });
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const filters = {};
const mount = () => renderHook((search: string) => useStoreOrders(session, search, filters, 0, reportUnauthorized, true),
  { initialProps: '' });
let appState: (state: AppStateStatus) => void;
const remove = vi.fn();
beforeEach(() => {
  setWindowWidth(1024, 768);
  vi.useFakeTimers();
  route.pathname = '/orders';
  till.recent = [];
  listOrders.mockReset().mockResolvedValue(page(order('1')));
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ orders: [] }) })));
  vi.spyOn(AppState, 'addEventListener').mockImplementation((_type, handler) => { appState = handler; return { remove }; });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

it('waits a minute, then updates the status without a loading mark', async () => {
  render(<OrdersScreen />);
  await advance(0);
  await advance(59_999);
  expect(listOrders).toHaveBeenCalledTimes(1);
  const status = () => screen.getByTestId('orders-row-1-status').textContent;
  expect(status()).toBe('Pending');
  let finish!: (answer: StoreOrderPage) => void;
  listOrders.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await advance(1);
  expect(listOrders).toHaveBeenCalledTimes(2);
  expect(screen.queryByTestId('orders-searching-line')).toBeNull();
  expect(screen.queryByTestId('orders-loading')).toBeNull();
  await act(async () => finish(page(order('1', 'completed'))));
  expect(status()).toBe('Completed');
});

it('says after 30 seconds that a store that never answers was not reached, and Retry reads again', async () => {
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  listOrders.mockImplementationOnce((context: SyncContext) => context.fetch!('https://store.test/admin/orders')
    .catch(() => { throw new CustomerServiceError('network', 'late'); }));
  render(<OrdersScreen />);
  await advance(29_900);
  expect(screen.queryByText(ORDERS_OFFLINE_TEXT)).toBeNull();
  await advance(100);
  expect(screen.getByText(ORDERS_OFFLINE_TEXT)).toBeTruthy();
  fireEvent.click(screen.getByTestId('orders-retry'));
  await advance(0);
  expect(screen.getByTestId('orders-row-1-status')).toBeTruthy();
  expect(screen.queryByText(ORDERS_OFFLINE_TEXT)).toBeNull();
});

it('pauses off Orders and in the background, reading immediately on each return', async () => {
  const view = render(<OrdersScreen />);
  await advance(0);
  route.pathname = '/sale';
  view.rerender(<OrdersScreen />);
  expect(remove).toHaveBeenCalledTimes(1);
  await advance(300_000);
  expect(listOrders).toHaveBeenCalledTimes(1);
  route.pathname = '/orders';
  view.rerender(<OrdersScreen />);
  await advance(0);
  expect(listOrders).toHaveBeenCalledTimes(2);
  act(() => appState('background'));
  await advance(300_000);
  expect(listOrders).toHaveBeenCalledTimes(2);
  await act(async () => appState('active'));
  expect(listOrders).toHaveBeenCalledTimes(3);
  view.unmount();
  expect(remove).toHaveBeenCalledTimes(2);
});

const ids = (from: number, to: number) => Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => String(from + (to < from ? -i : i)));
const listedIds = (list: { orders: StoreOrder[] }) => list.orders.map(({ id }) => id);
// A store that answers any page from its orders, newest first.
const serve = (held: { ids: string[] }) => listOrders.mockImplementation(async (_, { page, perPage }) => ({
  orders: held.ids.slice((page - 1) * perPage, page * perPage).map(id => order(id)),
  hasMore: held.ids.length > page * perPage, total: held.ids.length,
}));

it('replaces listed orders in place, puts a new one on top and takes the counts from the answer', async () => {
  listOrders.mockResolvedValueOnce({ orders: [order('1'), order('2'), order('3')], hasMore: true, total: 40, unreadable: 1 });
  const { result } = mount();
  await advance(0);
  listOrders.mockResolvedValue({ ...page(order('4'), order('3', 'completed'), order('1', 'canceled')), total: 41, unreadable: 2 });
  await advance(60_000);
  expect(result.current.orders).toEqual([order('4'), order('1', 'canceled'), order('2'), order('3', 'completed')]);
  expect(result.current).toMatchObject({ hasMore: false, total: 41, unreadable: 2, loading: false });
  expect(fetch).toHaveBeenLastCalledWith(expect.stringContaining('id[]=4&id[]=3&id[]=1&limit=3'), expect.anything());
});

it.each([
  ['two new orders on top', ['2', '1'], ['4', '3', '2', '1'], ['4', '3', '2', '1']],
  ['one between two listed orders', ['3', '1'], ['3', '2', '1'], ['3', '2', '1']],
  ['two after the last listed order', ['4', '3'], ['4', '3', '2', '1'], ['4', '3', '2', '1']],
  ['a short answer that shares nothing', ['2', '1'], ['4', '3'], ['4', '3', '2', '1']],
  ['an order the answer repeats', ['1'], ['2', '2', '1'], ['2', '1']],
  ['nothing new, in another order', ['3', '2', '1'], ['1', '3'], ['3', '2', '1']],
])('lists %s', async (_name, before, answer, after) => {
  listOrders.mockResolvedValueOnce({ ...page(...before.map(id => order(id))), total: before.length });
  const { result } = mount();
  await advance(0);
  listOrders.mockResolvedValue({ ...page(...answer.map(id => order(id))), total: after.length });
  await advance(60_000);
  expect(listedIds(result.current)).toEqual(after);
  expect(result.current.total).toBe(after.length);
});

it('reads an empty list again, and leaves it empty without a notice when that fails', async () => {
  listOrders.mockResolvedValueOnce({ ...page(), total: 0 });
  const { result } = mount();
  await advance(0);
  listOrders.mockRejectedValueOnce(new CustomerServiceError('network', 'offline'));
  await advance(60_000);
  expect(result.current).toMatchObject({ orders: [], loaded: true, total: 0, failure: null, loading: false });
  await advance(60_000);
  expect(listOrders).toHaveBeenLastCalledWith(expect.anything(), { page: 1, perPage: 25 });
  expect(listedIds(result.current)).toEqual(['1']);
});

it('does not repeat a list that never loaded', async () => {
  listOrders.mockRejectedValueOnce(new Error('offline'));
  const { result } = mount();
  await advance(120_000);
  expect(listOrders).toHaveBeenCalledTimes(1);
  expect(result.current).toMatchObject({ loaded: false, failure: 'other' });
});

it.each([1, 5])('replaces %i loaded pages with a full answer that shares nothing, and loads more after it', async loaded => {
  const store = { ids: ids(300, 101) };
  serve(store);
  const { result } = mount();
  await advance(0);
  for (let i = 1; i < loaded; i++) await act(async () => result.current.loadMore());
  listOrders.mockRejectedValueOnce(new Error('offline'));
  await act(async () => result.current.loadMore());
  expect(result.current.moreFailed).toBe(true);
  store.ids = ids(600, 101);
  const read = Math.min(4, loaded);
  await advance(60_000);
  expect(listedIds(result.current)).toEqual(ids(600, 601 - read * 25));
  expect(result.current).toMatchObject({ hasMore: true, total: 500, loading: false, moreFailed: false });
  await act(async () => result.current.loadMore());
  expect(listOrders).toHaveBeenLastCalledWith(expect.anything(), { page: read + 1, perPage: 25 });
  expect(listedIds(result.current)).toEqual(ids(600, 576 - read * 25));
});

it('reads one more page once new orders outgrow the loaded ones, and loads more after it', async () => {
  const store = { ids: ids(100, 1) };
  serve(store);
  const { result } = mount();
  await advance(0);
  store.ids = ids(103, 1);
  await advance(60_000);
  expect(listedIds(result.current)).toEqual(ids(103, 76));
  await advance(60_000);
  expect(listOrders).toHaveBeenLastCalledWith(expect.anything(), { page: 1, perPage: 50 });
  expect(listedIds(result.current)).toEqual(ids(103, 54));
  await act(async () => result.current.loadMore());
  expect(listOrders).toHaveBeenLastCalledWith(expect.anything(), { page: 3, perPage: 25 });
  expect(listedIds(result.current)).toEqual(ids(103, 29));
});

it('adds new orders above more than 100 listed ones and leaves the end of the list alone', async () => {
  const store = { ids: ids(200, 1) };
  serve(store);
  const { result } = mount();
  await advance(0);
  for (let i = 1; i < 5; i++) await act(async () => result.current.loadMore());
  store.ids = ids(203, 1);
  listOrders.mockResolvedValueOnce({ orders: ids(203, 104).map(id => order(id)), hasMore: false, total: 203, unreadable: 7 });
  await advance(60_000);
  expect(listOrders).toHaveBeenLastCalledWith(expect.anything(), { page: 1, perPage: 100 });
  expect(listedIds(result.current)).toEqual(ids(203, 76));
  expect(result.current).toMatchObject({ hasMore: true, unreadable: 0, total: 203 });
  await act(async () => result.current.loadMore());
  expect(listOrders).toHaveBeenLastCalledWith(expect.anything(), { page: 6, perPage: 25 });
  expect(listedIds(result.current)).toEqual(ids(203, 54));
});

it("takes the store's total but not its end when the answer stops short of the list", async () => {
  listOrders.mockResolvedValueOnce({ ...page(...ids(25, 1).map(id => order(id))), total: 40 });
  const { result } = mount();
  await advance(0);
  listOrders.mockResolvedValue({ orders: ids(26, 2).map(id => order(id)), hasMore: true, total: 30 });
  await advance(60_000);
  expect(listedIds(result.current)).toEqual(ids(26, 1));
  expect(result.current).toMatchObject({ hasMore: false, total: 30 });
});

it('still counts the orders of a fifth page that could not be read', async () => {
  const store = { ids: ids(125, 1) };
  serve(store);
  const { result } = mount();
  await advance(0);
  for (let i = 1; i < 4; i++) await act(async () => result.current.loadMore());
  listOrders.mockResolvedValueOnce({ orders: [], hasMore: false, total: 125, unreadable: 25 });
  await act(async () => result.current.loadMore());
  await advance(60_000);
  expect(listOrders).toHaveBeenLastCalledWith(expect.anything(), { page: 1, perPage: 100 });
  expect(result.current).toMatchObject({ hasMore: false, unreadable: 25, total: 125 });
});

it("follows the store's total without a filter and keeps it with one", async () => {
  const total = (n: number) => listOrders.mockResolvedValue({ ...page(order('1')), total: n });
  total(10);
  const { result, rerender } = renderHook((value: { status?: string }) => useStoreOrders(session, '', value, 0, reportUnauthorized, true),
    { initialProps: filters });
  await advance(0);
  total(11);
  await advance(60_000);
  expect(result.current.total).toBe(11);
  total(4);
  rerender({ status: 'pending' });
  await advance(0);
  expect(result.current.total).toBe(11);
  // The list's own total shows only above the store's.
  total(12);
  await advance(60_000);
  expect(result.current.total).toBe(12);
  total(5);
  await advance(60_000);
  expect(result.current.total).toBe(11);
});

it.each(['search', 'refresh', 'load more'])('adds nothing from a repeated read overtaken by %s', async by => {
  listOrders.mockResolvedValueOnce({ ...page(order('1')), hasMore: true });
  const { result, rerender } = mount();
  await advance(0);
  let finish!: (answer: StoreOrderPage) => void;
  listOrders.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await advance(60_000);
  if (by === 'search') rerender('ada');
  else await act(async () => (by === 'refresh' ? result.current.retry() : result.current.loadMore()));
  await advance(250);
  await act(async () => finish({ ...page(order('2'), order('1')), total: 2 }));
  expect(listOrders).toHaveBeenCalledTimes(3);
  expect(listedIds(result.current)).toEqual(['1']);
  expect(result.current.total).toBeUndefined();
});

it('shows no notice on a network failure and tries again the next minute', async () => {
  render(<OrdersScreen />);
  await advance(0);
  listOrders.mockRejectedValueOnce(new CustomerServiceError('network', 'offline'));
  await advance(60_000);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByTestId('orders-row-1-status').textContent).toBe('Pending');
  await advance(60_000);
  expect(listOrders).toHaveBeenCalledTimes(3);
});

it.each(['list', 'billing'])('reports a refused %s pass once and waits for a successful list request', async read => {
  const { result } = mount();
  await advance(0);
  if (read === 'list') listOrders.mockRejectedValueOnce(new ConnectorUnauthorizedError('unauthorized', 401));
  else vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 401 }));
  await advance(180_000);
  expect(reportUnauthorized).toHaveBeenCalledTimes(1);
  expect(listOrders).toHaveBeenCalledTimes(2);
  expect(result.current).toMatchObject({ refused: false, failure: null });
  await act(async () => result.current.retry());
  await advance(60_000);
  expect(listOrders).toHaveBeenCalledTimes(4);
});

it('skips overlapping passes, lets a search through and drops the late pass answer for the same id', async () => {
  const { result, rerender } = mount();
  await advance(0);
  let finish!: (answer: StoreOrderPage) => void;
  listOrders.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await advance(120_000);
  expect(listOrders).toHaveBeenCalledTimes(2);
  listOrders.mockResolvedValue(page(order('1', 'completed')));
  rerender('ada');
  await advance(250);
  expect(result.current.orders).toEqual([order('1', 'completed')]);
  await act(async () => finish(page(order('1', 'canceled'))));
  expect(result.current.orders).toEqual([order('1', 'completed')]);
  await advance(60_000);
  expect(listOrders).toHaveBeenCalledTimes(4);
  expect(listOrders).toHaveBeenLastCalledWith(...listOrders.mock.calls[2]);
});

it.each([3, 5])('rereads %i listed pages up to the first 100 orders', async pages => {
  listOrders.mockImplementation(async (_, { page, perPage }) => ({
    orders: Array.from({ length: perPage }, (_, i) => order(String((page - 1) * perPage + i))), hasMore: true,
  }));
  const { result } = mount();
  await advance(0);
  for (let i = 1; i < pages; i++) await act(async () => result.current.loadMore());
  expect(result.current.orders).toHaveLength(pages * 25);
  await advance(60_000);
  expect(listOrders).toHaveBeenCalledTimes(pages + 1);
  expect(listOrders).toHaveBeenLastCalledWith(expect.anything(), { page: 1, perPage: Math.min(100, 25 * pages) });
});

it.each([1, 2])('refreshes the %i loaded pages after the next page fails', async loadedPages => {
  listOrders.mockResolvedValueOnce({ ...page(order('1')), hasMore: true });
  const { result } = mount();
  await advance(0);
  if (loadedPages === 2) {
    listOrders.mockResolvedValueOnce({ ...page(order('2')), hasMore: true });
    await act(async () => result.current.loadMore());
  }
  listOrders.mockRejectedValueOnce(new Error('offline'));
  await act(async () => result.current.loadMore());
  expect(result.current).toMatchObject({ moreFailed: true, failure: null, loaded: true, hasMore: true });
  const changed = result.current.orders.map(o => ({ ...o, status: 'completed' }));
  listOrders.mockResolvedValueOnce(page(...changed));
  await advance(60_000);
  expect(listOrders).toHaveBeenLastCalledWith(expect.anything(), { page: 1, perPage: loadedPages * 25 });
  expect(result.current.orders).toEqual(changed);
  expect(result.current.moreFailed).toBe(true);
});

it('shows a saved note of an order whose details were never read, and nothing else of it', async () => {
  vi.mocked(fetch).mockImplementation(() => new Promise(() => {}));
  const { result } = mount();
  await advance(0);
  const empty = result.current;
  act(() => result.current.showSavedNote('1', 'Knock'));
  expect([...result.current.notes]).toEqual([['1', 'Knock']]);
  for (const key of ['addresses', 'billing', 'editable', 'paymentKinds', 'phones', 'shipping'] as const) expect(result.current[key]).toEqual(empty[key]);
});

it.each([['store', { baseUrl: 'https://other.test' }], ['token', { token: 'u' }]])(
  'a note saved for the %s before it changed is not shown after', async (_name, change) => {
    const { result, rerender } = renderHook(next => useStoreOrders(next, '', filters, 0, reportUnauthorized, true), { initialProps: session });
    await advance(0);
    const { showSavedNote } = result.current;
    rerender({ ...session, ...change });
    await advance(0);
    act(() => showSavedNote('1', 'Knock'));
    expect(result.current.notes.get('1')).toBeUndefined();
    act(() => result.current.showSavedNote('1', 'Bell'));
    act(() => showSavedNote('1', 'Knock'));
    expect(result.current.notes.get('1')).toBe('Bell');
  });

const fulfilmentAnswer = (fulfillment_status?: string) =>
  ({ ok: true, status: 200, json: async () => ({ orders: [{ id: '1', fulfillment_status }] }) }) as unknown as Response;

it('a later read replaces the fulfilment status, a failed one keeps it, and one without it drops it', async () => {
  vi.mocked(fetch).mockResolvedValueOnce(fulfilmentAnswer('not_fulfilled')).mockResolvedValueOnce(fulfilmentAnswer('shipped'))
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(fulfilmentAnswer());
  const { result } = mount();
  expect(result.current.fulfilments.size).toBe(0);
  for (const status of ['not_fulfilled', 'shipped', 'shipped', null]) {
    await advance(status === 'not_fulfilled' ? 0 : 60_000);
    expect(result.current.fulfilments.get('1')).toBe(status);
  }
});

it.each([['store', { baseUrl: 'https://other.test' }], ['token', { token: 'u' }]])(
  'a changed %s drops the fulfilment status', async (_name, change) => {
    vi.mocked(fetch).mockResolvedValueOnce(fulfilmentAnswer('shipped')).mockImplementation(() => new Promise(() => {}));
    const { result, rerender } = renderHook(next => useStoreOrders(next, '', filters, 0, reportUnauthorized, true), { initialProps: session });
    await advance(0);
    expect(result.current.fulfilments.get('1')).toBe('shipped');
    rerender({ ...session, ...change });
    expect(result.current.fulfilments.size).toBe(0);
    await advance(0);
    expect(result.current.fulfilments.size).toBe(0);
  });

it('Orders shows the status its row read answered, in the table and in the sheet', async () => {
  listOrders.mockResolvedValue(page({ ...order('1'), shipping: [{ name: 'Courier', totalMinor: 500, taxMinor: 0 }] }));
  vi.mocked(fetch).mockResolvedValue(fulfilmentAnswer('not_fulfilled'));
  render(<><OrdersScreen /><PortalHost /></>);
  await advance(0);
  expect(screen.getByTestId('orders-row-1-fulfilment').textContent).toBe('Not fulfilled');
  fireEvent.click(screen.getByRole('button', { name: 'Open order #1' }));
  await advance(0);
  expect(screen.getByTestId('order-detail-shipping').textContent).toContain('Courier · Not fulfilled');
});

const openAnswer = (pending_difference: number, rest: object = {}) => ({ ok: true, status: 200, json: async () => ({ orders: [{ id: '1', status: 'pending', currency_code: 'eur',
  summary: { pending_difference }, credit_lines: [], items: [], payment_collections: [{ payments: [{ id: 'p', captured_at: '2026-11-24T09:00:00.000Z' }] }], ...rest }] }) }) as unknown as Response;

it('a later read replaces what is open on an order, a failed one keeps it, and one without it drops it', async () => {
  vi.mocked(fetch).mockResolvedValueOnce(openAnswer(4.76)).mockResolvedValueOnce(openAnswer(-3))
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(openAnswer(0));
  const { result } = mount();
  expect(result.current.unsettled.size).toBe(0);
  for (const [index, owedMinor] of [476, -300, -300, undefined].entries()) {
    await advance(index === 0 ? 0 : 60_000);
    expect(result.current.unsettled.get('1')?.owedMinor).toBe(owedMinor);
  }
});

it('Orders hands a store order\'s sheet what its row read found open', async () => {
  vi.mocked(fetch).mockResolvedValue(openAnswer(4.76));
  render(<><OrdersScreen /><PortalHost /></>);
  await advance(0);
  fireEvent.click(screen.getByRole('button', { name: 'Open order #1' }));
  await advance(0);
  expect(screen.getByTestId('store-order-detail-open-owed').textContent).toBe('€4.76 still to pay. Take it in Medusa Admin.');
});

it('Orders hands this till\'s sale what the row read of its store copy found open', async () => {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Blue shirt', unitPrice: { amount: 1500, currency: 'EUR' } });
  builder.addPayment({ method: 'cash', amountMinor: 1500 });
  const sale = { ...finalizeOrder(builder.getSnapshot()), syncStatus: 'applied', serverId: '1' };
  till.recent = [sale];
  listOrders.mockResolvedValue(page({ ...order('1'), clientOrderId: sale.id }));
  vi.mocked(fetch).mockResolvedValue(openAnswer(4.76));
  render(<><OrdersScreen /><PortalHost /></>);
  await advance(0);
  fireEvent.click(screen.getByRole('button', { name: /^Open order / }));
  await advance(0);
  expect(screen.getByTestId('order-detail-open-owed').textContent).toBe('€4.76 still to pay. Take it in Medusa Admin.');
});
