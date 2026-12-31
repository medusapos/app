// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerCapabilities, StoreOrder, SyncContext } from '@tallyui/core';
import type { Session } from '../lib/session';
import { readFetch } from '../lib/limited-fetch';
import { useStoreOrderWithRefundLines } from '../lib/store-orders';

const { getOrders } = vi.hoisted(() => ({ getOrders: vi.fn<(context: SyncContext, ids: readonly string[]) => Promise<StoreOrder[]>>() }));
vi.mock('../lib/pos-connector', () => ({
  createPosConnector: () => ({ id: 'medusa', getOrders }),
  authHeaders: () => ({ Authorization: 'Bearer t' }),
  storeOrderFilters: () => [],
}));

const makeSession = (pluginContract: number): Session => ({ baseUrl: 'https://store.test', email: 'ada@store.test', token: 't',
  capabilities: { pluginContract } as unknown as ServerCapabilities });
// One object per contract, as the session context hands the screen: a new capabilities object would read again.
const SESSION_6 = makeSession(6);
const SESSION_5 = makeSession(5);
const line = { id: 'line_1', name: 'Blue shirt', quantity: 2, subtotalMinor: 1200, subtotalTaxMinor: 0, totalMinor: 1200, taxMinor: 0 };
function storeOrder(refunds: StoreOrder['refunds'] = [{ id: 'refund_01', amountMinor: 600 }]): StoreOrder {
  return {
    id: 'order_1', reference: '1001', status: 'completed', placedAt: '2026-11-26T09:00:00.000Z', currency: 'EUR', customer: null,
    pricesIncludeTax: false, lines: [line], fees: [], shipping: [], coupons: [], taxLines: [], discountMinor: 0,
    discountTaxMinor: 0, taxMinor: 0, totalMinor: 1200, payments: [{ id: 'pay_1', method: 'cash', amountMinor: 1200 }],
    refunds,
  };
}
const withLines = (quantity = 1): StoreOrder => storeOrder([{ id: 'refund_01', amountMinor: 600,
  lines: [{ orderLineId: 'line_1', quantity, netMinor: 600 * quantity, taxMinor: 0 }] }]);
function deferred() {
  let resolve!: (orders: StoreOrder[]) => void;
  const promise = new Promise<StoreOrder[]>((done) => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => { cleanup(); getOrders.mockReset(); });

describe('useStoreOrderWithRefundLines', () => {
  it('L1: at contract 6 reads the open order once through getOrders with the capabilities, and returns its refund lines', async () => {
    const read = withLines();
    getOrders.mockResolvedValue([read]);
    const listed = storeOrder();
    const { result } = renderHook(() => useStoreOrderWithRefundLines(SESSION_6, listed, 0));
    expect(result.current.order).toBe(listed);
    expect(result.current.details).toBe('loading');
    await waitFor(() => expect(result.current.order).toBe(read));
    expect(result.current.details).toBeUndefined();
    expect(getOrders).toHaveBeenCalledTimes(1);
    const [context, ids] = getOrders.mock.calls[0]!;
    expect(ids).toEqual(['order_1']);
    expect(context).toMatchObject({ connectorId: 'medusa', baseUrl: 'https://store.test',
      headers: { Authorization: 'Bearer t' }, capabilities: { pluginContract: 6 } });
    expect(context.fetch).toBe(readFetch); // ends after 30 seconds
    expect(context.signal).toBeInstanceOf(AbortSignal);
    expect(result.current.order?.refunds[0]?.lines).toEqual([{ orderLineId: 'line_1', quantity: 1, netMinor: 600, taxMinor: 0 }]);
  });

  it('L2: at contract 5 never calls getOrders and returns the list order', async () => {
    const listed = storeOrder();
    const { result } = renderHook(() => useStoreOrderWithRefundLines(SESSION_5, listed, 0));
    await act(async () => {});
    expect(getOrders).not.toHaveBeenCalled();
    expect(result.current.order).toBe(listed);
    expect(result.current.details).toBeUndefined();
  });

  it('L3: an order with no refunds, or no order, never calls getOrders', async () => {
    const listed = storeOrder([]);
    const { result } = renderHook(() => useStoreOrderWithRefundLines(SESSION_6, listed, 0));
    const none = renderHook(() => useStoreOrderWithRefundLines(SESSION_6, null, 0));
    await act(async () => {});
    expect(getOrders).not.toHaveBeenCalled();
    expect(result.current.order).toBe(listed);
    expect(none.result.current.order).toBeNull();
  });

  it('L4: a failed read returns the list order and throws nothing', async () => {
    getOrders.mockRejectedValue(new Error('offline'));
    const listed = storeOrder();
    const { result } = renderHook(() => useStoreOrderWithRefundLines(SESSION_6, listed, 0));
    await act(async () => {});
    expect(getOrders).toHaveBeenCalledTimes(1);
    expect(result.current.order).toBe(listed);
    expect(result.current.details).toBe('failed');

    const second = deferred();
    getOrders.mockReturnValueOnce(second.promise);
    act(() => result.current.retry());
    expect(getOrders).toHaveBeenNthCalledWith(2, expect.anything(), ['order_1']);
    expect(result.current.details).toBe('loading');
    const read = withLines();
    await act(async () => { second.resolve([read]); });
    expect(result.current.details).toBeUndefined();
    expect(result.current.order).toBe(read);
  });

  it('L5: a change of applied count reads again, and an older answer arriving last never replaces the newer one', async () => {
    const first = deferred();
    const second = deferred();
    getOrders.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const listed = storeOrder();
    const { result, rerender } = renderHook(({ applied }) => useStoreOrderWithRefundLines(SESSION_6, listed, applied),
      { initialProps: { applied: 0 } });
    rerender({ applied: 1 });
    expect(getOrders).toHaveBeenCalledTimes(2);
    expect(getOrders.mock.calls[0]![0].signal?.aborted).toBe(true);
    const newer = withLines(2);
    await act(async () => { second.resolve([newer]); });
    expect(result.current.order).toBe(newer);
    await act(async () => { first.resolve([withLines(1)]); });
    expect(result.current.order).toBe(newer);
  });

  it('L6: switching orders returns the new listed order until its own read resolves', async () => {
    const firstRead = withLines();
    const second = deferred();
    getOrders.mockResolvedValueOnce([firstRead]).mockReturnValueOnce(second.promise);
    const { result, rerender } = renderHook(({ listed }) => useStoreOrderWithRefundLines(SESSION_6, listed, 0),
      { initialProps: { listed: storeOrder() } });
    await waitFor(() => expect(result.current.order).toBe(firstRead));

    const refund = { id: 'refund_02', amountMinor: 1200 };
    const secondListed = { ...storeOrder([refund]), id: 'order_2' };
    rerender({ listed: secondListed });
    expect(getOrders).toHaveBeenNthCalledWith(2, expect.anything(), ['order_2']);
    expect(result.current.order).toBe(secondListed);
    expect(result.current.order?.id).toBe('order_2');

    const secondRead = { ...secondListed, refunds: [{ ...refund,
      lines: [{ orderLineId: 'line_1', quantity: 2, netMinor: 1200, taxMinor: 0 }] }] };
    await act(async () => { second.resolve([secondRead]); });
    expect(result.current.order).toBe(secondRead);
  });

  it('L7: a reread that fails keeps the last good read, not the list order (#647)', async () => {
    const good = withLines();
    getOrders.mockResolvedValueOnce([good]).mockRejectedValueOnce(new Error('offline'));
    const listed = storeOrder();
    const { result, rerender } = renderHook(({ applied }) => useStoreOrderWithRefundLines(SESSION_6, listed, applied),
      { initialProps: { applied: 0 } });
    await waitFor(() => expect(result.current.order).toBe(good));
    rerender({ applied: 1 });
    expect(result.current.details).toBeUndefined();
    await act(async () => {});
    expect(getOrders).toHaveBeenCalledTimes(2);
    expect(result.current.order).toBe(good);
    expect(result.current.details).toBeUndefined();
  });

  it('L8: switching orders after a failed read shows loading for the new order', async () => {
    getOrders.mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(deferred().promise);
    const { result, rerender } = renderHook(({ listed }) => useStoreOrderWithRefundLines(SESSION_6, listed, 0),
      { initialProps: { listed: storeOrder() } });
    await waitFor(() => expect(result.current.details).toBe('failed'));
    const second = { ...storeOrder(), id: 'order_2' };
    rerender({ listed: second });
    expect(result.current.order).toBe(second);
    expect(result.current.details).toBe('loading');
  });

  it('L9: a list copy whose line has another quantity reads again and uses the answer', async () => {
    const edited = (order: StoreOrder): StoreOrder => ({ ...order, lines: [{ ...line, quantity: 5 }] });
    const second = edited(withLines());
    getOrders.mockResolvedValueOnce([withLines()]).mockResolvedValueOnce([second]);
    const { result, rerender } = renderHook(({ listed }) => useStoreOrderWithRefundLines(SESSION_6, listed, 0),
      { initialProps: { listed: storeOrder() } });
    await act(async () => {});
    rerender({ listed: edited(storeOrder()) });
    expect(getOrders).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(result.current.order).toBe(second));
  });

  it('L10: a new list copy with equal figures starts no read', async () => {
    const read = withLines();
    getOrders.mockResolvedValue([read]);
    const { result, rerender } = renderHook(({ listed }) => useStoreOrderWithRefundLines(SESSION_6, listed, 0),
      { initialProps: { listed: storeOrder() } });
    await waitFor(() => expect(result.current.order).toBe(read));
    rerender({ listed: structuredClone(storeOrder()) });
    await act(async () => {});
    expect(getOrders).toHaveBeenCalledTimes(1);
    expect(result.current.order).toBe(read);
  });

  // The list copy after a return of one, with the live figures Medusa then gives; the refunds are not in it yet.
  const returnedOne = (): StoreOrder => ({ ...storeOrder(), lines: [{ ...line, totalMinor: 600 }] });

  it('L11: an answer to a read of an earlier list copy is dropped, and the last good one counts for that copy only', async () => {
    const [good, late] = [withLines(), withLines(2)];
    const second = deferred();
    getOrders.mockResolvedValueOnce([good]).mockReturnValueOnce(second.promise).mockRejectedValueOnce(new Error('offline'));
    const { result, rerender } = renderHook(({ listed, applied }) => useStoreOrderWithRefundLines(SESSION_6, listed, applied),
      { initialProps: { listed: storeOrder(), applied: 0 } });
    expect(result.current.fromThisCopy).toBe(false);
    await waitFor(() => expect(result.current.order).toBe(good));
    expect(result.current.fromThisCopy).toBe(true);
    rerender({ listed: storeOrder(), applied: 1 });
    rerender({ listed: returnedOne(), applied: 1 });
    await act(async () => { second.resolve([late]); });
    expect(getOrders).toHaveBeenCalledTimes(3);
    expect(result.current).toMatchObject({ fromThisCopy: false });
    expect(result.current.order).toBe(good);
  });

  it('L12: after a changed applied count and a failed read, the last answer still counts for the same list copy', async () => {
    const good = withLines();
    getOrders.mockResolvedValueOnce([good]).mockRejectedValueOnce(new Error('offline'));
    const { result, rerender } = renderHook(({ applied }) => useStoreOrderWithRefundLines(SESSION_6, storeOrder(), applied),
      { initialProps: { applied: 0 } });
    await waitFor(() => expect(result.current.order).toBe(good));
    rerender({ applied: 1 });
    expect(result.current.fromThisCopy).toBe(true);
    await act(async () => {});
    expect(getOrders).toHaveBeenCalledTimes(2);
    expect(result.current.order).toBe(good);
    expect(result.current.fromThisCopy).toBe(true);
  });

  it('L13: a list copy whose price alone changed reads again, and that answer counts for it', async () => {
    const second = withLines();
    getOrders.mockResolvedValueOnce([withLines()]).mockResolvedValueOnce([second]);
    const { result, rerender } = renderHook(({ listed }) => useStoreOrderWithRefundLines(SESSION_6, listed, 0),
      { initialProps: { listed: storeOrder() } });
    await act(async () => {});
    rerender({ listed: returnedOne() });
    expect(getOrders).toHaveBeenCalledTimes(2);
    expect(result.current.fromThisCopy).toBe(false);
    await waitFor(() => expect(result.current.order).toBe(second));
    expect(result.current.fromThisCopy).toBe(true);
  });
});
