// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { AppState, type AppStateStatus } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConnectorUnauthorizedError, CustomerServiceError, type StoreOrder, type StoreOrderPage } from '@tallyui/core';
import OrdersScreen from '../components/orders-screen';
import { useStoreOrders } from '../lib/store-orders';
import { setWindowWidth } from './window-width';

const { listOrders, route, session, reportUnauthorized } = vi.hoisted(() => ({
  listOrders: vi.fn(), route: { pathname: '/orders' }, reportUnauthorized: vi.fn(),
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
  useOutboxContext: () => ({ orders: null, recent: [], state: { pending: 0, sending: false }, stuckCommandIds: [] }),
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

it('keeps listed ids, sequence and counts, reading billing only for replacements', async () => {
  listOrders.mockResolvedValueOnce({ orders: [order('1'), order('2'), order('3')], hasMore: true, total: 40, unreadable: 1 });
  const { result } = mount();
  await advance(0);
  listOrders.mockResolvedValue(page(order('4'), order('3', 'completed'), order('1', 'canceled')));
  await advance(60_000);
  expect(result.current.orders).toEqual([order('1', 'canceled'), order('2'), order('3', 'completed')]);
  expect(result.current).toMatchObject({ hasMore: true, total: 40, unreadable: 1, loading: false });
  expect(fetch).toHaveBeenLastCalledWith(expect.stringContaining('id[]=1&id[]=3&limit=2'), expect.anything());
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
