import { afterEach, expect, it, vi } from 'vitest';
import { authHeaders, createPosConnector } from '../lib/pos-connector';

afterEach(() => { vi.unstubAllGlobals(); });

it('plugin contract 29: an 8-digit search merges receipt reference and admin matches', async () => {
  const order = {
    display_id: 1001, status: 'completed', created_at: '2026-11-27T09:00:00.000Z', currency_code: 'eur',
    total: 12, subtotal: 12, tax_total: 0, discount_total: 0, discount_tax_total: 0,
    items: [], shipping_methods: [], payment_collections: [],
  };
  const fetch = vi.fn(async (url: string) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/tally/v1/orders') return Response.json({ orders: [{ id: 'order_route' }], hasMore: false });
    if (pathname === '/admin/orders') {
      // The connector reads the plugin hit by id before running the separate admin search.
      const id = searchParams.get('id[]') === 'order_route' ? 'order_route' : 'order_admin';
      return Response.json({ orders: [{ ...order, id }], count: 1 });
    }
    throw new Error(`unexpected request ${url}`);
  });
  vi.stubGlobal('fetch', fetch);
  const connector = createPosConnector();
  const context = { connectorId: connector.id, baseUrl: 'https://store.test', headers: authHeaders('t') };
  const result = await connector.listOrders!({ ...context, capabilities: { orderCreate: 1, pluginContract: 29 } },
    { page: 1, perPage: 25, search: '12345678' });

  const urls = fetch.mock.calls.map(([url]) => new URL(url));
  expect(urls.find(url => url.pathname === '/tally/v1/orders' && url.searchParams.has('search'))?.searchParams.get('search')).toBe('12345678');
  expect(result.orders.map(order => order.id).sort()).toEqual(['order_admin', 'order_route']);
});
