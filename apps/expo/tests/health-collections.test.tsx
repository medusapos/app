// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { BehaviorSubject } from 'rxjs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HealthCollections } from '../components/health-collections';
import { coverage, fetchServerCount } from '../lib/health-collections';
import { authHeaders } from '../lib/pos-connector';

const orders = new BehaviorSubject(7);
const refunds = new BehaviorSubject(2);
const products = new BehaviorSubject<{ variants?: number[] }[]>([]);
const salesCollection = { count: () => ({ $: orders }) };
const refundCollection = { count: () => ({ $: refunds }) };
const cache = { products: { find: () => ({ $: products }) } };
const { openProductCacheFor } = vi.hoisted(() => ({ openProductCacheFor: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxOrders: () => salesCollection }));
vi.mock('../lib/order-store', () => ({ refundsCollection: () => refundCollection }));
let cacheListener: (() => void) | undefined;
vi.mock('../lib/product-cache', () => ({ openProductCacheFor, onOpenCachesChange(listener: () => void) {
  cacheListener = listener;
  return () => { cacheListener = undefined; };
} }));

const session = { baseUrl: 'https://store.test', token: 'token', email: 'admin@store.test' };
const serverCounts: Record<string, number> = { '/admin/products': 4, '/admin/product-variants': 4, '/admin/customers': 5146 };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let productsStatus: number;

beforeEach(() => {
  orders.next(7);
  products.next([{ variants: [1, 2, 3] }, { variants: [4] }]);
  productsStatus = 200;
  openProductCacheFor.mockReturnValue(cache);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const { pathname } = new URL(url);
    return response({ count: serverCounts[pathname] }, pathname === '/admin/products' ? productsStatus : 200);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function mount(salesStuck = 0) {
  const view = render(<HealthCollections session={session} salesStuck={salesStuck} />);
  await act(async () => {});
  return view;
}
const cell = (suffix: string) => screen.getByTestId(`health-collection-${suffix}`);

it('fetchServerCount reads count and gives null on failure', async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(response({ count: 209 }))
    .mockResolvedValueOnce(response({ count: 209 }, 403)).mockResolvedValueOnce(response({}))
    .mockRejectedValueOnce(new Error('offline'));
  const read = () => fetchServerCount(session.baseUrl, session.token, '/admin/products', request);
  expect(await read()).toBe(209);
  expect(request).toHaveBeenCalledExactlyOnceWith('https://store.test/admin/products?limit=1&fields=id', {
    method: 'GET', headers: authHeaders(session.token),
  });
  expect(await read()).toBeNull();
  expect(await read()).toBeNull();
  expect(await read()).toBeNull();
});

it('coverage', () => {
  expect(coverage(119, 209)).toBeCloseTo(0.569, 3);
  expect(coverage(0, 0)).toBe(1);
  expect(coverage(5, 0)).toBe(0);
  expect(coverage(300, 209)).toBe(1);
  expect(coverage(null, 3)).toBeNull();
});

it('shows device, server and coverage per row', async () => {
  await mount();
  expect(cell('products-device').textContent).toBe('2');
  expect(cell('products-server').textContent).toBe('4');
  expect(cell('products-coverage').getAttribute('role')).toBe('progressbar');
  expect(cell('products-coverage').getAttribute('aria-valuenow')).toBe('50');
  expect(cell('products-coverage').getAttribute('aria-label')).toBe('50% on this device');
  expect(cell('variants-device').textContent).toBe('4');
  expect(cell('variants-server').textContent).toBe('4');
  expect(cell('variants-coverage').getAttribute('aria-label')).toBe('100% on this device');
  expect(cell('orders-device').textContent).toBe('7');
  expect(cell('orders-server').textContent).toBe('—');
  expect(cell('orders-coverage').textContent).toBe("This till's");
  expect(cell('refunds-device').textContent).toBe('2');
  expect(cell('refunds-server').textContent).toBe('—');
  expect(cell('refunds-coverage').textContent).toBe("This till's");
  expect(cell('customers-device').textContent).toBe('—');
  expect(cell('customers-server').textContent).toBe('5,146');
  expect(cell('customers-coverage').textContent).toBe('Searched live');
});

it('a product without variants counts none', async () => {
  products.next([{ variants: [1, 2] }, {}]);
  await mount();
  expect(cell('products-device').textContent).toBe('2');
  expect(cell('variants-device').textContent).toBe('2');
});

it('device counts follow the collections live', async () => {
  await mount();
  act(() => orders.next(8));
  expect(cell('orders-device').textContent).toBe('8');
});

it('a failed server read shows a dash', async () => {
  productsStatus = 500;
  await mount();
  expect(cell('products-server').textContent).toBe('—');
  expect(cell('products-coverage').getAttribute('aria-label')).toBe('Unknown');
  expect(cell('products-coverage').getAttribute('aria-valuenow')).toBeNull();
});

it('no open product cache: dashes and the Sale note', async () => {
  openProductCacheFor.mockReturnValue(undefined);
  await mount();
  expect(cell('products-device').textContent).toBe('—');
  expect(cell('variants-device').textContent).toBe('—');
  expect(screen.getByTestId('health-collections-products-closed').textContent).toBe('Product counts show while the Sale is open.');
});

it("the product rows fill when the Sale's cache opens after Health", async () => {
  openProductCacheFor.mockReturnValue(undefined);
  await mount();
  expect(cell('products-device').textContent).toBe('—');
  expect(cell('variants-device').textContent).toBe('—');
  expect(screen.getByTestId('health-collections-products-closed')).toBeTruthy();
  openProductCacheFor.mockReturnValue(cache);
  act(() => cacheListener!());
  expect(cell('products-device').textContent).toBe('2');
  expect(cell('variants-device').textContent).toBe('4');
  expect(screen.queryByTestId('health-collections-products-closed')).toBeNull();
});

it('the product rows drop to a dash when the cache closes', async () => {
  await mount();
  expect(cell('products-device').textContent).toBe('2');
  openProductCacheFor.mockReturnValue(undefined);
  act(() => cacheListener!());
  expect(cell('products-device').textContent).toBe('—');
  expect(products.observers).toHaveLength(0);
});

it('stuck sales show a badge on Orders', async () => {
  const view = await mount(3);
  expect(cell('orders-stuck').textContent).toBe('3 stuck');
  view.rerender(<HealthCollections session={session} salesStuck={0} />);
  expect(screen.queryByTestId('health-collection-orders-stuck')).toBeNull();
});

it('unmount unsubscribes', async () => {
  const view = await mount();
  for (const subject of [orders, refunds, products]) expect(subject.observers).toHaveLength(1);
  view.unmount();
  expect(cacheListener).toBeUndefined();
  for (const subject of [orders, refunds, products]) expect(subject.observers).toHaveLength(0);
});
