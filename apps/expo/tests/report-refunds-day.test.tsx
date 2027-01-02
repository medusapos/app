// @vitest-environment jsdom
// Reports' reads of the store's refunds from plugin contract 23: the hook with the till's real order store, a mocked
// connector for the range and by-id reads, and a mocked `fetch` for the read of older orders changed since.
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SalesFilters } from '@tallyui/components';
import type { StoreOrder, StoreOrderPage, SyncContext } from '@tallyui/core';
import { createOrderBuilder, finalizeOrder, type PosOrder } from '@tallyui/pos';
import { closeOrderStores, openOrderStore } from '../lib/order-store';
import { REPORT_REFRESH_MS, useReportStoreRefunds } from '../lib/report-refunds';
import { countedSales, localDay, localDayStartIso, salesRoomFigures } from '../lib/reports';
import type { Session } from '../lib/session';

const listOrders = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<StoreOrderPage>>());
const getOrders = vi.hoisted(() => vi.fn<(context: SyncContext, ids: string[]) => Promise<StoreOrder[]>>());
vi.mock('../lib/pos-connector', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/pos-connector')>();
  return { ...actual, createPosConnector: () => ({ ...actual.createPosConnector(), listOrders, getOrders }) };
});
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));

const daysAgo = (days: number, hour = 12) => { const now = new Date(); return new Date(now.getFullYear(), now.getMonth(), now.getDate() - days, hour); };
const day = (days: number) => localDay(daysAgo(days));
const now = daysAgo(0, 0).toISOString();
const filtersOn = (days: number): SalesFilters => ({ preset: 'custom', range: { from: day(days), to: day(days) }, compare: 'none' as SalesFilters['compare'],
  status: 'all', cashierId: null, registerId: null });

function sale(id: string, days: number, more: Partial<PosOrder> = {}): PosOrder {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount: 1000, currency: 'EUR' } });
  builder.addPayment({ method: 'cash', amountMinor: 1000 });
  return { ...finalizeOrder(builder.getSnapshot()), id, createdAt: daysAgo(days).toISOString(), syncStatus: 'applied', ...more };
}
type Refund = NonNullable<StoreOrder['refunds']>[number];
const refund = (id: string, amountMinor = 400, refundedAt: string | undefined = now) => ({ id, amountMinor, refundedAt }) as Refund;
function storeOrder(id: string, clientOrderId: string | undefined, refunds: Refund[], days = 40): StoreOrder {
  return { id, clientOrderId, reference: id, status: 'completed', placedAt: daysAgo(days).toISOString(), currency: 'EUR', pricesIncludeTax: false,
    customer: null, lines: [], fees: [], shipping: [], coupons: [], taxLines: [], discountMinor: 0, discountTaxMinor: 0, taxMinor: 0,
    totalMinor: 1000, payments: [], refunds };
}
/** What the plugin's list says of an order: no refund date. */
const hit = ({ id, clientOrderId, refunds }: StoreOrder) => ({ id, clientOrderId, refunds: refunds!.map(({ id, amountMinor }) => ({ id, amountMinor })) });
const answer = (orders: StoreOrder[], hasMore = false, total = orders.length) => new Response(JSON.stringify({ orders: orders.map(hit), hasMore, total }));

let n = 0;
let baseUrl: string;
let store: Awaited<ReturnType<typeof openOrderStore>>;
const fetchMock = vi.fn<typeof fetch>();
beforeEach(async () => {
  for (const mock of [listOrders, getOrders, fetchMock]) mock.mockReset();
  listOrders.mockResolvedValue({ orders: [], hasMore: false });
  fetchMock.mockImplementation(async () => answer([]));
  vi.stubGlobal('fetch', fetchMock);
  baseUrl = `https://refund-day-${++n}.test`;
  store = await openOrderStore(baseUrl);
});
afterEach(async () => { vi.useRealTimers(); cleanup(); await closeOrderStores(); vi.unstubAllGlobals(); });

/** Mounts the hook as Reports does: its sales are those from the start of the window, here the one day `days` ago. */
async function mount(local: PosOrder[], { days = 0, pluginContract = 23 } = {}) {
  for (const order of local) await store.orders.insert(order);
  const session = { baseUrl, email: 'admin@store.test', token: 'token', capabilities: { orderCreate: 1, orderRefund: 1, pluginContract } } as Session;
  const filters = filtersOn(days);
  const inWindow = (orders: PosOrder[]) => countedSales(orders.filter((order) => [order.createdAt, order.sendAt ?? ''].some((at) => at >= localDayStartIso(day(days)))));
  const options = { period: filters.range, active: true, online: true };
  const view = renderHook(({ sales }) => useReportStoreRefunds(session, filters.range, sales, store.orders, options), { initialProps: { sales: inWindow(local) } });
  const figures = (sales = inWindow(local)) => {
    const read = view.result.current;
    if (read.state !== 'ready') throw new Error(`The read is ${read.state}`);
    return salesRoomFigures(sales, filters, 'EUR', read.refunds, undefined, undefined, undefined, read.webOrders, read.olderSales);
  };
  const settled = (state: 'ready' | 'failed') => waitFor(() => expect(view.result.current.state).toBe(state));
  return { ...view, figures, settled, refunded: () => figures().figures.refunds.amountMinor };
}
const urls = () => fetchMock.mock.calls.map(([url]) => new URL(String(url)));

describe('a refund counts on its day: the reads', () => {
  it('row 4: the extra read finds a sale of 40 days ago, and only its refund counts', async () => {
    const old = storeOrder('store-old', 'old', [{ ...refund('r1'), reason: 'Too small' }]);
    fetchMock.mockImplementation(async () => answer([old]));
    getOrders.mockResolvedValue([old]);
    const view = await mount([sale('old', 40), sale('new', 0)]);
    await view.settled('ready');
    const { figures, periodOrders, periodRefunds, notSentCount } = view.figures();
    expect(figures.refunds).toMatchObject({ count: 1, amountMinor: 400, orders: 1 });
    expect(figures.totals).toMatchObject({ orderCount: 1, grossMinor: 1000 });
    expect(periodOrders.map(({ id }) => id)).toEqual(['new']);
    expect(notSentCount).toBe(0);
    expect(periodRefunds).toMatchObject([{ order: { id: 'old' }, at: now, reason: 'Too small', amountMinor: 400 }]);
    // It starts where the range read does, so the two leave no gap and never overlap.
    const [url] = urls();
    const start = localDayStartIso(day(1));
    expect([url.searchParams.get('modifiedAfter'), url.searchParams.get('before')]).toEqual([start, start]);
    expect(JSON.stringify(listOrders.mock.calls[0])).toContain(start);
    expect(fetchMock.mock.calls[0][1]?.headers).toEqual((listOrders.mock.calls[0][0] as SyncContext).headers);
    expect(getOrders.mock.calls.map(([, ids]) => ids)).toEqual([['store-old']]);
  });

  it('row 2: a sale of yesterday, refunded today, comes from the range read with no request by id', async () => {
    listOrders.mockResolvedValue({ orders: [storeOrder('store-y', 'yesterday', [refund('r1')], 1)], hasMore: false });
    const view = await mount([sale('yesterday', 1)]);
    await view.settled('ready');
    expect(view.refunded()).toBe(400);
    expect(view.figures().periodOrders).toEqual([]);
    expect(getOrders).not.toHaveBeenCalled();
  });

  it.each([[0, 0], [1, 400]])('row 7: at contract 22 the day %i days ago shows %i and nothing more is asked', async (days, amountMinor) => {
    listOrders.mockResolvedValue({ orders: [storeOrder('store-y', 'yesterday', [refund('r1')], 1)], hasMore: false });
    const view = await mount([sale('yesterday', 1)], { days, pluginContract: 22 });
    await view.settled('ready');
    expect(view.result.current).toMatchObject({ incomplete: false });
    expect(view.refunded()).toBe(amountMinor);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getOrders).not.toHaveBeenCalled();
  });

  it.each([['11: another till\'s sale', 'elsewhere'], ['12: a web order', undefined]])('row %s counts nothing and costs no request by id', async (_, clientOrderId) => {
    fetchMock.mockImplementation(async () => answer([storeOrder('store-x', clientOrderId, [refund('r1')])]));
    const view = await mount([sale('old', 40)]);
    await view.settled('ready');
    expect(view.refunded()).toBe(0);
    expect(getOrders).not.toHaveBeenCalled();
  });

  it('a changed order of this till without a refund costs no request by id', async () => {
    fetchMock.mockImplementation(async () => answer([storeOrder('store-old', 'old', [])]));
    const view = await mount([sale('old', 40)]);
    await view.settled('ready');
    expect(getOrders).not.toHaveBeenCalled();
  });

  it.each([['another id', 'first-id'], ['no id', undefined]])('row 13: a reopened sale is matched by its store order, which carries %s', async (_, clientOrderId) => {
    const old = storeOrder('store-old', clientOrderId, [refund('r1')]);
    fetchMock.mockImplementation(async () => answer([old]));
    getOrders.mockResolvedValue([old]);
    const view = await mount([sale('reopened', 40, { storeOrderId: 'store-old' })]);
    await view.settled('ready');
    expect(view.refunded()).toBe(400);
  });

  it('row 17: the hook is reading until the extra read is done', async () => {
    let release = (_: Response) => {};
    fetchMock.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const view = await mount([sale('new', 0)]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    expect(view.result.current.state).toBe('reading');
    await act(async () => { release(answer([])); });
    await view.settled('ready');
  });

  it.each<[string, () => Response]>([
    ['400', () => new Response('{}', { status: 400 })], ['500', () => new Response('{}', { status: 500 })],
    ['an unreadable body', () => new Response('<html>')],
  ])('row 17: %s fails the read, and Retry reads every part again', async (_, bad) => {
    const old = storeOrder('store-old', 'old', [refund('r1')]);
    fetchMock.mockImplementation(async () => bad());
    getOrders.mockResolvedValue([old]);
    const view = await mount([sale('old', 40)]);
    await view.settled('failed');
    const ranges = listOrders.mock.calls.length;
    fetchMock.mockImplementation(async () => answer([old]));
    act(() => view.result.current.retry());
    expect(view.result.current.state).toBe('reading');
    await view.settled('ready');
    expect(view.refunded()).toBe(400);
    expect(listOrders.mock.calls.length).toBe(ranges + 1);
  });

  it('row 17: a store that never answers fails the read after 30 seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    fetchMock.mockImplementation(() => new Promise(() => {}));
    const view = await mount([sale('new', 0)]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(view.result.current.state).toBe('reading');
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await view.settled('failed');
  });

  it('row 18: both pages of the extra read count', async () => {
    const orders = [storeOrder('store-a', 'a', [refund('r1')]), storeOrder('store-b', 'b', [refund('r2', 100)])];
    fetchMock.mockImplementation(async (url) => new URL(String(url)).searchParams.get('page') === '1' ? answer([orders[0]], true, 2) : answer([orders[1]], false, 2));
    getOrders.mockImplementation(async (_, ids) => orders.filter(({ id }) => ids.includes(id)));
    const view = await mount([sale('a', 40), sale('b', 41)]);
    await view.settled('ready');
    expect(view.refunded()).toBe(500);
    expect(urls()).toHaveLength(2);
  });

  it('h: keeps the refund found in an incomplete quiet read until a whole read takes its place', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], shouldAdvanceTime: true }); // waitFor looks again on setInterval
    const old = storeOrder('store-old', 'old', [refund('r1')]);
    getOrders.mockResolvedValue([old]);
    const view = await mount([sale('old', 40)]);
    await view.settled('ready');
    expect(view.refunded()).toBe(0);
    fetchMock.mockImplementation(async (url) => new URL(String(url)).searchParams.get('page') === '1' ? answer([old], true, 2) : answer([], false, 2));
    await act(async () => { vi.advanceTimersByTime(REPORT_REFRESH_MS); });
    await waitFor(() => expect(view.refunded()).toBe(400));
    expect(view.result.current).toMatchObject({ incomplete: true });
    fetchMock.mockImplementation(async () => answer([old]));
    // The next read starts only once the last one's place is free again, which no result shows, so the interval ticks on until it starts.
    const before = fetchMock.mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(600_000); });
    for (let ticks = 0; ticks < 30 && fetchMock.mock.calls.length === before; ticks++) {
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 50); }); vi.advanceTimersByTime(REPORT_REFRESH_MS); });
    }
    await waitFor(() => expect(view.result.current).toMatchObject({ incomplete: false }));
    expect(view.refunded()).toBe(400);
  });

  it('row 19: a reopened sale of today, its order found by every read, counts once', async () => {
    const order = storeOrder('store-1', 'first-id', [refund('r1')]);
    listOrders.mockResolvedValue({ orders: [order], hasMore: false });
    fetchMock.mockImplementation(async () => answer([order]));
    getOrders.mockResolvedValue([order]);
    const view = await mount([sale('reopened', 0, { storeOrderId: 'store-1' })]);
    await view.settled('ready');
    expect(view.figures().figures.refunds).toMatchObject({ count: 1, amountMinor: 400 });
  });

  it.each([[0, 400], [1, 0], [2, 0]])('resend row 8: sold with the clock ahead, sent again 2 days ago, refunded today: the day %i days ago shows %i', async (days, amountMinor) => {
    const order = storeOrder('store-1', 'resent', [refund('r1')], 2);
    listOrders.mockResolvedValue({ orders: [order], hasMore: false });
    fetchMock.mockImplementation(async () => answer([order]));
    getOrders.mockResolvedValue([order]);
    const view = await mount([sale('resent', 1, { sendAt: daysAgo(2).toISOString() })], { days });
    await view.settled('ready');
    const { figures, periodOrders } = view.figures();
    expect(figures.refunds).toMatchObject({ count: amountMinor ? 1 : 0, amountMinor });
    expect([figures.totals.orderCount, periodOrders.length]).toEqual(days === 2 ? [1, 1] : [0, 0]);
  });

  it('resend row 10: a sale of yesterday sent again and refunded today counts once each, and is no older sale', async () => {
    const order = storeOrder('store-1', 'resent', [refund('r1')], 0);
    listOrders.mockResolvedValue({ orders: [order], hasMore: false });
    fetchMock.mockImplementation(async () => answer([order]));
    getOrders.mockResolvedValue([order]);
    const view = await mount([sale('resent', 1, { sendAt: daysAgo(0).toISOString() })]);
    await view.settled('ready');
    const { figures, periodOrders } = view.figures();
    expect(figures.totals).toMatchObject({ orderCount: 1, grossMinor: 1000, grossAfterRefundsMinor: 600 });
    expect(figures.refunds).toMatchObject({ count: 1, amountMinor: 400, orders: 1 });
    expect(periodOrders.map(({ id }) => id)).toEqual(['resent']);
    expect(view.result.current).toMatchObject({ olderSales: [] });
  });

  it('an old refused sale found with the sale that replaced it: only the new sale\'s refund counts', async () => {
    const found = [storeOrder('store-refused', 'refused', [refund('r1')]), storeOrder('store-new', 'new', [refund('r2', 100)])];
    fetchMock.mockImplementation(async () => answer(found));
    getOrders.mockResolvedValue(found);
    const view = await mount([sale('refused', 40, { syncStatus: 'rejected' }), sale('new', 40, { saleId: 'refused' })]);
    await view.settled('ready');
    expect(view.figures().figures.refunds).toMatchObject({ count: 1, amountMinor: 100 });
  });

  it('a refused sale of today that was replaced does not come back as an older sale', async () => {
    listOrders.mockResolvedValue({ orders: [storeOrder('store-refused', 'refused', [refund('r1')], 0)], hasMore: false });
    const view = await mount([sale('refused', 0, { syncStatus: 'rejected' }), sale('new', 0, { saleId: 'refused' })]);
    await view.settled('ready');
    expect(view.figures().figures.refunds).toMatchObject({ count: 0, amountMinor: 0 });
  });

  it('row 20: a by-id answer that lacks an asked order fails the read', async () => {
    const orders = [storeOrder('store-a', 'a', [refund('r1')]), storeOrder('store-b', 'b', [refund('r2')])];
    fetchMock.mockImplementation(async () => answer(orders));
    getOrders.mockResolvedValue([orders[0]]);
    const view = await mount([sale('a', 40), sale('b', 41)]);
    await view.settled('failed');
  });

  it('a failed read by id, and a failed look-up in the till, fail the read', async () => {
    const old = storeOrder('store-old', 'old', [refund('r1')]);
    fetchMock.mockImplementation(async () => answer([old]));
    getOrders.mockRejectedValue(new TypeError('Failed to fetch'));
    const view = await mount([sale('old', 40)]);
    await view.settled('failed');
    getOrders.mockResolvedValue([old]);
    const find = vi.spyOn(store.orders, 'find').mockImplementation(() => { throw new Error('storage'); });
    act(() => view.result.current.retry());
    await waitFor(() => expect(find).toHaveBeenCalled());
    await view.settled('failed');
    find.mockRestore();
  });

  it('a new sale does not start the extra read again', async () => {
    const view = await mount([sale('one', 0)]);
    await view.settled('ready');
    view.rerender({ sales: [sale('one', 0), sale('two', 0)] });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(view.result.current.state).toBe('ready');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('drops the late answer of a read that Retry or leaving the page replaced', async () => {
    const signals: AbortSignal[] = [], late: ((answer: Response) => void)[] = [];
    fetchMock.mockImplementation((_, init) => { signals.push(init!.signal!); return new Promise((resolve) => { late.push(resolve); }); });
    const view = await mount([sale('new', 0)]);
    await waitFor(() => expect(late).toHaveLength(1));
    act(() => view.result.current.retry());
    await waitFor(() => expect(late).toHaveLength(2));
    expect(signals.map(({ aborted }) => aborted)).toEqual([true, false]);
    await act(async () => { late[0](new Response('{}', { status: 500 })); });
    expect(view.result.current.state).toBe('reading');
    await act(async () => { late[1](answer([])); });
    await view.settled('ready');
  });

  it('a quiet read asks for the older orders too; one that fails changes nothing, one that works is shown', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'], shouldAdvanceTime: true });
    const old = storeOrder('store-old', 'old', [refund('r1')]);
    getOrders.mockResolvedValue([old]);
    const view = await mount([sale('old', 40)]);
    await view.settled('ready');
    expect(view.refunded()).toBe(0);
    fetchMock.mockImplementation(async () => new Response('{}', { status: 500 }));
    await act(async () => { vi.advanceTimersByTime(REPORT_REFRESH_MS); });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(view.refunded()).toBe(0);
    fetchMock.mockImplementation(async () => answer([old]));
    await act(async () => { vi.advanceTimersByTime(REPORT_REFRESH_MS); });
    await waitFor(() => expect(view.refunded()).toBe(400));
  });
});

describe('a store order that can\'t be read', () => {
  type Served = 'good' | 'no quantity' | 401 | 404 | 500 | 'html' | 'offline';
  const raw = (id: string, quantity: number) => ({ id, status: 'completed', created_at: daysAgo(40).toISOString(), currency_code: 'eur', metadata: { tally_client_id: id },
    total: 10, tax_total: 0, discount_total: 0, discount_tax_total: 0,
    items: [{ id: `line-${id}`, title: 'Shirt', quantity, total: 10, tax_total: 0, original_total: 10, original_tax_total: 0 }],
    payment_collections: [{ payments: [{ id: `pay-${id}`, provider_id: 'pp_system_default', amount: 10, refunds: [{ id: `r-${id}`, amount: 4, created_at: now }] }] }] });
  /** The connector's own read by id over a store that serves these orders; `changed` are those the list of changed orders names. */
  async function serve(orders: Record<string, Served>, changed = Object.keys(orders)) {
    const { createPosConnector } = await vi.importActual<typeof import('../lib/pos-connector')>('../lib/pos-connector');
    getOrders.mockImplementation((context, ids) => createPosConnector().getOrders!(context, ids) as Promise<StoreOrder[]>);
    fetchMock.mockImplementation(async (url) => {
      const { pathname, searchParams } = new URL(String(url));
      if (searchParams.has('modifiedAfter')) return answer(changed.map((id) => storeOrder(id, id, [refund(`r-${id}`)])));
      if (!pathname.startsWith('/admin/orders/')) return answer([]);
      const id = pathname.split('/').at(-1)!, served = orders[id];
      if (served === 'offline') throw new TypeError('Failed to fetch');
      if (served === 'html') return new Response('<html>');
      if (typeof served === 'number') return new Response('{}', { status: served });
      return new Response(JSON.stringify({ order: raw(id, served === 'good' ? 1 : 0) }));
    });
  }
  const asked = () => urls().filter(({ pathname }) => pathname.startsWith('/admin/orders/')).map(({ pathname }) => pathname.split('/').at(-1));
  const count = (view: Awaited<ReturnType<typeof mount>>) => (view.result.current as { unreadable?: number }).unreadable;

  it('a: is left out and counted, and the good one counts', async () => {
    await serve({ bad: 'no quantity', good: 'good' });
    const view = await mount([sale('bad', 40), sale('good', 41)]);
    await view.settled('ready');
    expect([view.refunded(), count(view)]).toEqual([400, 1]);
    expect(view.figures().periodRefunds.map(({ order }) => order.id)).toEqual(['good']);
    expect(asked()).toEqual(['bad', 'bad', 'good']);
  });

  it('b: two of two are left out, and a refund of the range read still counts', async () => {
    listOrders.mockResolvedValue({ orders: [storeOrder('store-y', 'yesterday', [refund('r1', 300)], 1)], hasMore: false });
    await serve({ bad: 'no quantity', worse: 'no quantity' });
    const view = await mount([sale('bad', 40), sale('worse', 41), sale('yesterday', 1)]);
    await view.settled('ready');
    expect([view.refunded(), count(view)]).toEqual([300, 2]);
    expect(view.figures().periodRefunds.map(({ order }) => order.id)).toEqual(['yesterday']);
  });

  it.each<[string, Served]>([['c: answers 500', 500], ['d: is not in the store', 404], ['answers no JSON', 'html'], ['gets no connection', 'offline'], ['is refused', 401]])(
    'the read fails when another order %s', async (_, other) => {
      await serve({ bad: 'no quantity', other });
      const view = await mount([sale('bad', 40), sale('other', 41)]);
      await view.settled('failed');
      expect(asked()).toEqual(['bad', 'bad', 'other']);
    });

  it('e: among the orders the range read missed, it is left out and counted; one not in the store is not', async () => {
    await serve({ bad: 'no quantity', gone: 404, good: 'good' }, []);
    const view = await mount(['bad', 'gone', 'good'].map((id) => sale(`till-${id}`, 0, { storeOrderId: id })));
    await view.settled('ready');
    expect([view.refunded(), count(view)]).toEqual([400, 1]);
  });

  it('f: drops out of the count once a quiet read can read it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'], shouldAdvanceTime: true });
    await serve({ bad: 'no quantity', good: 'good' });
    const view = await mount([sale('bad', 40), sale('good', 41)]);
    await view.settled('ready');
    expect([view.refunded(), count(view)]).toEqual([400, 1]);
    await serve({ bad: 'good', good: 'good' });
    await act(async () => { vi.advanceTimersByTime(REPORT_REFRESH_MS); });
    await waitFor(() => expect([view.refunded(), count(view)]).toEqual([800, 0]));
  });

  it('g: when all can be read, each is asked once', async () => {
    await serve({ one: 'good', two: 'good' });
    const view = await mount([sale('one', 40), sale('two', 41)]);
    await view.settled('ready');
    expect([view.refunded(), count(view)]).toEqual([800, 0]);
    expect(asked()).toEqual(['one', 'two']);
  });

  it('h: counts once when both reads ask for it', async () => {
    await serve({ bad: 'no quantity' });
    const view = await mount([sale('reopened', 0, { storeOrderId: 'bad' })]);
    await view.settled('ready');
    expect([view.refunded(), count(view)]).toEqual([0, 1]);
    expect(asked()).toEqual(['bad', 'bad', 'bad', 'bad']);
  });
});
