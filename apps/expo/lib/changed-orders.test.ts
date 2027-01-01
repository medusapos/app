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
    expect(await result).toEqual({ orders: [{ id: '1', refunds: [] }], complete: true });
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0];
    const { origin, pathname, searchParams } = new URL(String(url));
    expect(origin + pathname).toBe('https://store.test/tally/v1/orders');
    expect(Object.fromEntries(searchParams)).toEqual({ page: '1', perPage: '100', modifiedAfter: instant, before: instant, allChannels: 'true' });
    expect(init).toEqual({ headers: { Authorization: 'Bearer token' }, signal });
  });

  it('row 18: walks every page and gives an order that moved between pages once', async () => {
    const { fetch, result } = read(json({ orders: [hit('1'), hit('2')], hasMore: true }), json({ orders: [hit('2'), hit('3')], hasMore: false }));
    const { orders, complete } = await result;
    expect(orders.map(({ id }) => id)).toEqual(['1', '2', '3']);
    expect(complete).toBe(true);
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('page'))).toEqual(['1', '2']);
  });

  const hundred = Array.from({ length: 100 }, (_, i) => hit(String(i + 1)));
  const page = (orders: ReturnType<typeof hit>[], total: number | undefined, hasMore = false) => json({ orders, total, hasMore });

  it('a: reads two pages once when both totals fit', async () => {
    const { fetch, result } = read(page(hundred, 101, true), page([hit('101')], 101));
    expect(await result).toEqual({ orders: [...hundred, hit('101')], complete: true });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('b: reads again when an order joins and pushes the hundredth onto page two', async () => {
    const next = [hit('new'), ...hundred, hit('101')];
    const { fetch, result } = read(page(hundred, 101, true), page([hit('100'), hit('101')], 102),
      page(next.slice(0, 100), 102, true), page(next.slice(100), 102));
    const answer = await result;
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('page'))).toEqual(['1', '2', '1', '2']);
    expect(answer).toEqual({ orders: next, complete: true });
  });

  it('c: reads again when one leaves even though the last total fits, and drops the departed order', async () => {
    const next = [...hundred.slice(1), hit('101'), hit('102')];
    const { fetch, result } = read(page(hundred, 102, true), page([hit('102')], 101),
      page(next.slice(0, 100), 101, true), page(next.slice(100), 101));
    const answer = await result;
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(answer).toEqual({ orders: next, complete: true });
  });

  it('d: combines two short rounds once, keeping the later row', async () => {
    const newer = hit('2', { refunds: [] });
    const { fetch, result } = read(page([hit('1')], 3, true), page([hit('2')], 3),
      page([newer], 3, true), page([hit('3')], 3));
    const answer = await result;
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(answer).toEqual({ orders: [hit('1'), newer, hit('3')], complete: false });
  });

  it('e: stops at 20 pages even when more are promised', async () => {
    const rows = hundred.slice(0, 21);
    const { fetch, result } = read(...rows.map((row, i) => page([row], 21, i < 20)));
    const answer = await result;
    expect(fetch).toHaveBeenCalledTimes(20);
    expect(answer).toEqual({ orders: rows.slice(0, 20), complete: false });
  });

  it.each([['no total', undefined], ['a total that fits what was read', 20]])('e: a list that stops at 20 pages with %s is not whole', async (_, total) => {
    const rows = Array.from({ length: 20 }, (_, i) => hit(String(i + 1)));
    const { fetch, result } = read(...rows.map((row) => page([row], total, true)));
    expect(await result).toEqual({ orders: rows, complete: false });
    expect(fetch).toHaveBeenCalledTimes(20);
  });

  it('f: takes one page with an odd total or a round missing any total as whole', async () => {
    expect(await read(page([hit('1')], 99)).result).toEqual({ orders: [hit('1')], complete: true });
    expect(await read(page([hit('1')], undefined, true), page([hit('2')], 3)).result)
      .toEqual({ orders: [hit('1'), hit('2')], complete: true });
  });

  it('g: throws an error in the second round', async () => {
    await expect(read(page([hit('1')], 3, true), page([hit('2')], 3), json({}, 500)).result).rejects.toThrow('HTTP 500');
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
