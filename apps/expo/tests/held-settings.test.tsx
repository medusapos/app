// @vitest-environment jsdom
// Settings the device can't save hold until the app closes, and a toast says so (AUDIT 2, 3, 5, 22).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { medusaProductTraits } from '@tallyui/connector-medusa';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import RootLayout from '../app/_layout';
import CouponsScreen from '../components/coupons-screen';
import CustomersScreen from '../components/customers-screen';
import ProductsScreen from '../components/sale-screen';
import OrdersScreen from '../components/orders-screen';
import ProductsAreaScreen from '../components/products-screen';
import { CUSTOMER_SAVED_TOAST_MS } from '../components/customer-saved-toast';
import { SettingNotSavedToast } from '../components/setting-not-saved-toast';
import { publishCatalogue, withdrawCatalogue } from '../lib/catalogue-snapshot';
import { heldSettings, resetHeldSettingsForTests } from '../lib/held-settings';
import { openOrderStore } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import type { Session } from '../lib/session';
import { useSession } from '../lib/session-context';
import { fetchStoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { sessionFixture } from './session-fixture';
import { setWindowWidth } from './window-width';

let pathname = '/';
vi.mock('../lib/pos-connector', async (original) => (await import('./pos-connector-mock')).mockPosConnector(original));
vi.mock('expo-router', () => ({ usePathname: () => pathname, Redirect: () => null, Slot: () => null, Stack: { Screen: () => null },
  useLocalSearchParams: () => ({}), router: { setParams: vi.fn() } }));
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('expo-status-bar', () => ({ StatusBar: () => null }));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: () => null, useSafeAreaInsets: () => ({ top: 47, right: 0, bottom: 34, left: 0 }) }));
vi.mock('../components/live-tab-gate', () => ({ LiveTabGate: () => null }));
vi.mock('../components/storage-health', () => ({ StorageHealth: () => null }));
vi.mock('../components/app-frame', async (original) => ({
  ...await original<typeof import('../components/app-frame')>(), AppFrame: () => null,
}));
vi.mock('../lib/session-context', async () => ({ useSession: vi.fn(), SessionProvider: (await import('react')).Fragment }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(), useOutboxOrders: () => null, OutboxProvider: () => null }));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
vi.mock('../lib/register-context', async (original) => ({
  ...await original<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
vi.mock('../lib/store-settings', async (original) => ({
  ...await original<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn(),
}));

const TOAST = 'setting-not-saved-toast';
let data: Map<string, string>;
let refusing: boolean;
const refuse = () => { if (refusing) throw new Error('QuotaExceededError'); };
beforeEach(() => {
  pathname = '/';
  refusing = false;
  data = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { refuse(); data.set(key, value); },
    removeItem: (key: string) => { refuse(); data.delete(key); },
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  resetHeldSettingsForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const press = (testID: string) => fireEvent.click(screen.getByTestId(testID));
const write = (value = 'new') => act(() => heldSettings.setItem('key', value));

it.each(['refused', 'null'])('holds a value the device cannot take (%s storage) until a later write reaches it', (kind) => {
  data.set('key', 'old');
  const device = localStorage;
  if (kind === 'null') vi.stubGlobal('localStorage', null);
  refusing = true;
  expect(() => heldSettings.setItem('key', 'new')).not.toThrow();
  expect(heldSettings.getItem('key')).toBe('new');
  expect(heldSettings.getItem('other')).toBeNull();
  expect(data.get('key')).toBe('old');
  refusing = false;
  vi.stubGlobal('localStorage', device);
  expect(heldSettings.getItem('key')).toBe('new');
  heldSettings.setItem('key', 'newer');
  expect(data.get('key')).toBe('newer');
  data.set('key', 'changed on the device');
  expect(heldSettings.getItem('key')).toBe('changed on the device');
});

it('reads a refused remove as null until a remove reaches the device', () => {
  data.set('key', 'old');
  refusing = true;
  expect(() => heldSettings.removeItem('key')).not.toThrow();
  expect(heldSettings.getItem('key')).toBeNull();
  refusing = false;
  heldSettings.removeItem('key');
  expect(data.has('key')).toBe(false);
  data.set('key', 'back');
  expect(heldSettings.getItem('key')).toBe('back');
});

it('a device read that throws still throws', () => {
  vi.stubGlobal('localStorage', { getItem: () => { throw new Error('read refused'); } });
  expect(() => heldSettings.getItem('key')).toThrow('read refused');
});

it('gives a working storage the text itself, holds nothing and shows no toast', () => {
  render(<SettingNotSavedToast top={0} />);
  write('{"a":1}');
  expect(data.get('key')).toBe('{"a":1}');
  data.set('key', 'changed on the device');
  expect(heldSettings.getItem('key')).toBe('changed on the device');
  act(() => heldSettings.removeItem('key'));
  expect(data.has('key')).toBe(false);
  expect(screen.queryByTestId(TOAST)).toBeNull();
});

it('shows one toast for two refused writes, starts its time again on another, and then goes', () => {
  vi.useFakeTimers();
  render(<SettingNotSavedToast top={0} />);
  refusing = true;
  act(() => { heldSettings.setItem('key', 'new'); heldSettings.removeItem('other'); });
  const toast = screen.getByTestId(TOAST);
  expect(toast.getAttribute('role')).toBe('alert');
  expect(toast.textContent).toContain("Couldn't save this setting");
  expect(toast.textContent).toContain("It works until the app closes or reloads. This device's storage is full or blocked.");
  act(() => { vi.advanceTimersByTime(CUSTOMER_SAVED_TOAST_MS - 1); });
  write();
  act(() => { vi.advanceTimersByTime(CUSTOMER_SAVED_TOAST_MS - 1); });
  expect(screen.getAllByTestId(TOAST)).toHaveLength(1);
  act(() => { vi.advanceTimersByTime(1); });
  expect(screen.queryByTestId(TOAST)).toBeNull();
});

it('closes the toast by its button, and the next refused write shows it again', () => {
  render(<SettingNotSavedToast top={0} />);
  refusing = true;
  write();
  const close = within(screen.getByTestId(TOAST)).getByTestId('setting-not-saved-close');
  expect(close.getAttribute('aria-label')).toBe('Close');
  fireEvent.click(close);
  expect(screen.queryByTestId(TOAST)).toBeNull();
  write();
  expect(screen.getByTestId(TOAST)).toBeTruthy();
});

it('the layout shows the toast under the status bar, with presses reaching the screen around it, but not on /display', () => {
  vi.mocked(useSession).mockReturnValue(sessionFixture(null));
  refusing = true;
  const view = render(<RootLayout />);
  write();
  const around = screen.getByTestId(TOAST).parentElement!;
  expect(around.style.top).toBe('55px');
  // react-native-web's class for pointerEvents="box-none".
  expect(around.className).toContain('r-pointerEvents-12vffkv');
  pathname = '/display';
  view.rerender(<RootLayout />);
  expect(screen.queryByTestId(TOAST)).toBeNull();
});

const products = [{ id: 'shirt', title: 'Shirt', status: 'published', tags: [{ id: 'tag', value: 'New' }],
  variants: ['Blue', 'Red'].map((title) => ({ id: title, title, sku: title, prices: [{ amount: 19.2, currency_code: 'eur' }] })) }];
// Each area's sort press with the mark it leaves, and another column its settings can hide. Coupons has no sort of its own.
it.each([
  ['products', ProductsAreaScreen, 'product-table-sort-price', 'products-settings-column-category'],
  ['orders', OrdersScreen, 'orders-sort-total', 'orders-settings-column-payment'],
  ['customers', CustomersScreen, 'customers-sort-email', 'customers-settings-column-billing'],
  ['coupons', CouponsScreen, null, 'coupons-settings-column-usage'],
] as const)('%s: a refused sort order and hidden column stay when the screen is left and opened again', async (area, Area, sort, column) => {
  setWindowWidth(1280);
  const baseUrl = `https://${area}-${crypto.randomUUID()}.test`;
  vi.mocked(useSession).mockReturnValue(sessionFixture({ baseUrl, email: 'admin@store.test', token: 'jwt',
    capabilities: { orderCreate: 9, pluginContract: 8 } as Session['capabilities'] }));
  vi.mocked(useOutboxContext).mockReturnValue({ orders: null, recent: [], state: { pending: 0, sending: false },
    savesInFlight: 0 } as unknown as ReturnType<typeof useOutboxContext>);
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
  publishCatalogue({ owner: 'sale', baseUrl, status: 'ready', currency: 'EUR', products, traits: medusaProductTraits });
  const mount = () => act(async () => { render(<><Area /><PortalHost /><SettingNotSavedToast top={0} /></>); });
  try {
    await mount();
    refusing = true;
    if (sort) {
      press(sort);
      expect(screen.getByTestId(`${sort}-asc`)).toBeTruthy();
      press('setting-not-saved-close');
    }
    press(`${area}-settings-button`);
    expect(screen.getByTestId(column).getAttribute('aria-checked')).toBe('true');
    press(column);
    expect(screen.getByTestId(column).getAttribute('aria-checked')).toBe('false');
    expect(screen.getAllByTestId(TOAST)).toHaveLength(1);
    cleanup();
    await mount();
    if (sort) expect(screen.getByTestId(`${sort}-asc`)).toBeTruthy();
    press(`${area}-settings-button`);
    expect(screen.getByTestId(column).getAttribute('aria-checked')).toBe('false');
    expect([...data.keys()].filter((key) => key.includes(baseUrl) && /sort|column/.test(key))).toEqual([]);
  } finally {
    cleanup();
    withdrawCatalogue('sale');
  }
});

it('on the Sale, refused Cart, printing, Product and filter bar settings stay as pressed, and Products follows', async () => {
  setWindowWidth(1280);
  const baseUrl = `https://held-${crypto.randomUUID()}.test`;
  const session = { baseUrl, email: 'admin@store.test', token: 'jwt',
    capabilities: { orderCreate: 4, taxRounding: { granularity: 'per_order' as const, mode: 'half_away_from_zero' as const } } };
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
  capabilities.mockResolvedValue(session.capabilities);
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  vi.mocked(fetchStoreSettings).mockResolvedValue({ storeName: 'Test shop', currency: 'EUR', location: { id: 'loc', name: 'Main', countryCode: 'dk' } });
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
  vi.mocked(useReplicatedProducts).mockReturnValue({ products, state: 'synced', error: null, lastSyncedAt: null, stockOverlay: undefined,
    lastStockCheckAt: null, reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(),
    clearAndRefresh: vi.fn(), unlisted: undefined });
  const store = await openOrderStore(baseUrl);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, state: { pending: 0, sending: false }, recent: [], savesInFlight: 0,
    stuckCommandIds: [], isStored: vi.fn(async () => true) } as unknown as ReturnType<typeof useOutboxContext>);
  data.set(`medusapos.filter-bar-order.${baseUrl}`, JSON.stringify(['tag', 'onSale', 'inStock', 'collection']));
  const firstPill = () => screen.getAllByTestId(/^filter-chip-(group-tag|onSale|inStock)$/)[0].dataset.testid;
  try {
    await act(async () => { render(<><ProductsScreen /><PortalHost /><SettingNotSavedToast top={0} /></>); });
    await screen.findByTestId('product-settings-button');
    expect(firstPill()).toBe('filter-chip-group-tag');
    refusing = true;
    const switches = ['cart-settings-auto-show-receipt', 'cart-settings-auto-print-receipt'];
    press('cart-settings-button');
    const before = switches.map((id) => screen.getByTestId(id).getAttribute('aria-checked'));
    switches.forEach(press);
    expect(screen.getAllByTestId(TOAST)).toHaveLength(1);
    press('cart-settings-close');
    press('cart-settings-button');
    expect(before).toEqual(['true', 'false']);
    expect(switches.map((id) => screen.getByTestId(id).getAttribute('aria-checked'))).toEqual(['false', 'true']);
    press('cart-settings-close');
    press('setting-not-saved-close');
    // A quick filter is on the bar at once, and brings the toast.
    fireEvent.change(screen.getByTestId('catalogue-search').querySelector('input')!, { target: { value: 'shirt' } });
    fireEvent.click(await screen.findByTestId('save-as-button'));
    fireEvent.change(screen.getByTestId('save-as-name'), { target: { value: 'Shirts' } });
    press('save-as-row-search');
    // react-native-web hands Add its press only after the paint that turns it on.
    await waitFor(() => {
      if (screen.queryByTestId('save-as-add')) press('save-as-add');
      expect(screen.getByTestId('saved-filter-0').textContent).toBe('Shirts');
    });
    expect(screen.getAllByTestId(TOAST)).toHaveLength(1);
    press('setting-not-saved-close');
    // Restore defaults writes the settings and the bar's order: one toast.
    press('product-settings-button');
    press('product-settings-restore');
    expect(screen.getAllByTestId(TOAST)).toHaveLength(1);
    expect(firstPill()).toBe('filter-chip-inStock');
    press('product-settings-variations-popover');
    expect([...data.keys()].filter((key) => /medusapos\.(cart|printing|product-settings)\./.test(key))).toEqual([]);
    cleanup();
    publishCatalogue({ owner: 'sale', baseUrl, status: 'ready', currency: 'EUR', products, traits: medusaProductTraits });
    render(<><ProductsAreaScreen /><PortalHost /></>);
    press('products-settings-button');
    expect(screen.getByTestId('products-settings-variations-popover').getAttribute('aria-pressed')).toBe('true');
    press('products-settings-variations-list');
    expect(screen.getByTestId('products-settings-variations-list').getAttribute('aria-pressed')).toBe('true');
  } finally {
    cleanup();
    withdrawCatalogue('sale');
    await store.close();
  }
});
