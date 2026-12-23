import type { ProductEdit } from '@tallyui/core';
import { describe, expect, it, vi } from 'vitest';
import { STOCK_READ_TIMEOUT_MS, withStockEdit } from '../lib/stock-levels';

const session = { baseUrl: 'https://store.test', token: 't' };
const context = { connectorId: 'medusa', baseUrl: session.baseUrl, headers: { Authorization: 'Bearer t' } };
const target = { productId: 'p1', variantId: 'v1' };
const location = { id: 'sloc_1', name: 'Main' };
const level = (stockedQuantity: number) => ({ variantId: 'v1', inventoryItemId: 'i1', location, stockedQuantity });
const price = { basePrice: { amount: 1000, currency: 'EUR', taxInclusive: false } };
const change = { field: 'stockOnHand' as const, from: 6, to: 9, locationId: location.id };
const setUp = () => {
  const base = { read: vi.fn<ProductEdit['read']>().mockResolvedValue(price), update: vi.fn<ProductEdit['update']>() };
  const fetchMock = vi.fn<typeof fetch>();
  return { base, fetchMock, edit: withStockEdit(base, session, fetchMock) };
};

describe('withStockEdit', () => {
  it('K1: base price reads and writes go to the connector unchanged', async () => {
    const { base, fetchMock, edit } = setUp();
    fetchMock.mockResolvedValueOnce(Response.json(level(6))).mockResolvedValueOnce(Response.json(level(4)));
    expect(await edit.read(context, target)).toEqual({ ...price, stockOnHand: { quantity: 6, location } });
    expect(base.read).toHaveBeenCalledWith(context, target);
    expect(fetchMock).toHaveBeenCalledWith(`${session.baseUrl}/tally/v1/stock-levels?variantId=v1`, expect.objectContaining({ method: 'GET' }));
    const priceChange = { field: 'basePrice' as const, from: 1000, to: 1250, basis: { currency: 'EUR', taxInclusive: false } };
    const snapshot = { basePrice: { ...price.basePrice, amount: 1250 } };
    base.update.mockResolvedValueOnce({ status: 'saved', snapshot }).mockResolvedValueOnce({ status: 'refused', code: 'forbidden' });
    expect(await edit.update(context, target, priceChange)).toEqual({ status: 'saved', snapshot: { ...snapshot, stockOnHand: { quantity: 4, location } } });
    expect(base.update).toHaveBeenCalledWith(context, target, priceChange);
    expect(await edit.update(context, target, priceChange)).toEqual({ status: 'refused', code: 'forbidden' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('K2: a read whose stock GET is not ok has no stockOnHand', async () => {
    const { fetchMock, edit } = setUp();
    for (const status of [422, 404, 403, 500]) {
      fetchMock.mockResolvedValueOnce(Response.json({}, { status }));
      expect(await edit.read(context, target)).toEqual(price);
    }
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    expect(await edit.read(context, target)).toEqual(price);
  });

  it('a count below zero is refused in words and never sent', async () => {
    const { fetchMock, edit } = setUp();
    expect(await edit.update(context, target, { ...change, to: -1 }))
      .toEqual({ status: 'refused', code: 'invalid', message: 'Enter a whole number of 0 or more.' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('K3: a stock change posts the count the cashier saw and the new count', async () => {
    const { base, fetchMock, edit } = setUp();
    fetchMock.mockResolvedValueOnce(Response.json(level(9)));
    expect(await edit.update(context, target, change)).toEqual({ status: 'saved', snapshot: { ...price, stockOnHand: { quantity: 9, location } } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe(`${session.baseUrl}/tally/v1/stock-levels`);
    expect(options?.method).toBe('POST');
    expect(JSON.parse(String(options?.body))).toEqual({ variantId: 'v1', locationId: 'sloc_1', expectedStockedQuantity: 6, stockedQuantity: 9 });
    expect(base.read).toHaveBeenCalledWith(context, target);
    expect(base.update).not.toHaveBeenCalled();
  });

  it("K4: a 409 is a conflict carrying the store's count", async () => {
    const { fetchMock, edit } = setUp();
    for (const [quantity, status] of [[7, 'conflict'], [9, 'already']] as const) {
      fetchMock.mockResolvedValueOnce(Response.json({ code: 'stock_changed', message: 'Stock changed', level: level(quantity) }, { status: 409 }));
      expect(await edit.update(context, target, change)).toEqual({ status, snapshot: { ...price, stockOnHand: { quantity, location } } });
    }
  });

  it('K5: refusals map to TallyUI codes', async () => {
    const { fetchMock, edit } = setUp();
    expect(await edit.update(context, target, { ...change, locationId: null })).toEqual({ status: 'refused', code: 'invalid' });
    expect(fetchMock).not.toHaveBeenCalled();
    for (const [status, code] of [[400, 'invalid'], [422, 'invalid'], [403, 'forbidden'], [404, 'not_found']] as const) {
      fetchMock.mockResolvedValueOnce(Response.json({}, { status }));
      expect(await edit.update(context, target, change)).toEqual({ status: 'refused', code });
    }
    fetchMock.mockResolvedValueOnce(Response.json({}, { status: 500 }));
    await expect(edit.update(context, target, change)).rejects.toThrow();
  });

  it('K6: a hung stock GET is aborted without losing the price snapshot', async () => {
    vi.useFakeTimers();
    try {
      const { fetchMock, edit } = setUp();
      fetchMock.mockReturnValue(new Promise<Response>(() => {}));
      const pending = edit.read(context, target);
      const signal = fetchMock.mock.calls[0][1]?.signal;
      await vi.advanceTimersByTimeAsync(STOCK_READ_TIMEOUT_MS - 1);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual(price);
      expect(signal?.aborted).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('K7: a matching count at a different location is a conflict', async () => {
    const { fetchMock, edit } = setUp();
    const other = { id: 'sloc_2', name: 'Other' };
    fetchMock.mockResolvedValueOnce(Response.json({ code: 'stock_changed', message: 'Stock changed', level: { ...level(change.to), location: other } }, { status: 409 }));
    expect(await edit.update(context, target, change)).toEqual({ status: 'conflict', snapshot: { ...price, stockOnHand: { quantity: change.to, location: other } } });
  });

  it('K9: a login without the right reports why on read', async () => {
    const { base, fetchMock } = setUp();
    const report = vi.fn();
    fetchMock.mockResolvedValueOnce(Response.json({ code: 'forbidden', message: 'M' }, { status: 403 }));
    expect(await withStockEdit(base, session, fetchMock, report).read(context, target)).toEqual(price);
    expect(report.mock.calls).toEqual([["You don't have permission to edit products. An administrator can grant it in Medusa Admin."]]);
  });

  it('K8: only a store configuration refusal reports its message on read', async () => {
    const { base, fetchMock } = setUp();
    const report = vi.fn();
    const edit = withStockEdit(base, session, fetchMock, report);
    fetchMock.mockResolvedValueOnce(Response.json({ code: 'store_configuration', message: 'M' }, { status: 422 }))
      .mockResolvedValueOnce(Response.json({ code: 'untracked', message: 'U' }, { status: 422 }));
    expect(await edit.read(context, target)).toEqual(price);
    expect(report.mock.calls).toEqual([['M']]);
    expect(await edit.read(context, target)).toEqual(price);
    expect(report).toHaveBeenCalledTimes(1);
  });
});
