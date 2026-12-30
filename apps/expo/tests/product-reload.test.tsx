// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { medusaProductTraits } from '@tallyui/connector-medusa';
import { PortalHost } from '@tallyui/primitives';
import { router } from 'expo-router';
import ProductsAreaScreen from '../components/products-screen';
import { publishCatalogue, withdrawCatalogue, type CatalogueSnapshot } from '../lib/catalogue-snapshot';
import { setWindowWidth } from './window-width';

const session = { baseUrl: 'https://store.test', email: 'admin@store.test', token: 't' };
let productId: string | string[] | undefined;
let variantId: string | string[] | undefined;
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en' }] }));
vi.mock('expo-router', () => ({ Stack: { Screen: () => null }, usePathname: () => '/products',
  useLocalSearchParams: () => ({ productId, variantId }), router: { setParams: vi.fn() } }));
vi.mock('../lib/session-context', () => ({ useSession: () => ({ session }) }));
vi.mock('../components/till-catalogue-gate', () => ({ StoreSettingsGate: () => null }));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: () => ({ savesInFlight: 0 }) }));
vi.mock('../lib/product-edit-permission', () => ({ useProductPermissions: () => ({ editProducts: 'unknown', editVariants: 'unknown' }) }));

const p1 = { id: 'p1', title: 'E2E product 1', variants: [
  { id: 'v1', title: 'Default', sku: 'E2E-1', prices: [{ amount: 10, currency_code: 'eur' }] }] };
const p4 = { id: 'p4', title: 'E2E product 4', variants: [
  { id: 'v4a', title: 'A', sku: 'E2E-4', prices: [{ amount: 20, currency_code: 'eur' }] },
  { id: 'v4b', title: 'B', sku: 'E2E-4B', prices: [{ amount: 25, currency_code: 'eur' }] }] };
const publish = (products = [p1, p4], pullState: CatalogueSnapshot['pullState'] = 'synced') =>
  act(() => publishCatalogue({ owner: 'sale', baseUrl: session.baseUrl, status: 'ready', currency: 'EUR',
    products, pullState, traits: { ...medusaProductTraits, getTaxClass: () => undefined } }));
const mount = () => render(<><ProductsAreaScreen /><PortalHost /></>);
const press = (id: string) => fireEvent.click(screen.getByTestId(id));
const sheetId = 'product-edit-sheet';
const sheet = () => within(screen.getByTestId(sheetId));

beforeEach(() => {
  productId = undefined;
  variantId = undefined;
  setWindowWidth(1024, 768);
  const data = new Map([[`medusapos.product-settings.${session.baseUrl}`, JSON.stringify({ variations: 'popover' })]]);
  vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value), removeItem: (key: string) => data.delete(key) });
});
afterEach(() => {
  cleanup();
  withdrawCatalogue('sale');
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each([1024, 390])('sets the product id on open and clears it on close at width %i', (width) => {
  setWindowWidth(width, 768);
  publish();
  mount();
  press('product-open-p4');
  expect(sheet().getByText('Edit E2E product 4')).toBeTruthy();
  expect(router.setParams).toHaveBeenCalledWith({ productId: 'p4' });
  press(`${sheetId}-close`);
  expect(vi.mocked(router.setParams).mock.calls).toStrictEqual([[{ productId: 'p4' }], [{ productId: undefined }]]);
  expect(screen.queryByTestId(sheetId)).toBeNull();
});

it.each([1024, 390])('uses the owning product id for a variant at width %i', (width) => {
  setWindowWidth(width, 768);
  publish();
  mount();
  press('product-open-v1');
  expect(router.setParams).toHaveBeenCalledWith({ productId: 'p1' });
  expect(sheet().getByText('Edit E2E product 1')).toBeTruthy();
});

it('sets both ids on opening a variation and clears both on close', () => {
  publish();
  mount();
  press('product-variations-p4');
  press('product-open-v4b');
  expect(sheet().getByText('Edit E2E product 4 · B')).toBeTruthy();
  press(`${sheetId}-close`);
  press('product-open-v1');
  expect(vi.mocked(router.setParams).mock.calls).toStrictEqual([
    [{ productId: 'p4', variantId: 'v4b' }], [{ productId: undefined, variantId: undefined }], [{ productId: 'p1' }],
  ]);
});

it('restores a variation and clears both ids if its product leaves', () => {
  productId = 'p4';
  variantId = 'v4b';
  publish();
  mount();
  expect(sheet().getByText('Edit E2E product 4 · B')).toBeTruthy();
  publish([p1], 'syncing');
  expect(screen.queryByTestId(sheetId)).toBeNull();
  expect(vi.mocked(router.setParams).mock.calls).toStrictEqual([[{ productId: undefined, variantId: undefined }]]);
  publish();
  expect(screen.queryByTestId(sheetId)).toBeNull();
});

const withoutB = { ...p4, variants: [p4.variants[0]] };
it.each(['connecting', 'syncing'] as const)('waits for a variation while %s even with its product present', (state) => {
  productId = 'p4';
  variantId = 'v4b';
  mount();
  expect(screen.queryByTestId(sheetId)).toBeNull();
  publish([p1, withoutB], state);
  expect(screen.queryByTestId(sheetId)).toBeNull();
  expect(router.setParams).not.toHaveBeenCalled();
  publish([p1, p4], state);
  expect(sheet().getByText('Edit E2E product 4 · B')).toBeTruthy();
});

it('shows a missing variation and drops both ids on close', () => {
  productId = 'p4';
  variantId = 'v4b';
  publish([p1, withoutB]);
  mount();
  expect(screen.queryByTestId(sheetId)).toBeNull();
  expect(within(screen.getByTestId('product-not-found')).getByText('No variation found')).toBeTruthy();
  expect(router.setParams).not.toHaveBeenCalled();
  press('product-not-found-close');
  expect(screen.queryByTestId('product-not-found')).toBeNull();
  expect(vi.mocked(router.setParams).mock.calls).toStrictEqual([[{ productId: undefined, variantId: undefined }]]);
  publish();
  expect(screen.queryByTestId(sheetId)).toBeNull();
});

it('clears the awaited variation when the cashier opens a product', () => {
  productId = 'p4';
  variantId = 'v4b';
  publish([p1, withoutB], 'syncing');
  mount();
  press('product-open-v1');
  expect(vi.mocked(router.setParams).mock.calls).toStrictEqual([[{ productId: 'p1', variantId: undefined }]]);
  publish();
  expect(sheet().getByText('Edit E2E product 1')).toBeTruthy();
});

it.each([{ id: '' }, { id: ['v4b'] }])('ignores an empty or array variation id ($id)', ({ id }) => {
  productId = 'p4';
  variantId = id;
  publish();
  mount();
  expect(sheet().getByText('Edit E2E product 4')).toBeTruthy();
  press(`${sheetId}-close`);
  expect(vi.mocked(router.setParams).mock.calls).toStrictEqual([[{ productId: undefined }]]);
});

it('opens nothing for a variation id alone', () => {
  variantId = 'v4b';
  publish();
  mount();
  expect(screen.queryByTestId(sheetId)).toBeNull();
  expect(router.setParams).not.toHaveBeenCalled();
});

it('waits for the first catalogue before restoring a product', () => {
  productId = 'p4';
  mount();
  expect(screen.queryByTestId(sheetId)).toBeNull();
  expect(router.setParams).not.toHaveBeenCalled();
  publish();
  expect(sheet().getByText('Edit E2E product 4')).toBeTruthy();
});

it.each(['connecting', 'syncing'] as const)('waits for the requested product while %s', (state) => {
  productId = 'p4';
  publish([p1], state);
  mount();
  expect(screen.queryByTestId(sheetId)).toBeNull();
  expect(router.setParams).not.toHaveBeenCalled();
  publish([p1, p4], state);
  expect(sheet().getByText('Edit E2E product 4')).toBeTruthy();
});

it.each([undefined, 'v4b'])('shows a missing product after sync and clears both ids on close (variantId %s)', (id) => {
  productId = 'p4';
  variantId = id;
  publish([p1]);
  mount();
  expect(screen.queryByTestId(sheetId)).toBeNull();
  expect(within(screen.getByTestId('product-not-found')).getByText('No product found')).toBeTruthy();
  expect(router.setParams).not.toHaveBeenCalled();
  press('product-not-found-close');
  expect(screen.queryByTestId('product-not-found')).toBeNull();
  expect(vi.mocked(router.setParams).mock.calls).toStrictEqual([[{ productId: undefined, variantId: undefined }]]);
  publish();
  expect(screen.queryByTestId(sheetId)).toBeNull();
});

it.each(['error', 'offline'] as const)('drops a missing product when the pull is %s', (state) => {
  productId = 'p4';
  publish([p1], state);
  mount();
  expect(screen.queryByTestId(sheetId)).toBeNull();
  expect(vi.mocked(router.setParams).mock.calls).toStrictEqual([[{ productId: undefined }]]);
  publish();
  expect(screen.queryByTestId(sheetId)).toBeNull();
});

it('keeps the missing panel through another pull and opens the product when it arrives', () => {
  productId = 'p4';
  publish([p1]);
  mount();
  expect(screen.getByTestId('product-not-found')).toBeTruthy();
  publish([p1], 'syncing');
  expect(screen.getByTestId('product-not-found')).toBeTruthy();
  publish([p1], 'offline');
  expect(screen.getByTestId('product-not-found')).toBeTruthy();
  publish();
  expect(sheet().getByText('Edit E2E product 4')).toBeTruthy();
  expect(screen.queryByTestId('product-not-found')).toBeNull();
  expect(router.setParams).not.toHaveBeenCalled();
  publish([p1]);
  expect(screen.queryByTestId(sheetId)).toBeNull();
  expect(screen.queryByTestId('product-not-found')).toBeNull();
  expect(vi.mocked(router.setParams).mock.calls).toStrictEqual([[{ productId: undefined }]]);
});

it('keeps the cashier’s choice when the requested product arrives', () => {
  productId = 'p4';
  publish([p1], 'syncing');
  mount();
  press('product-open-v1');
  expect(sheet().getByText('Edit E2E product 1')).toBeTruthy();
  expect(router.setParams).toHaveBeenCalledWith({ productId: 'p1' });
  publish();
  expect(sheet().getByText('Edit E2E product 1')).toBeTruthy();
});

it('closes a restored product immediately if it leaves during a pull', () => {
  productId = 'p4';
  publish();
  mount();
  expect(sheet().getByText('Edit E2E product 4')).toBeTruthy();
  publish([p1], 'syncing');
  expect(screen.queryByTestId(sheetId)).toBeNull();
  expect(vi.mocked(router.setParams).mock.calls).toStrictEqual([[{ productId: undefined }]]);
  publish();
  expect(screen.queryByTestId(sheetId)).toBeNull();
});

it.each([{ id: '' }, { id: ['p4'] }])('ignores an empty or array parameter and later changes to it ($id)', ({ id }) => {
  productId = id;
  publish();
  mount();
  expect(screen.queryByTestId(sheetId)).toBeNull();
  productId = 'p4';
  publish();
  expect(screen.queryByTestId(sheetId)).toBeNull();
  expect(router.setParams).not.toHaveBeenCalled();
});

it('closes the missing panel on a new search', () => {
  productId = 'p4';
  publish([p1]);
  mount();
  expect(screen.getByTestId('product-not-found')).toBeTruthy();
  fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'E2E-1' } });
  expect(screen.queryByTestId('product-not-found')).toBeNull();
  expect(vi.mocked(router.setParams).mock.calls).toStrictEqual([[{ productId: undefined, variantId: undefined }]]);
});

describe("the browser's Back and Forward", () => {
  // jsdom moves through the history on timers, which are the fake ones here.
  const travel = (go: () => void) => act(async () => { go(); await vi.advanceTimersByTimeAsync(20); });
  const back = () => travel(() => window.history.back());
  const forward = () => travel(() => window.history.forward());
  const address = () => window.location.pathname + window.location.search;
  beforeEach(() => {
    vi.useFakeTimers();
    window.history.pushState({ id: 'sale' }, '', '/');
    window.history.pushState({ id: 'products' }, '', '/products');
    // As Expo Router does, a write replaces the step's address and keeps its id.
    vi.mocked(router.setParams).mockImplementation((next) => {
      const params = new URLSearchParams(window.location.search);
      for (const [key, value] of Object.entries(next ?? {})) { if (value) params.set(key, String(value)); else params.delete(key); }
      window.history.replaceState(window.history.state, '', `/products${params.size ? `?${params}` : ''}`);
    });
  });
  afterEach(() => {
    vi.mocked(router.setParams).mockReset();
    window.history.replaceState(null, '', '/');
    vi.useRealTimers();
  });

  it.each([
    { kind: 'product', row: 'v1', title: 'Edit E2E product 1', opened: '/products?productId=p1', cleared: { productId: undefined } },
    { kind: 'variation', row: 'v4b', title: 'Edit E2E product 4 · B', opened: '/products?productId=p4&variantId=v4b',
      cleared: { productId: undefined, variantId: undefined } },
  ])('closes and shows again a $kind', async ({ row, title, opened, cleared }) => {
    publish();
    mount();
    press('product-variations-p4');
    press(`product-open-${row}`);
    expect(address()).toBe(opened);
    await back();
    expect(screen.queryByTestId(sheetId)).toBeNull();
    expect(vi.mocked(router.setParams).mock.lastCall).toStrictEqual([cleared]);
    expect(address()).toBe('/products');
    await forward();
    expect(sheet().getByText(title)).toBeTruthy();
    expect(address()).toBe(opened);
  });

  it('adds no second step for a second product opened over the first', async () => {
    publish();
    mount();
    const steps = window.history.length;
    const rows = ['p4', 'v1'].map((id) => screen.getByTestId(`product-open-${id}`));
    for (const row of rows) fireEvent.click(row);
    expect(sheet().getByText('Edit E2E product 1')).toBeTruthy();
    expect([address(), window.history.length]).toStrictEqual(['/products?productId=p1', steps + 1]);
    await back();
    expect(screen.queryByTestId(sheetId)).toBeNull();
    expect(address()).toBe('/products');
  });

  it('adds no step for a product opened while the one in the address is awaited', () => {
    productId = 'p4';
    window.history.replaceState(window.history.state, '', '/products?productId=p4');
    publish([p1], 'syncing');
    mount();
    const push = vi.spyOn(window.history, 'pushState');
    press('product-open-v1');
    expect(push).not.toHaveBeenCalled();
    expect(address()).toBe('/products?productId=p1');
    push.mockRestore();
  });

  it.each([
    { how: 'its close button', close: async () => press(`${sheetId}-close`) },
    { how: 'its product leaving the till', close: async () => publish([p1]) },
    { how: 'Forward to a product the till no longer has', close: async () => { await back(); publish([p1]); await forward(); } },
  ])('takes the step back when closed by $how', async ({ close }) => {
    publish();
    mount();
    press('product-open-p4');
    await travel(() => {});
    await close();
    expect(screen.queryByTestId(sheetId)).toBeNull();
    await travel(() => {});
    expect(address()).toBe('/products');
    await back();
    expect(address()).toBe('/');
  });
});
