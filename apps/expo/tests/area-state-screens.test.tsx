// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PortalHost } from '@tallyui/primitives';
import type { ProductTraits } from '@tallyui/core';
import Orders from '../components/orders-screen';
import Customers from '../components/customers-screen';
import Coupons from '../components/coupons-screen';
import Products from '../components/products-screen';
import { publishCatalogue, withdrawCatalogue } from '../lib/catalogue-snapshot';
import type { Session } from '../lib/session';
import { layOut, scrollDown } from './list-layout';
import { sessionFixture } from './session-fixture';
import { setWindowWidth } from './window-width';

const session = { baseUrl: 'https://store.test', email: 'admin@store.test', token: 't',
  capabilities: { orderCreate: 9, pluginContract: 8 } as Session['capabilities'] };
const context = sessionFixture(session);
const listOrders = vi.fn();
const searchCustomersPage = vi.fn();
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('expo-router', () => ({ Stack: { Screen: () => null }, usePathname: () => '/', router: { setParams: vi.fn() },
  useLocalSearchParams: () => ({}) }));
vi.mock('../lib/session-context', () => ({ useSession: () => context }));
vi.mock('../lib/pos-connector', async original => ({
  ...await original<typeof import('../lib/pos-connector')>(),
  createPosConnector: () => ({ id: 'medusa', listOrders, searchCustomers: vi.fn(), searchCustomersPage }),
  storeOrderFilters: () => ['status', 'customerId'],
}));
vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: () => true }));
vi.mock('../lib/outbox-context', () => ({ useOutboxOrders: () => null, useOutboxContext: () => ({
  orders: null, recent: [], state: { pending: 0, sending: false }, savesInFlight: 0,
}) }));

beforeEach(() => {
  setWindowWidth(1024, 768);
  session.capabilities!.pluginContract = 8;
  vi.useFakeTimers();
  listOrders.mockResolvedValue({ orders: [], hasMore: false });
  searchCustomersPage.mockResolvedValue({ customers: [] });
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value), removeItem: (key: string) => data.delete(key) });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
});
afterEach(() => {
  cleanup();
  withdrawCatalogue('sale');
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const mount = (Area: typeof Orders) => render(<><Area /><PortalHost /></>);
const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const get = (id: string) => screen.getByTestId(id);
const press = (id: string) => fireEvent.click(get(id));
const type = (id: string, value: string) => fireEvent.change(get(id), { target: { value } });
const value = (id: string) => screen.getByTestId<HTMLInputElement>(id).value;

it('reads Orders with the kept search and status from page one, then remembers Clear filters', async () => {
  const first = mount(Orders);
  await settle();
  type('orders-search', 'Smith');
  press('order-filter-status');
  press('order-filter-status-pending');
  await settle(250);
  first.unmount();
  listOrders.mockClear();
  const back = mount(Orders);
  expect(value('orders-search')).toBe('Smith');
  expect(get('order-filter-status').textContent).toContain('Pending');
  expect(listOrders.mock.calls[0][1]).toEqual({ page: 1, perPage: 25, search: 'Smith', status: 'pending' });
  await settle();
  press('orders-clear-filters');
  await settle(250);
  back.unmount();
  listOrders.mockClear();
  mount(Orders);
  expect(value('orders-search')).toBe('');
  expect(get('order-filter-status').textContent).toContain('Status');
  expect(listOrders.mock.calls[0][1]).toEqual({ page: 1, perPage: 25 });
  await settle();
});

it('names the picked customer before and after the empty Orders answer', async () => {
  searchCustomersPage.mockResolvedValue({ customers: [{ id: 'cus_grace', name: 'Grace Hopper' }] });
  const first = mount(Orders);
  await settle();
  press('order-filter-customer');
  type('order-filter-customer-search', 'grace');
  await settle(250);
  press('order-filter-customer-cus_grace');
  await settle();
  first.unmount();
  mount(Orders);
  expect(get('order-filter-customer').textContent).toContain('Grace Hopper');
  await settle();
  expect(get('order-filter-customer').textContent).toContain('Grace Hopper');
  expect(get('order-filter-customer').textContent).not.toContain('cus_grace');
});

it('returns to the Customers query', async () => {
  const first = mount(Customers);
  type('customers-search', 'Smith');
  first.unmount();
  mount(Customers);
  expect(value('customers-search')).toBe('Smith');
  await settle(250);
  expect(searchCustomersPage.mock.calls[0][1]).toBe('Smith');
});

it('returns to the Coupons search and discount type', async () => {
  const flat = { code: 'FLAT5', label: null, type: 'fixed', value: 500, currency: 'eur', endsAt: null };
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ coupons: [flat], limit: 100, truncated: false })));
  const first = mount(Coupons);
  await settle();
  type('coupons-search', 'flat');
  press('coupons-filter-type');
  press('coupons-filter-type-fixed');
  first.unmount();
  mount(Coupons);
  await settle();
  expect(value('coupons-search')).toBe('flat');
  expect(get('coupons-filter-type').textContent).toBe('Fixed amount');
});

it('returns to the Products search, collection, stock status and On sale before titles load', async () => {
  localStorage.setItem(`medusapos.pricing.${session.baseUrl}`, JSON.stringify({ currency: 'EUR', pricesIncludeTax: false,
    taxRatesPpm: { default: 0 }, pricingContext: { publishable_key: 'pk_1' } }));
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ collections: [{ id: 'featured', title: 'Featured' }] })));
  const products = ['featured', 'other'].map(id => ({ id, collection_id: id, title: 'Tea ' + id, variants: [
    { id, title: 'Default', prices: [{ amount: 500, currency: 'EUR', kind: 'base' }, { amount: 400, currency: 'EUR', kind: 'sale' }],
      stock: { status: 'backorder' } }] }));
  type Doc = typeof products[number];
  const traits = { getName: (doc: Doc) => doc.title, getVariantCount: () => 1, getVariants: (doc: Doc) => doc.variants,
    getCategories: () => [], getCategoryNames: () => [], getImageUrl: () => undefined } as unknown as ProductTraits;
  publishCatalogue({ owner: 'sale', baseUrl: session.baseUrl, products, traits, currency: 'EUR', status: 'ready' });
  const first = mount(Products);
  await settle();
  type('products-search', 'Tea');
  press('products-collections');
  press('products-collection-featured');
  press('filter-chip-group-stock');
  press('filter-chip-group-stock-backorder');
  press('filter-chip-onSale');
  first.unmount();
  mount(Products);
  expect(value('products-search')).toBe('Tea');
  expect(get('products-collections').textContent).toBe('Featured');
  expect(get('filter-chip-group-stock').textContent).toBe('On Backorder');
  expect(get('filter-chip-onSale').getAttribute('aria-pressed')).toBe('true');
  expect(get('products-footer').textContent).toBe('Showing 1 of 2');
  await settle();
});

const order = { status: 'completed', placedAt: '2026-11-20T09:00:00.000Z', currency: 'EUR', pricesIncludeTax: false, customer: null, lines: [],
  fees: [], shipping: [], coupons: [], taxLines: [], discountMinor: 0, discountTaxMinor: 0, taxMinor: 0, totalMinor: 1500, payments: [], refunds: [] };
it.each([['Orders', Orders, 'orders-scroll'], ['Customers', Customers, 'customers-list'], ['Coupons', Coupons, 'coupons-list'],
] as const)('brings %s back to its place, but not for another search', async (name, Area, list) => {
  session.capabilities!.pluginContract = 33; // Coupons come in pages.
  // Three pages of one row; `pages` is what the area's own list asked for. Orders reads customers and codes too.
  const pages: number[] = [];
  const asked = (area: string, page: number) => { if (area === name) pages.push(page); };
  listOrders.mockImplementation(async (_context, { page }) => { asked('Orders', page);
    return { orders: [{ ...order, id: `order_${page}`, reference: String(page) }], hasMore: page < 3, total: 3 }; });
  searchCustomersPage.mockImplementation(async (_context, _query, { page }) => { asked('Customers', page);
    return { customers: [{ id: `cus_${page}`, name: `Ada ${page}` }], total: 3 }; });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (!url.includes('/promotions?all=true')) return new Response('{}', { status: 404 });
    const offset = Number(new URL(url).searchParams.get('offset'));
    asked('Coupons', offset + 1);
    return Response.json({ coupons: [{ id: `promo_${offset}`, code: `CODE${offset}`, label: null, type: 'fixed', value: 500, currency: 'eur', endsAt: null }],
      limit: 100, truncated: offset < 2, count: 3, offset });
  }));
  const first = mount(Area);
  await settle(250);
  layOut(list, 400, 5000);
  scrollDown(list, 1500);
  first.unmount();
  pages.length = 0;
  const back = mount(Area);
  await settle(250);
  const scrollTo = layOut(list, 400, 900);
  await settle(100);
  expect(pages).toEqual([1, 2]);
  expect(scrollTo).not.toHaveBeenCalled();
  layOut(list, 400, 5000);
  await settle(100);
  expect(scrollTo.mock.calls).toEqual([[{ y: 1500, animated: false }]]);
  expect(pages).toEqual([1, 2]);
  type(`${name.toLowerCase()}-search`, 'a');
  await settle(250);
  back.unmount();
  mount(Area);
  await settle(250);
  expect(layOut(list, 400, 5000)).not.toHaveBeenCalled();
});
