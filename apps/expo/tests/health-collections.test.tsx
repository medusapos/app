// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { BehaviorSubject } from 'rxjs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HealthCollections } from '../components/health-collections';
import { coverage, deviceRecordCount, fetchServerCount, lastCheckText, syncDotTone, useHealthCollections } from '../lib/health-collections';
import { authHeaders } from '../lib/pos-connector';
import { setWindowWidth } from './window-width';

const orders = new BehaviorSubject(7);
const refunds = new BehaviorSubject(2);
const products = new BehaviorSubject<{ variants?: number[] }[]>([]);
const salesCollection = { count: () => ({ $: orders }) };
const refundCollection = { count: () => ({ $: refunds }) };
const cache = { products: { find: () => ({ $: products }) } };
const { openProductCacheFor } = vi.hoisted(() => ({ openProductCacheFor: vi.fn() }));
const push = vi.hoisted(() => vi.fn());
vi.mock('expo-router', () => ({ router: { push } }));
const { measureCollectionBytes, useCatalogueSnapshot } = vi.hoisted(() => ({ measureCollectionBytes: vi.fn(), useCatalogueSnapshot: vi.fn() }));
vi.mock('@tallyui/database', () => ({ measureCollectionBytes }));
vi.mock('../lib/catalogue-snapshot', () => ({ useCatalogueSnapshot }));
vi.mock('../lib/outbox-context', () => ({ useOutboxOrders: () => salesCollection }));
vi.mock('../lib/order-store', () => ({ refundsCollection: () => refundCollection }));
let cacheListener: (() => void) | undefined;
vi.mock('../lib/product-cache', () => ({ openProductCacheFor, onOpenCachesChange(listener: () => void) {
  cacheListener = listener;
  return () => { cacheListener = undefined; };
} }));

const session = { baseUrl: 'https://store.test', token: 'token', email: 'admin@store.test' };
const snapshot = { baseUrl: session.baseUrl, sync: vi.fn(), clearAndRefresh: vi.fn() };
const sizes = new Map<object, number>([[cache.products, 2048], [salesCollection, 300], [refundCollection, 50]]);
let serverCounts: Record<string, number>;
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let productsStatus: number;

beforeEach(() => {
  vi.stubGlobal('innerHeight', window.innerHeight);
  setWindowWidth(1024);
  vi.clearAllMocks();
  useCatalogueSnapshot.mockReturnValue(snapshot);
  measureCollectionBytes.mockImplementation(async (collection) => ({ bytes: sizes.get(collection) }));
  orders.next(7);
  products.next([{ variants: [1, 2, 3] }, { variants: [4] }]);
  serverCounts = { '/admin/products': 4, '/admin/product-variants': 4, '/admin/customers': 5146 };
  productsStatus = 200;
  openProductCacheFor.mockReturnValue(cache);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const { pathname } = new URL(url);
    return response({ count: serverCounts[pathname] }, pathname === '/admin/products' ? productsStatus : 200);
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (document.documentElement as { clientWidth?: number }).clientWidth;
  delete (document.documentElement as { clientHeight?: number }).clientHeight;
  window.dispatchEvent(new Event('resize'));
});

function CollectionsHarness(props: { salesStuck: number; storageBytes?: number | null }) {
  const counts = useHealthCollections(session);
  return <HealthCollections session={session} counts={counts} {...props} />;
}

async function mount(salesStuck = 0, storageBytes?: number | null) {
  const view = render(<CollectionsHarness salesStuck={salesStuck} storageBytes={storageBytes} />, { wrapper: ({ children }) => <>{children}<PortalHost /></> });
  await act(async () => {});
  return view;
}
const cell = (suffix: string) => screen.getByTestId(`health-collection-${suffix}`);

it('deviceRecordCount sums known product, order and refund counts only', () => {
  const unknown = { device: null };
  const counts = { products: { device: 3 }, orders: { device: 2 }, refunds: unknown, variants: { device: 9 }, customers: { device: 4 } };
  expect(deviceRecordCount(counts)).toBe(5);
  expect(deviceRecordCount({ ...counts, refunds: { device: 1 } })).toBe(6);
  expect(deviceRecordCount({ ...counts, products: unknown, orders: unknown })).toBeNull();
});

it('lastCheckText describes the pull state and time since the last check', () => {
  const now = 1_000_000_000_000;
  expect(lastCheckText(null, undefined, now)).toBe('Watching your store for changes · first check pending…');
  for (const [seconds, ago] of [
    [0, '0 seconds ago'], [1, '1 second ago'], [59, '59 seconds ago'], [60, '1 min ago'],
    [3599, '59 min ago'], [3600, '1 h ago'], [-1, '0 seconds ago'],
  ] as const) {
    expect(lastCheckText(new Date(now - seconds * 1000), 'synced', now)).toBe(`Watching your store for changes · last check: ${ago}`);
  }
  expect(lastCheckText(new Date(now - 5000), 'offline', now)).toBe('Offline · last check: 5 seconds ago');
  expect(lastCheckText(null, 'error', now)).toBe("Your store isn't answering · first check pending…");
});

it('syncDotTone is down only for offline and error states', () => {
  for (const state of ['synced', 'syncing', 'connecting', undefined] as const) expect(syncDotTone(state)).toBe('live');
  for (const state of ['offline', 'error'] as const) expect(syncDotTone(state)).toBe('down');
});

it('the live footer shows the last check and runs the catalogue sync', async () => {
  useCatalogueSnapshot.mockReturnValue({ ...snapshot, lastSyncedAt: new Date(Date.now() - 5000), pullState: 'synced', syncing: false });
  await mount();
  expect(screen.getByTestId('health-collections-last-check').textContent).toMatch(/^Watching your store for changes · last check: [5-9] seconds ago$/);
  expect(screen.getByTestId('health-collections-sync-dot').getAttribute('aria-label')).toBe('Live');
  expect(screen.getByTestId('health-collections-sync-dot').getAttribute('data-tone')).toBe('live');
  fireEvent.click(screen.getByTestId('health-collections-check-now'));
  expect(snapshot.sync).toHaveBeenCalledTimes(1);
});

it('the footer shows the offline tone and disables the check while syncing', async () => {
  useCatalogueSnapshot.mockReturnValue({ ...snapshot, pullState: 'offline', syncing: true });
  await mount();
  expect(screen.getByTestId('health-collections-last-check').textContent).toMatch(/^Offline · /);
  expect(screen.getByTestId('health-collections-sync-dot').getAttribute('aria-label')).toBe('Not reaching the store');
  expect(screen.getByTestId('health-collections-sync-dot').getAttribute('data-tone')).toBe('down');
  const check = screen.getByTestId('health-collections-check-now');
  expect(check.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(check);
  expect(snapshot.sync).not.toHaveBeenCalled();
});

it('the last-check time advances without a new snapshot', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  try {
    const checked = new Date(1_000_000_000_000);
    vi.setSystemTime(checked);
    useCatalogueSnapshot.mockReturnValue({ ...snapshot, lastSyncedAt: checked });
    await mount();
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByTestId('health-collections-last-check').textContent).toMatch(/last check: 1 min ago$/);
  } finally {
    cleanup();
    vi.useRealTimers();
  }
});

it('unmounting the footer clears its timer', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  try {
    const before = vi.getTimerCount();
    const view = await mount();
    expect(vi.getTimerCount()).toBeGreaterThan(before);
    view.unmount();
    expect(vi.getTimerCount()).toBe(before);
  } finally {
    cleanup();
    vi.useRealTimers();
  }
});

it('the last-check time is current when the footer appears after Health opened', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  try {
    const start = 1_000_000_000_000;
    vi.setSystemTime(start);
    useCatalogueSnapshot.mockReturnValue(null);
    openProductCacheFor.mockReturnValue(undefined);
    await mount();
    vi.setSystemTime(start + 60_000);
    useCatalogueSnapshot.mockReturnValue({ ...snapshot, lastSyncedAt: new Date(start + 55_000) });
    openProductCacheFor.mockReturnValue(cache);
    await act(async () => cacheListener!());
    expect(screen.getByTestId('health-collections-last-check').textContent).toMatch(/last check: 5 seconds ago$/);
  } finally {
    cleanup();
    vi.useRealTimers();
  }
});

it('hides the sync footer when no catalogue is open', async () => {
  useCatalogueSnapshot.mockReturnValue(null);
  await mount();
  expect(screen.queryByTestId('health-collections-footer')).toBeNull();
});

it('explains the browser storage estimate when available', async () => {
  await mount(0, 86_000_000);
  expect(screen.getByTestId('health-collections-storage-note').textContent).toBe('Your browser reserves 82 MB for this app. That figure includes privacy padding and internal bookkeeping — the sizes above are what is actually stored.');
});

it.each([null, undefined])('omits the storage note when the estimate is %s', async (estimate) => {
  await mount(0, estimate);
  expect(screen.queryByTestId('health-collections-storage-note')).toBeNull();
});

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

it('shows measured sizes only for stored collections', async () => {
  await mount();
  for (const [key, expected] of Object.entries({ products: '≈ 2.0 KB', orders: '≈ 300 B', refunds: '≈ 50 B', variants: '—', customers: '—' })) {
    expect(cell(`${key}-size`).textContent).toBe(expected);
  }
});

it('shows a dash for zero bytes and omits the size from the confirmation', async () => {
  orders.next(0);
  products.next([]);
  measureCollectionBytes.mockResolvedValue({ bytes: 0 });
  await mount();
  expect(cell('orders-size').textContent).toBe('—');
  fireEvent.click(cell('products-menu'));
  fireEvent.click(cell('products-clear'));
  expect(screen.getByText(/^0 products will be removed/)).toBeTruthy();
});

it('shows a dash on a failed measurement and omits the size from the confirmation', async () => {
  measureCollectionBytes.mockImplementation(async (collection) => {
    if (collection === cache.products) throw new Error('closed');
    return { bytes: sizes.get(collection) };
  });
  await mount();
  expect(cell('products-size').textContent).toBe('—');
  expect(cell('orders-size').textContent).toBe('≈ 300 B');
  fireEvent.click(cell('products-menu'));
  fireEvent.click(cell('products-clear'));
  expect(screen.getByText(/^2 products will be removed/)).toBeTruthy();
});

it('debounces count changes and aborts measurement on cache close and unmount', async () => {
  vi.useFakeTimers();
  try {
    const view = await mount();
    const signalFor = (collection: object) => measureCollectionBytes.mock.calls.find(([target]) => target === collection)![1].signal;
    const productSignal = signalFor(cache.products);
    const refundSignal = signalFor(refundCollection);
    act(() => orders.next(8));
    act(() => vi.advanceTimersByTime(1500));
    act(() => orders.next(9));
    await act(async () => vi.advanceTimersByTime(1999));
    expect(measureCollectionBytes).toHaveBeenCalledTimes(3);
    await act(async () => vi.advanceTimersByTime(1));
    expect(measureCollectionBytes).toHaveBeenCalledTimes(4);
    expect(measureCollectionBytes.mock.lastCall![0]).toBe(salesCollection);
    openProductCacheFor.mockReturnValue(undefined);
    act(() => cacheListener!());
    expect(productSignal.aborted).toBe(true);
    expect(cell('products-size').textContent).toBe('—');
    view.unmount();
    expect(refundSignal.aborted).toBe(true);
  } finally { vi.useRealTimers(); }
});

it.each([null, { ...snapshot, baseUrl: 'https://other.test' }, { ...snapshot, sync: undefined }, { ...snapshot, clearAndRefresh: undefined }])(
  'hides the Products menu without matching catalogue actions (%#)', async (unavailable) => {
    useCatalogueSnapshot.mockReturnValue(unavailable);
    await mount();
    expect(screen.queryAllByTestId(/^health-collection-.*-menu$/)).toHaveLength(0);
  });

it('only Products has a menu, and checking for changes syncs once', async () => {
  await mount();
  expect(screen.getAllByTestId(/^health-collection-.*-menu$/)).toEqual([cell('products-menu')]);
  expect(cell('products-menu').getAttribute('aria-label')).toBe('More actions');
  fireEvent.click(cell('products-menu'));
  expect(cell('products-sync-now').textContent).toBe('Check for changes now');
  fireEvent.click(cell('products-sync-now'));
  expect(snapshot.sync).toHaveBeenCalledTimes(1);
});

it.each([390, 1024])('clears only after confirming, never on cancel at %i px', async (width) => {
  setWindowWidth(width);
  await mount();
  const title = 'Clear Products from this device?';
  for (const action of ['cancel', 'confirm']) {
    fireEvent.click(cell('products-menu'));
    expect(cell('products-clear').textContent).toBe('Clear & re-download…');
    fireEvent.click(cell('products-clear'));
    expect(screen.getByText(title)).toBeTruthy();
    expect(screen.getByText('2 products (2.0 KB) will be removed from this device. Nothing on the server changes. Products re-download from your store right away.')).toBeTruthy();
    expect(snapshot.clearAndRefresh).not.toHaveBeenCalled();
    fireEvent.click(cell(`products-clear-${action}`));
    expect(screen.queryByText(title)).toBeNull();
  }
  expect(snapshot.clearAndRefresh).toHaveBeenCalledTimes(1);
  expect(snapshot.sync).not.toHaveBeenCalled();
});

it('disables the Products menu during sync', async () => {
  useCatalogueSnapshot.mockReturnValue({ ...snapshot, syncing: true });
  await mount();
  expect(cell('products-menu').getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(cell('products-menu'));
  expect(screen.queryByTestId('health-collection-products-clear')).toBeNull();
});

it('shows compact figures, captions and controls on a phone', async () => {
  setWindowWidth(390);
  await mount();
  expect(screen.queryByText('Coverage')).toBeNull();
  const productsRow = within(cell('products'));
  const device = productsRow.getByTestId('health-collection-products-device');
  expect(device.textContent).toBe('2');
  expect(productsRow.getByTestId('health-collection-products-server').textContent).toBe('4');
  expect(device.parentElement!.textContent).toBe('2 of 4');
  expect(productsRow.getByTestId('health-collection-products-size').textContent).toBe('≈ 2.0 KB');
  expect(productsRow.getByRole('progressbar', { name: '50% on this device' })).toBe(cell('products-coverage'));
  expect(productsRow.getByRole('button', { name: 'More actions' })).toBe(cell('products-menu'));
  expect(cell('orders-device').parentElement!.textContent).toBe("7 · this till's sales");
  expect(screen.queryByTestId('health-collection-orders-server')).toBeNull();
  expect(screen.queryByText("This till's")).toBeNull();
  expect(cell('customers-server').parentElement!.textContent).toBe('5,146 in the store · searched live, never kept');
  expect(screen.queryByTestId('health-collection-customers-device')).toBeNull();
  expect(screen.queryByText('Searched live')).toBeNull();
});

it('shows a single dash for the figures when both counts are unknown on a phone', async () => {
  setWindowWidth(390);
  openProductCacheFor.mockReturnValue(undefined);
  productsStatus = 500;
  await mount();
  expect(cell('products-device').textContent).toBe('—');
  expect(cell('products-device').parentElement!.textContent).toBe('—');
  expect(screen.queryByTestId('health-collection-products-server')).toBeNull();
});

it('omits empty coverage when both counts are zero on a phone', async () => {
  setWindowWidth(390);
  products.next([]);
  serverCounts['/admin/products'] = 0;
  await mount();
  expect(cell('products-device').parentElement!.textContent).toBe('0 of 0');
  expect(screen.queryByTestId('health-collection-products-coverage')).toBeNull();
});

it.each([439, 440])('uses one layout at a window width of %i before measurement', async (width) => {
  setWindowWidth(width);
  await mount();
  expect(Boolean(screen.queryByText('Coverage'))).toBe(width === 440);
  const ids = screen.getAllByTestId(/^health-collection-/).map((node) => node.dataset.testid);
  expect(new Set(ids).size).toBe(ids.length);
});

it.each([[1024, 439], [390, 440]])('uses the reported table width in a %i px window', async (windowWidth, tableWidth) => {
  setWindowWidth(windowWidth);
  await mount();
  expect(Boolean(screen.queryByText('Coverage'))).toBe(windowWidth >= 440);
  const table = cell('products').parentElement as HTMLElement & {
    __reactLayoutHandler: (event: { nativeEvent: { layout: { width: number } } }) => void;
  };
  act(() => table.__reactLayoutHandler({ nativeEvent: { layout: { width: tableWidth } } }));
  expect(Boolean(screen.queryByText('Coverage'))).toBe(tableWidth === 440);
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

it.each([0, 3])('shows coverage with no products on device and %i on server', async (count) => {
  products.next([]);
  serverCounts['/admin/products'] = count;
  serverCounts['/admin/product-variants'] = count;
  await mount();
  for (const suffix of ['products-coverage', 'variants-coverage']) {
    const coverageCell = cell(suffix);
    if (count === 0) {
      expect(coverageCell.textContent).toBe('—');
      expect(coverageCell.getAttribute('role')).not.toBe('progressbar');
    } else {
      expect(coverageCell.getAttribute('role')).toBe('progressbar');
      expect(coverageCell.getAttribute('aria-valuenow')).toBe('0');
    }
  }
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

it.each([390, 1024])('stuck sales show a badge on Orders at %i px', async (width) => {
  setWindowWidth(width);
  const view = await mount(3);
  expect(cell('orders-stuck').textContent).toBe('3 stuck');
  fireEvent.click(within(cell('orders')).getByTestId('health-collection-orders-stuck-link'));
  expect(push).toHaveBeenCalledWith('/orders');
  view.rerender(<CollectionsHarness salesStuck={0} />);
  expect(screen.queryByTestId('health-collection-orders-stuck')).toBeNull();
  expect(screen.queryByTestId('health-collection-orders-stuck-link')).toBeNull();
});

it('unmount unsubscribes', async () => {
  const view = await mount();
  for (const subject of [orders, refunds, products]) expect(subject.observers).toHaveLength(1);
  view.unmount();
  expect(cacheListener).toBeUndefined();
  for (const subject of [orders, refunds, products]) expect(subject.observers).toHaveLength(0);
});
