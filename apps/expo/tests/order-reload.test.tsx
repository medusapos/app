// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { orderReference } from '@tallyui/components';
import { ConnectorUnauthorizedError, type StoreOrder, type StoreOrderPage } from '@tallyui/core';
import { createOrderBuilder, finalizeOrder, type PosOrder } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { REGISTER_ID_KEY } from '../lib/session';
import OrdersScreen from '../components/orders-screen';
import { setWindowWidth } from './window-width';

const { route, setParams, outbox, session, listOrders, getOrders, connector } = vi.hoisted(() => {
  const getOrders = vi.fn<(context: unknown, ids: readonly string[]) => Promise<StoreOrder[]>>();
  return {
    route: { params: {} as Record<string, string | string[]> }, setParams: vi.fn(),
    outbox: { orders: null, recent: [] as PosOrder[], state: { pending: 0, sending: false } },
    session: { baseUrl: 'https://store.test', email: 'admin@store.test', token: 't', capabilities: { orderCreate: 1, pluginContract: 2 } },
    listOrders: vi.fn<() => Promise<StoreOrderPage>>(), getOrders, connector: { getOrders: getOrders as typeof getOrders | undefined },
  };
});
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('expo-router', () => ({
  router: { setParams }, useLocalSearchParams: () => route.params, usePathname: () => '/orders',
  Redirect: () => null, Stack: { Screen: () => null },
}));
vi.mock('../lib/pos-connector', async original => ({
  ...await original<typeof import('../lib/pos-connector')>(),
  createPosConnector: () => ({ id: 'medusa', listOrders, ...connector }),
}));
vi.mock('../lib/session-context', () => {
  const reportUnauthorized = vi.fn();
  return { useSession: () => ({ session, reportUnauthorized }) };
});
vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: () => true }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: () => outbox, useOutboxOrders: () => null }));
vi.mock('expo-linking', () => ({ openURL: vi.fn() }));

const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
builder.addLine({ productId: 'hat', variantId: 'hat', name: 'Red hat', unitPrice: { amount: 1200, currency: 'EUR' } });
builder.addPayment({ method: 'cash', amountMinor: 1200 });
const sale: PosOrder = { ...finalizeOrder(builder.getSnapshot()), syncStatus: 'pending' };
const order: StoreOrder = {
  id: 'order_1', reference: '1001', status: 'completed', placedAt: '2026-11-21T09:00:00.000Z',
  currency: 'EUR', pricesIncludeTax: false, customer: { id: 'ada', name: 'Ada Lovelace' },
  lines: [{ id: 'line_1', name: 'Blue shirt', quantity: 1, subtotalMinor: 1500, subtotalTaxMinor: 0, totalMinor: 1500, taxMinor: 0 }],
  fees: [], shipping: [], coupons: [], taxLines: [], discountMinor: 0, discountTaxMinor: 0, taxMinor: 0, totalMinor: 1500,
  payments: [{ id: 'pay_1', method: 'Card reader', amountMinor: 1500 }], refunds: [],
};
const other = { ...order, id: 'order_2', reference: '1002' };
const cleared = { saleId: undefined, orderId: undefined, view: undefined };
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
async function mount(params: typeof route.params = {}) {
  route.params = params;
  const view = render(<><OrdersScreen /><PortalHost /></>);
  await settle();
  return view;
}

beforeEach(() => {
  setWindowWidth(1024, 768);
  vi.useFakeTimers();
  outbox.recent = [];
  listOrders.mockReset().mockResolvedValue({ orders: [], hasMore: false });
  getOrders.mockReset().mockResolvedValue([]);
  connector.getOrders = getOrders;
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ orders: [] })));
  const data = new Map([[REGISTER_ID_KEY, 'till-a']]);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

it('writes just the store id on row press and clears both ids on dismiss', async () => {
  listOrders.mockResolvedValue({ orders: [order], hasMore: false });
  const view = await mount();
  fireEvent.click(screen.getByRole('button', { name: 'Open order #1001' }));
  await settle();
  const opened = { orderId: order.id, saleId: undefined, view: undefined };
  expect(setParams.mock.calls).toStrictEqual([[opened]]);
  route.params = { orderId: order.id };
  view.rerender(<><OrdersScreen /><PortalHost /></>);
  await settle();
  expect(getOrders).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('store-order-dismiss'));
  await settle();
  expect(setParams.mock.calls).toStrictEqual([[opened], [cleared]]);
  expect(screen.queryByTestId('store-order-detail-sheet')).toBeNull();
});

it('writes just the sale id on row press and clears both ids on dismiss', async () => {
  outbox.recent = [sale];
  await mount();
  fireEvent.click(screen.getByRole('button', { name: `Open order ${orderReference(sale)}` }));
  await settle();
  const opened = { saleId: sale.id, orderId: undefined, view: undefined };
  expect(setParams.mock.calls).toStrictEqual([[opened]]);
  fireEvent.click(screen.getByTestId('order-detail-dismiss'));
  await settle();
  expect(setParams.mock.calls).toStrictEqual([[opened], [cleared]]);
  expect(screen.queryByTestId('order-detail-sheet')).toBeNull();
});

describe("the browser's Back and Forward", () => {
  // jsdom moves through the history on timers, which are the fake ones here.
  const travel = (go: () => void) => act(async () => { go(); await vi.advanceTimersByTimeAsync(10); });
  const address = () => window.location.pathname + window.location.search;
  beforeEach(() => {
    window.history.pushState({ id: 'orders' }, '', '/orders');
    // As Expo Router does, a write replaces the step's address and keeps its id.
    setParams.mockImplementation((next: Record<string, string | undefined>) => {
      const params = new URLSearchParams(window.location.search);
      for (const [key, value] of Object.entries(next)) { if (value) params.set(key, value); else params.delete(key); }
      window.history.replaceState(window.history.state, '', `/orders${params.size ? `?${params}` : ''}`);
    });
  });
  afterEach(() => { setParams.mockReset(); window.history.replaceState(null, '', '/'); });

  it.each([
    { kind: 'till sale', name: `Open order ${orderReference(sale)}`, sheet: 'order-detail-sheet', opened: `/orders?saleId=${sale.id}` },
    { kind: 'store order', name: 'Open order #1001', sheet: 'store-order-detail-sheet', opened: `/orders?orderId=${order.id}` },
  ])('closes and shows again a $kind', async ({ name, sheet, opened }) => {
    outbox.recent = [sale];
    listOrders.mockResolvedValue({ orders: [order], hasMore: false });
    await mount();
    fireEvent.click(screen.getByRole('button', { name }));
    await settle();
    await travel(() => window.history.back());
    expect(screen.queryByTestId(sheet)).toBeNull();
    expect(setParams.mock.lastCall).toStrictEqual([cleared]);
    expect(address()).toBe('/orders');
    await travel(() => window.history.forward());
    expect(screen.getByTestId(sheet)).toBeTruthy();
    expect(address()).toBe(opened);
    expect(getOrders).not.toHaveBeenCalled();
  });

  it('reads an order the list has dropped since', async () => {
    listOrders.mockResolvedValue({ orders: [other], hasMore: false });
    getOrders.mockResolvedValue([order]);
    window.history.pushState({ id: 'orders' }, '', `/orders?orderId=${order.id}&view=receipt`);
    await travel(() => window.history.back());
    await mount();
    await travel(() => window.history.forward());
    expect(getOrders).toHaveBeenCalledOnce();
    expect(screen.getByTestId('store-order-receipt-view')).toBeTruthy();
  });

  it('leaves the second order alone when the first read finds no order late', async () => {
    const third = { ...order, id: 'order_3', reference: '1003' };
    const reads: ((orders: StoreOrder[]) => void)[] = [];
    getOrders.mockImplementation(() => new Promise(resolve => { reads.push(resolve); }));
    listOrders.mockResolvedValue({ orders: [other], hasMore: false });
    for (const { id } of [order, third]) window.history.pushState({ id: 'orders' }, '', `/orders?orderId=${id}`);
    await travel(() => window.history.go(-2));
    await mount();
    await travel(() => window.history.forward());
    await travel(() => window.history.forward());
    expect(reads).toHaveLength(2);
    await act(async () => reads[0]([]));
    expect(screen.queryByTestId('orders-not-found')).toBeNull();
    await act(async () => reads[1]([third]));
    expect(screen.getByTestId('store-order-detail-sheet').textContent).toContain('Order #1003');
  });

  it('adds no second step for a second order opened over the first', async () => {
    listOrders.mockResolvedValue({ orders: [order, other], hasMore: false });
    await mount();
    const steps = window.history.length + 1;
    const rows = ['#1001', '#1002'].map(reference => screen.getByRole('button', { name: `Open order ${reference}` }));
    for (const row of rows) { fireEvent.click(row); await settle(); }
    expect([address(), window.history.length]).toStrictEqual([`/orders?orderId=${other.id}`, steps]);
  });
});

describe.each([
  { kind: 'till sale', ids: { saleId: sale.id } as Record<string, string>, opened: { saleId: sale.id, orderId: undefined }, id: sale.id, sheet: 'order-detail' },
  { kind: 'store order', ids: { orderId: order.id } as Record<string, string>, opened: { orderId: order.id, saleId: undefined }, id: order.id, sheet: 'store-order' },
])('the receipt of a $kind', ({ ids, opened, id, sheet }) => {
  const receipt = () => screen.queryByTestId(`${sheet}-receipt-view`);
  const press = async (element: HTMLElement) => { fireEvent.click(element); await settle(); };
  beforeEach(() => { outbox.recent = [sale]; listOrders.mockResolvedValue({ orders: [order], hasMore: false }); });

  it('is written with the id by the row button and cleared on dismiss', async () => {
    localStorage.setItem(`medusapos.order-columns.${session.baseUrl}`, JSON.stringify({ receipt: true }));
    await mount();
    await press(screen.getByTestId(`orders-row-${id}-receipt-button`));
    expect(receipt()).toBeTruthy();
    expect(setParams.mock.calls).toStrictEqual([[{ ...opened, view: 'receipt' }]]);
    await press(screen.getByTestId(`${sheet}-dismiss`));
    expect(setParams.mock.calls.slice(1)).toStrictEqual([[cleared]]);
  });

  it.each(['Back', 'Close panel'])('writes the view alone when opened inside the sheet and left with %s', async leave => {
    const view = await mount(ids);
    await press(screen.getByRole('button', { name: 'Receipt' }));
    route.params = { ...ids, view: 'receipt' };
    view.rerender(<><OrdersScreen /><PortalHost /></>);
    await settle();
    expect(receipt()).toBeTruthy();
    await press(screen.getByRole('button', { name: leave }));
    expect(receipt()).toBeNull();
    expect(screen.getByTestId(`${sheet}-tab-view`)).toBeTruthy();
    expect(setParams.mock.calls).toStrictEqual([[{ view: 'receipt' }], [{ view: undefined }]]);
  });

  it.each([{ view: 'receipt', shown: true }, { view: 'json', shown: false }, { view: ['receipt'], shown: false }])('opens from view=$view: $shown', async ({ view, shown }) => {
    await mount({ ...ids, view });
    expect(!!receipt()).toBe(shown);
    expect(!!screen.queryByTestId(`${sheet}-tab-view`)).toBe(!shown);
    expect(setParams).not.toHaveBeenCalled();
  });
});

it('waits for the saved sale to reach recent before showing its details', async () => {
  const view = await mount({ saleId: sale.id });
  expect(screen.queryByTestId('order-detail-sheet')).toBeNull();
  outbox.recent = [sale];
  view.rerender(<><OrdersScreen /><PortalHost /></>);
  await settle();
  expect(screen.getByTestId('order-detail-sheet').textContent).toContain(orderReference(sale));
  expect(screen.getByTestId('order-detail-tab-view')).toBeTruthy();
});

it('reads an unlisted order once and opens its details without waiting for the list', async () => {
  let finish!: (page: StoreOrderPage) => void;
  listOrders.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  getOrders.mockResolvedValue([order]);
  vi.mocked(fetch).mockImplementation(async () => Response.json({ orders: [
    { id: order.id, metadata: { tally_note: 'Wrap separately' } }, { id: other.id },
  ] }));
  await mount({ orderId: order.id });
  expect(getOrders).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ capabilities: session.capabilities }), [order.id]);
  expect(screen.getByTestId('store-order-detail-sheet').textContent).toContain('Order #1001');
  expect(screen.getByTestId('store-order-tab-view')).toBeTruthy();
  expect(screen.getByTestId('store-order-detail-note-text').textContent).toBe('Wrap separately');
  await act(async () => finish({ orders: [other], hasMore: false }));
  expect(screen.getByTestId('orders-row-order_2')).toBeTruthy();
  expect(screen.getByTestId('store-order-detail-note-text').textContent).toBe('Wrap separately');
  expect(getOrders).toHaveBeenCalledOnce();
});

it.each([{ answer: [] }, { answer: [other] }])('drops a missing order even if Load more later lists it ($#)', async ({ answer }) => {
  listOrders.mockResolvedValueOnce({ orders: [other], hasMore: true }).mockResolvedValue({ orders: [order], hasMore: false });
  getOrders.mockResolvedValue(answer);
  await mount({ orderId: order.id });
  expect(screen.queryByTestId('store-order-detail-sheet')).toBeNull();
  expect(screen.getByTestId('orders-not-found').textContent).toContain('No order found');
  expect(screen.queryByTestId('orders-open-failed')).toBeNull();
  // A scan leaves the search behind the sheet alone.
  const search = screen.getByTestId('orders-search') as HTMLInputElement;
  const scan = async () => {
    for (const key of [...'1042', 'Enter']) {
      vi.setSystemTime(Date.now() + 10);
      fireEvent.keyDown(document.body, { key });
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
  };
  await scan();
  expect(search.value).toBe('');
  expect(setParams).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('store-order-dismiss'));
  await settle();
  expect(screen.queryByTestId('orders-not-found')).toBeNull();
  expect(setParams.mock.calls).toStrictEqual([[cleared]]);
  fireEvent.click(screen.getByTestId('orders-load-more'));
  await settle();
  expect(screen.getByTestId('orders-row-order_1')).toBeTruthy();
  expect(screen.queryByTestId('store-order-detail-sheet')).toBeNull();
  expect(screen.queryByTestId('orders-not-found')).toBeNull();
  expect(getOrders).toHaveBeenCalledOnce();
  // The address was given up once: the next page ends no second wait.
  expect(setParams.mock.calls).toStrictEqual([[cleared]]);
  await scan();
  expect(search.value).toBe('1042');
});

it('gives up an unlisted order when the individual read fails', async () => {
  listOrders.mockResolvedValue({ orders: [other], hasMore: false });
  getOrders.mockRejectedValue(new Error('Read failed'));
  await mount({ orderId: order.id });
  expect(screen.queryByTestId('store-order-detail-sheet')).toBeNull();
  expect(screen.queryByTestId('orders-not-found')).toBeNull();
  const toast = screen.getByTestId('orders-open-failed');
  expect(toast.textContent).toContain("Couldn't open the order.");
  expect(toast.textContent).toContain('Try again in a moment.');
  expect(setParams.mock.calls).toStrictEqual([[cleared]]);
});

it.each(['refresh', 'search', 'filter', 'open'])('clears the failed-open toast on %s', async action => {
  listOrders.mockResolvedValue({ orders: [other], hasMore: false });
  getOrders.mockRejectedValue(new Error('Read failed'));
  await mount({ orderId: order.id });
  expect(screen.getByTestId('orders-open-failed')).toBeTruthy();
  if (action === 'refresh') fireEvent.click(screen.getByTestId('orders-refresh'));
  if (action === 'search') fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'blue' } });
  if (action === 'filter') fireEvent.click(screen.getByTestId('orders-row-order_2-status-chip'));
  if (action === 'open') fireEvent.click(screen.getByRole('button', { name: 'Open order #1002' }));
  await settle();
  expect(screen.queryByTestId('orders-open-failed')).toBeNull();
});

it('gives up an address without a toast when the individual read is refused', async () => {
  getOrders.mockRejectedValue(new ConnectorUnauthorizedError('unauthorized', 401));
  await mount({ orderId: order.id });
  expect(setParams.mock.calls).toStrictEqual([[cleared]]);
  expect(screen.queryByTestId('orders-open-failed')).toBeNull();
});

it('keeps a listed order when the individual read fails', async () => {
  listOrders.mockResolvedValue({ orders: [order], hasMore: false });
  getOrders.mockRejectedValue(new Error('Read failed'));
  await mount({ orderId: order.id });
  expect(getOrders).toHaveBeenCalledOnce();
  expect(screen.getByTestId('store-order-detail-sheet').textContent).toContain('Order #1001');
  expect(setParams).not.toHaveBeenCalled();
});

it('waits for the list when getOrders is unavailable', async () => {
  connector.getOrders = undefined;
  listOrders.mockResolvedValue({ orders: [order], hasMore: false });
  await mount({ orderId: order.id });
  expect(screen.getByTestId('store-order-detail-sheet').textContent).toContain('Order #1001');
  expect(setParams).not.toHaveBeenCalled();
});

it('gives up an unlisted order quietly when getOrders is unavailable', async () => {
  connector.getOrders = undefined;
  listOrders.mockResolvedValue({ orders: [other], hasMore: false });
  await mount({ orderId: order.id });
  expect(screen.queryByTestId('store-order-detail-sheet')).toBeNull();
  expect(screen.queryByTestId('orders-not-found')).toBeNull();
  expect(screen.queryByTestId('orders-open-failed')).toBeNull();
  expect(setParams.mock.calls).toStrictEqual([[cleared]]);
});

it('keeps the order the cashier opened before the read answered', async () => {
  let finish!: (orders: StoreOrder[]) => void;
  getOrders.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  listOrders.mockResolvedValue({ orders: [other], hasMore: false });
  await mount({ orderId: order.id });
  fireEvent.click(screen.getByRole('button', { name: 'Open order #1002' }));
  await settle();
  expect(screen.getByTestId('store-order-detail-sheet').textContent).toContain('Order #1002');
  await act(async () => finish([order]));
  expect(screen.getByTestId('store-order-detail-sheet').textContent).toContain('Order #1002');
  expect(setParams.mock.calls).toStrictEqual([[{ orderId: other.id, saleId: undefined, view: undefined }]]);
});

it('opens from the list immediately and stays closed after a late answer', async () => {
  let finish!: (orders: StoreOrder[]) => void;
  getOrders.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  listOrders.mockResolvedValue({ orders: [order], hasMore: false });
  await mount({ orderId: order.id });
  fireEvent.click(screen.getByTestId('store-order-dismiss'));
  await settle();
  await act(async () => finish([order]));
  expect(screen.queryByTestId('store-order-detail-sheet')).toBeNull();
  expect(setParams.mock.calls).toStrictEqual([[cleared]]);
});

it('restores only the sale when both ids are given', async () => {
  outbox.recent = [sale];
  listOrders.mockResolvedValue({ orders: [order], hasMore: false });
  await mount({ saleId: sale.id, orderId: order.id });
  expect(screen.getByTestId('order-detail-sheet').textContent).toContain(orderReference(sale));
  expect(screen.queryByTestId('store-order-detail-sheet')).toBeNull();
  expect(getOrders).not.toHaveBeenCalled();
});

it.each([{ saleId: '', orderId: '' }, { saleId: [sale.id], orderId: [order.id] }])('ignores empty or array ids ($#)', async params => {
  outbox.recent = [sale];
  listOrders.mockResolvedValue({ orders: [order], hasMore: false });
  await mount(params);
  expect(screen.queryByTestId('order-detail-sheet')).toBeNull();
  expect(screen.queryByTestId('store-order-detail-sheet')).toBeNull();
  expect(getOrders).not.toHaveBeenCalled();
  expect(setParams).not.toHaveBeenCalled();
});
