import { describe, expect, it, vi } from 'vitest';
import type { SyncContext } from '@tallyui/core';
import { changedOrders } from './changed-orders';

const instant = '2026-11-08T23:00:00.000Z';
const hit = (id: string, more: object = {}) => ({ id, clientOrderId: `sale-${id}`, refunds: [{ id: `r-${id}`, amountMinor: 400 }], ...more });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function read(...answers: Response[]) {
  const fetch = vi.fn<typeof globalThis.fetch>();
  for (const answer of answers) fetch.mockResolvedValueOnce(answer);
  const signal = new AbortController().signal;
  const context: SyncContext = { connectorId: 'medusa', baseUrl: 'https://store.test', headers: { Authorization: 'Bearer token' }, fetch, signal };
  return { fetch, signal, result: changedOrders(context, instant) };
}

describe('changedOrders', () => {
  it('asks for the older orders changed since the instant, in every channel, with the context\'s headers and signal', async () => {
    const { fetch, signal, result } = read(json({ orders: [hit('1', { clientOrderId: undefined, refunds: [] })], hasMore: false, total: 1 }));
    expect(await result).toEqual([{ id: '1', refunds: [] }]);
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0];
    const { origin, pathname, searchParams } = new URL(String(url));
    expect(origin + pathname).toBe('https://store.test/tally/v1/orders');
    expect(Object.fromEntries(searchParams)).toEqual({ page: '1', perPage: '100', modifiedAfter: instant, before: instant, allChannels: 'true' });
    expect(init).toEqual({ headers: { Authorization: 'Bearer token' }, signal });
  });

  it('row 18: walks every page and gives an order that moved between pages once', async () => {
    const { fetch, result } = read(json({ orders: [hit('1'), hit('2')], hasMore: true }), json({ orders: [hit('2'), hit('3')], hasMore: false }));
    expect((await result).map(({ id }) => id)).toEqual(['1', '2', '3']);
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('page'))).toEqual(['1', '2']);
  });

  it.each([['empty', []], ['repeated', [hit('1')]]])('fails when more is promised after an %s page', async (_, orders) => {
    await expect(read(json({ orders: [hit('1')], hasMore: true }), json({ orders, hasMore: true })).result).rejects.toThrow('no new order');
  });

  it('fails when a later page fails', async () => {
    await expect(read(json({ orders: [hit('1')], hasMore: true }), json({}, 500)).result).rejects.toThrow('HTTP 500');
  });

  it.each<[string, Response]>([
    ['HTTP 400', json({ orders: [], hasMore: false }, 400)],
    ['no JSON', new Response('<html>')],
    ['null', json(null)],
    ['no orders', json({ hasMore: false })],
    ['no hasMore', json({ orders: [] })],
    ['an order without an id', json({ orders: [hit('')], hasMore: false })],
    ['a clientOrderId that is no string', json({ orders: [hit('1', { clientOrderId: 7 })], hasMore: false })],
    ['an order without refunds', json({ orders: [hit('1', { refunds: undefined })], hasMore: false })],
    ['a refund without an amount', json({ orders: [hit('1', { refunds: [{ id: 'r' }] })], hasMore: false })],
  ])('fails on an answer with %s', async (_, answer) => {
    await expect(read(answer).result).rejects.toThrow();
  });
});
