// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { Platform, View } from 'react-native';
import { BehaviorSubject, filter, map, NEVER } from 'rxjs';
import { formatStockSyncTime, orderReference, SyncStatus, type ToggleGroupProps } from '@tallyui/components';
import { PortalHost } from '@tallyui/primitives';
import { CustomerServiceError, SignInError, type StoreSettings as PricingSettings } from '@tallyui/core';
import type { StorageHealth as StorageHealthReading } from '@tallyui/database';
import { createOrderBuilder, DEFAULT_CATALOGUE_TABLE_COLUMNS, DEFAULT_CATALOGUE_VIEW_STATE, DEFAULT_TILE_FIELDS, finalizeOrder, useOrderOutbox, useSale, useStoreSettings, PRINTER_PROFILES_COLLECTION, type PosOrder } from '@tallyui/pos';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { router, usePathname } from 'expo-router';
import { EARLIER_SALE_SAVING } from '../components/earlier-sale-note';
import { filterGroupIcon, FolderIcon } from '../components/filter-chip-icons';
import { SALE_DONE_TOAST_MS } from '../components/sale-done-toast';
import { ADDED_TO_CART_TOAST_MS, SCAN_ADDED_TOAST_MS, SCAN_PAID_REFUSED, SCAN_PAYING_REFUSED } from '../components/scan-toast';
import { storeConfig } from '../lib/config';
import { formatReceiptDate } from '../lib/format-date';
import { DEFAULT_CART_SETTINGS, loadCartSettings, saveCartSettings } from '../lib/cart-settings';
import { useCatalogueSnapshot } from '../lib/catalogue-snapshot';
import { clearProductCache } from '../lib/product-cache';
import * as receiptEmail from '../lib/receipt-email';
import * as scanFeedback from '../lib/scan-feedback';
import { enqueueReceiptEmail } from '../lib/receipt-email-queue';
import { DEFAULT_SCANNER_SETTINGS, saveScannerSettings } from '../lib/scanner-settings';
import { playScanTone } from '../lib/scan-beep';
import { forgetDeletedDefaultCustomer, loadDefaultCustomer, saveDefaultCustomer } from '../lib/default-customer';
import { loadCashierCustomer, saveDefaultCustomerIsCashier } from '../lib/cashier-customer';
import { login, LoginError, refreshSession, saveSession } from '../lib/session';
import { capabilities } from './pos-connector-mock';
import { SessionProvider, useSession } from '../lib/session-context';
import { watchStorageHealth } from '../lib/storage-health';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { fetchStoreSettings, saveCachedPricing, saveCachedSettings, StoreSettingsError, type StoreSettings } from '../lib/store-settings';
import { loadSaleFilters } from '../lib/sale-filters';
import { loadProductSettings } from '../lib/product-settings';
import { DEFAULT_FILTER_BAR_ORDER } from '../lib/filter-bar-order';
import { loadSplitRatio, saveSplitRatio } from '../lib/split-ratio';
import { runShortcut, useAvailableShortcuts, type ShortcutId } from '../lib/shortcuts';
import ProductsScreen from '../components/sale-screen';
import { AppFrame } from '../components/app-frame';
import OrdersScreen from '../components/orders-screen';
import { OutboxProvider, useOutboxContext, useOutboxOrders } from '../lib/outbox-context';
import { useOutstandingSales } from '../lib/outstanding-sales';
import { OutboxStrip, StoreRefused } from '../components/store-refused';
import { useRegister } from '../lib/register-context';
import { openRegisterFixture } from './register-fixture';
import { setWindowWidth } from './window-width';
import { cartLine, cartLineCells, pickMethod, take, tenderBalance, tenderEntry } from './tender-pane';

const toggleGroups = vi.hoisted(() => [] as ToggleGroupProps[]);
vi.mock('@tallyui/components', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tallyui/components')>();
  return { ...actual, ToggleGroup: (props: ToggleGroupProps) => {
    toggleGroups.push(props);
    return <actual.ToggleGroup {...props} />;
  } };
});

// v2's cart foot (TallyUI 3.18.0): Checkout opens the tender on Cash through the register gate; the Card terminal
// tile then takes the whole balance, as the cart's old Card terminal button did.
const checkout = () => act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
async function payByCard() { await checkout(); pickMethod('external'); await act(async () => { take(); }); }

type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
function classes(node: Element) {
  const key = Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!;
  const host = (node as unknown as Record<string, Fiber>)[key];
  for (let fiber = host.return; fiber && typeof fiber.type !== 'string'; fiber = fiber.return) {
    if (fiber.memoizedProps?.className) return fiber.memoizedProps.className.split(/\s+/);
  }
  return [];
}

type CameraProps = { testID: string; onBarcodeScanned: (result: { data: string; type: string }) => void };
const { nativeCamera, recordCamera, permissions } = vi.hoisted(() => ({
  nativeCamera: { on: false },
  recordCamera: vi.fn<(props: CameraProps) => void>(),
  permissions: vi.fn<() => [{ granted: boolean; canAskAgain: boolean }, () => Promise<void>]>(),
}));
vi.mock('expo-camera', () => ({
  CameraView: (props: CameraProps) => {
    recordCamera(props);
    return <View testID={props.testID} />;
  },
  useCameraPermissions: permissions,
}));
vi.mock('../components/native-camera', async (importOriginal) => {
  const web = await importOriginal<typeof import('../components/native-camera')>();
  const native = await import('../components/native-camera.native');
  return {
    get NativeViewfinder() { return nativeCamera.on ? native.NativeViewfinder : web.NativeViewfinder; },
    get useNativeCameraPermission() { return nativeCamera.on ? native.useNativeCameraPermission : web.useNativeCameraPermission; },
  };
});

// Orders lists the store's orders; the store has none here unless a test says otherwise.
const { listOrders } = vi.hoisted(() => ({ listOrders: vi.fn(async () => ({ orders: [], hasMore: false })) }));
vi.mock('../lib/pos-connector', async (importOriginal) => {
  const mocked = await (await import('./pos-connector-mock')).mockPosConnector(importOriginal);
  return { ...mocked, createPosConnector: () => ({ ...mocked.createPosConnector(), listOrders }) };
});
vi.mock('expo-router', () => ({
  Redirect: ({ href }: { href: string }) => <span>redirect:{href}</span>,
  router: { replace: vi.fn(), push: vi.fn(), dismissTo: vi.fn(), setParams: vi.fn() }, usePathname: vi.fn(() => '/'),
  useLocalSearchParams: () => ({}),
  Stack: { Screen: ({ options }: { options: { title?: string; headerRight?: () => ReactNode } }) => <>
    <span data-testid="screen-title" data-title={options.title} />{options.headerRight?.()}
  </> },
}));
// expo-localization's native module isn't available under vitest.
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
// A fixed outbox value, except in the hung-save tests: those run the real OutboxProvider and useOutboxContext
// (kept in `realOutbox`) over a stand-in for TallyUI's useOrderOutbox.
const realOutbox = vi.hoisted(() => ({} as { useOutboxContext: typeof import('../lib/outbox-context').useOutboxContext }));
vi.mock('../lib/outbox-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/outbox-context')>();
  realOutbox.useOutboxContext = actual.useOutboxContext;
  return { ...actual, useOutboxContext: vi.fn(), useOutboxOrders: vi.fn(actual.useOutboxOrders) };
});
vi.mock('../lib/outstanding-sales', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/outstanding-sales')>(), useOutstandingSales: vi.fn(),
}));
// The register (ADR 0017): bound and open (register-fixture.ts), so sales can be paid; register-screen.test.tsx
// covers the gate itself. OutboxProvider's own RegisterProvider passes through: the hung-save tests' orders are a stand-in.
vi.mock('../lib/register-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/register-context')>(),
  RegisterProvider: ({ children }: { children: ReactNode }) => children, useRegister: vi.fn(),
}));
vi.mock('expo-linking', () => ({ openURL: vi.fn().mockResolvedValue(true) }));
vi.mock('../lib/product-cache', () => ({ clearProductCache: vi.fn().mockResolvedValue(undefined) }));
// The session's network calls, driven per test (the sign-out paths below); everything else in it is real.
vi.mock('../lib/session', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/session')>(), login: vi.fn(), refreshSession: vi.fn(),
}));
// store-settings-flow.test.tsx covers the settings states; here the store settings are ready.
vi.mock('@tallyui/pos', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tallyui/pos')>();
  return { ...actual, useSale: vi.fn(actual.useSale), useStoreSettings: vi.fn(), useOrderOutbox: vi.fn(),
    watchFresh: vi.fn(() => ({ subscribe: () => ({ unsubscribe: vi.fn() }) })),
    readFresh: vi.fn(async () => []),
  };
});
vi.mock('../lib/store-settings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn(),
}));

const productTileId = /^product-tile-/;
const productTiles = () => screen.queryAllByTestId(productTileId)
  .filter((el) => !el.parentElement?.closest('[data-testid^="product-tile-"]'));
type Replicated = ReturnType<typeof useReplicatedProducts>;
const reconcileStock = vi.fn(async () => {});
const replicated = (over: Partial<Replicated>): Replicated => ({ products: [], state: 'synced', error: null,
  lastSyncedAt: null, stockOverlay: undefined, lastStockCheckAt: null, reconcileStock, unlisted: undefined,
  pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), ...over });

const settings: StoreSettings = {
  storeName: 'Test shop', currency: 'EUR', location: { id: 'loc', name: 'Main', countryCode: 'dk' },
};
const pricing: PricingSettings = {
  currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
  pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' },
};
const originalDemoMode = storeConfig.demo;
beforeEach(() => {
  toggleGroups.length = 0;
  setWindowWidth(1280, 800);
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  saveCachedSettings(localStorage, 'https://store.test', settings);
  // A stored chips choice keeps these tests on today's start; a new device opens on category tiles (D3).
  localStorage.setItem('medusapos.product-settings.https://store.test', '{"browse":"chips"}');
  // A stored Show out-of-stock choice keeps these tests on today's start; a new device opens with In Stock lit (K2).
  localStorage.setItem('medusapos.sale-in-stock.https://store.test', 'false');
  capabilities.mockResolvedValue(undefined);
  vi.mocked(fetchStoreSettings).mockResolvedValue(settings);
  vi.mocked(useStoreSettings).mockReturnValue({ state: 'ready', settings: pricing, refresh: () => {} });
  vi.mocked(useReplicatedProducts).mockReturnValue(replicated({}));
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
  vi.mocked(useOutstandingSales).mockReturnValue([]);
  // Not null by default: the order store is open unless a test says otherwise (#86 review, item 5).
  vi.mocked(useOutboxContext).mockReturnValue({ orders: {} as never, state: { pending: 0, sending: false }, recent: [], savesInFlight: 0, stuckCommandIds: [], record: vi.fn().mockResolvedValue(undefined), flush: vi.fn().mockResolvedValue(undefined), requeue: vi.fn().mockResolvedValue(0), discard: vi.fn(), markAttentionHandled: vi.fn().mockResolvedValue(true), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn().mockResolvedValue(false) });
});

describe('Sale sync line (syncStatusQuiet)', () => {
  it('hides the idle sales line', async () => {
    await mount();
    expect(screen.queryByText('Sales are up to date.')).toBeNull();
    expect(screen.getByTestId('sync-status-quiet')).toBeTruthy();
  });

  it('shows a waiting sale', async () => {
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), state: { pending: 1, sending: false } });
    await mount();
    expect(screen.getByText('1 sale waiting to sync')).toBeTruthy();
    expect(screen.queryByTestId('sync-status-quiet')).toBeNull();
  });

  it('shows a waiting till update when no sale is queued', async () => {
    const register = openRegisterFixture();
    vi.mocked(useRegister).mockReturnValue({ ...register,
      registerOutbox: { ...register.registerOutbox, state: { pending: 1, sending: false } },
    });
    await mount();
    expect(screen.getByText('1 till update waiting to sync')).toBeTruthy();
    expect(screen.queryByTestId('sync-status-quiet')).toBeNull();
  });

  it('shows a refused sale', async () => {
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), state: { pending: 0, sending: false, rejected: 1 } });
    await mount();
    expect(screen.getByText(/^1 sale needs attention/)).toBeTruthy();
    expect(screen.queryByTestId('sync-status-quiet')).toBeNull();
  });

  it('shows the missing plugin detail even when nothing is queued', async () => {
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(),
      state: { pending: 0, sending: false, backendMissing: { since: 0 } },
    });
    await mount();
    expect(screen.getByText('Sales are up to date.')).toBeTruthy();
    expect(screen.getByText(/couldn't find the Medusa POS plugin on the online store/)).toBeTruthy();
    expect(screen.queryByTestId('sync-status-quiet')).toBeNull();
  });

  it('shows a stopped pull even when nothing is queued', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({
      pullNotice: { code: 'unauthorized', since: 0, fixedBy: 'till' },
    }));
    await mount();
    expect(screen.getByText("Products aren't updating: this till needs to sign in to the online store again.")).toBeTruthy();
    expect(screen.getByText('Sales are up to date.')).toBeTruthy();
    expect(screen.queryByTestId('sync-status-quiet')).toBeNull();
  });
});

describe('ProductsScreen first pull failure', () => {
  it.each([
    ['connecting', null, true],
    ['error', 'Medusa API error: 500', false],
    ['offline', 'Failed to fetch', false],
  ] as const)('in state %s with error %s, shows the loading skeleton: %s', async (state, error, loading) => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ state, error }));
    await mount();
    expect(screen.queryByLabelText('Loading products…') !== null).toBe(loading);
    if (loading) expect(screen.queryByText('No products yet.')).toBeNull();
    else expect(screen.getByText('No products yet.', { ignore: 'script, style, [data-testid="catalogue-status"]' })).toBeTruthy();
  });
});

describe('ProductsScreen catalogue', () => {
  it("draws v2's poster tile on the Sale grid (AUDIT 3)", async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{
      id: 'shirt', title: 'Shirt', status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE',
        prices: [{ amount: 12, currency_code: 'eur' }] }],
    }] }));
    await mount();
    expect(screen.getByTestId('product-tile-Shirt-face')).toBeTruthy();
    expect(screen.getByTestId('product-tile-Shirt-fallback')).toBeTruthy();
  });

  it('starts the cart on the saved default customer', async () => {
    saveDefaultCustomer(localStorage, 'https://store.test', { id: 'ada', name: 'Ada Lovelace' });
    try {
      await mount();
      expect(screen.getByRole('button', { name: 'Customer: Ada Lovelace' })).toBeTruthy();
    } finally {
      saveDefaultCustomer(localStorage, 'https://store.test', null);
    }
  });

  // Medusa's /admin/customers?q= search, stubbed at fetch; anything else fails as offline.
  function stubCustomerSearch(customers: { id: string; first_name: string; last_name: string; email: string }[]) {
    const fetchStub = vi.fn(async (url: string) => url.startsWith('https://store.test/admin/customers?q=')
      ? { ok: true, status: 200, json: async () => ({ customers: customers.map((c) => ({ ...c, deleted_at: null })) }) }
      : Promise.reject(new TypeError('Failed to fetch')));
    vi.stubGlobal('fetch', fetchStub);
    return fetchStub;
  }
  const cashier = { id: 'cus_admin', first_name: 'Store', last_name: 'Admin', email: 'admin@store.test' };

  it('with Default customer is cashier on, the cart starts on the cashier\'s Medusa customer, not the saved default', async () => {
    saveDefaultCustomer(localStorage, 'https://store.test', { id: 'ada', name: 'Ada Lovelace' });
    saveDefaultCustomerIsCashier(localStorage, 'https://store.test', true);
    localStorage.setItem('medusapos.cashier-customer.https://store.test.admin@store.test',
      JSON.stringify({ id: 'cus_admin', name: 'Store Admin', email: 'admin@store.test' }));
    const fetchStub = stubCustomerSearch([cashier]);
    await mount();
    expect(screen.getByRole('button', { name: 'Customer: Store Admin' })).toBeTruthy();
    await vi.waitFor(() => expect(fetchStub).toHaveBeenCalledWith(
      'https://store.test/admin/customers?q=admin%40store.test&limit=20&fields=*addresses', expect.anything()));
    await act(async () => {});
    expect(screen.getByRole('button', { name: 'Customer: Store Admin' })).toBeTruthy();
    expect(loadCashierCustomer(localStorage, 'https://store.test', 'admin@store.test')).toEqual({ id: 'cus_admin', name: 'Store Admin', email: 'admin@store.test' });
  });

  it('with Default customer is cashier on and no customer with that email, the cart starts on the saved default', async () => {
    saveDefaultCustomer(localStorage, 'https://store.test', { id: 'ada', name: 'Ada Lovelace' });
    saveDefaultCustomerIsCashier(localStorage, 'https://store.test', true);
    const fetchStub = stubCustomerSearch([{ ...cashier, id: 'cus_x', email: 'xadmin@store.test' }]);
    await mount();
    await vi.waitFor(() => expect(fetchStub).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.getByRole('button', { name: 'Customer: Ada Lovelace' })).toBeTruthy();
    expect(loadCashierCustomer(localStorage, 'https://store.test', 'admin@store.test')).toBeNull();
  });

  it('a deleted default customer: the cart starts as Guest and the sale is sent without a customer', async () => {
    saveDefaultCustomer(localStorage, 'https://store.test', { id: 'ada', name: 'Ada Lovelace', email: 'ada@example.com' });
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent: [
      { ...savedSale(), syncStatus: 'applied', warnings: [{ code: 'customer_ignored', customerId: 'ada' }] },
    ] });
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{
      id: 'shirt', title: 'Shirt', status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE',
        prices: [{ amount: 12, currency_code: 'eur' }] }],
    }] }));
    await mount();
    expect(screen.getByRole('button', { name: 'Customer: Guest' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Customer: Ada Lovelace' })).toBeNull();
    expect(loadDefaultCustomer(localStorage, 'https://store.test')).toBeNull();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
    const record = vi.mocked(useOutboxContext().record);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0].customer).toBeNull();
  });

  it('a sale on the default customer sends it without its email, and the receipt email still prefills it', async () => {
    saveDefaultCustomer(localStorage, 'https://store.test', { id: 'ada', name: 'Ada Lovelace', email: 'ada@example.com' });
    try {
      vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent: [] });
      vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{
        id: 'shirt', title: 'Shirt', status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE',
          prices: [{ amount: 12, currency_code: 'eur' }] }],
      }] }));
      await mount();
      fireEvent.click(screen.getByTestId('product-tile-Shirt'));
      await payByCard();
      const record = vi.mocked(useOutboxContext().record);
      expect(record).toHaveBeenCalledTimes(1);
      const sent = record.mock.calls[0][0].customer;
      expect(sent).toMatchObject({ id: 'ada', name: 'Ada Lovelace' });
      expect(sent).not.toHaveProperty('email');
      fireEvent.click(screen.getByTestId('receipt-email-open'));
      expect((screen.getByLabelText('Email Address') as HTMLInputElement).value).toBe('ada@example.com');
    } finally {
      saveDefaultCustomer(localStorage, 'https://store.test', null);
    }
  });

  describe('paid screen receipt email', () => {
    beforeEach(async () => {
      const outbox = { ...useOutboxContext(), orders: { findOne: (id: string) => ({
        exec: async () => useOutboxContext().recent.find(order => order.id === id),
      }) } as never };
      vi.mocked(useOutboxContext).mockReturnValue(outbox);
      vi.mocked(outbox.record).mockImplementationOnce(async order => {
        vi.mocked(useOutboxContext).mockReturnValue({ ...outbox, recent: [
          { ...order, serverRefs: { orderId: 'order_current', totalMinor: 1200 } },
        ] });
      });
      vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{
        id: 'shirt', title: 'Shirt', status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE',
          prices: [{ amount: 12, currency_code: 'eur' }] }],
      }] }));
      vi.spyOn(receiptEmail, 'emailReceipt').mockResolvedValue(undefined);
      await mount();
      fireEvent.click(screen.getByTestId('product-tile-Shirt'));
      await payByCard();
    });
    afterEach(() => {
      vi.mocked(receiptEmail.emailReceipt).mockRestore();
      vi.useRealTimers();
    });

    it('shows Email sent for the toast duration with no sent line after a direct send', async () => {
      vi.useFakeTimers();
      const saleId = useOutboxContext().recent[0].id;
      await act(async () => { enqueueReceiptEmail(localStorage, 'https://store.test', saleId, 'older@example.com', Date.now(), true); });
      expect(screen.getByTestId('receipt-email-queued')).toBeTruthy();
      fireEvent.click(screen.getByTestId('receipt-email-open'));
      fireEvent.change(screen.getByTestId('receipt-email-field'), { target: { value: 'buyer@example.com' } });
      await act(async () => { fireEvent.click(screen.getByTestId('receipt-email-send')); });
      expect(screen.getByTestId('email-sent-toast').textContent).toBe('Email sent');
      expect(screen.queryByTestId('receipt-email-queued')).toBeNull();
      expect(screen.queryByTestId('receipt-email-sent')).toBeNull();
      act(() => { vi.advanceTimersByTime(1_000); });
      fireEvent.click(screen.getByTestId('receipt-email-open'));
      expect(screen.queryByTestId('email-sent-toast')).toBeNull();
      fireEvent.change(screen.getByTestId('receipt-email-field'), { target: { value: 'buyer@example.com' } });
      await act(async () => { fireEvent.click(screen.getByTestId('receipt-email-send')); });
      expect(screen.getByTestId('email-sent-toast').textContent).toBe('Email sent');
      act(() => { vi.advanceTimersByTime(SALE_DONE_TOAST_MS - 1); });
      expect(screen.getByTestId('email-sent-toast')).toBeTruthy();
      act(() => { vi.advanceTimersByTime(1); });
      expect(screen.queryByTestId('email-sent-toast')).toBeNull();
      expect(screen.queryByTestId('receipt-email-sent')).toBeNull();
      expect(screen.queryByTestId('receipt-email-queued')).toBeNull();
    });

    it('New sale clears the toast and the next paid sale has none', async () => {
      fireEvent.click(screen.getByTestId('receipt-email-open'));
      fireEvent.change(screen.getByTestId('receipt-email-field'), { target: { value: 'buyer@example.com' } });
      fireEvent.click(screen.getByTestId('receipt-email-send'));
      expect(await screen.findByTestId('email-sent-toast')).toBeTruthy();
      fireEvent.click(screen.getByTestId('paid-new-sale'));
      expect(screen.queryByTestId('email-sent-toast')).toBeNull();
      fireEvent.click(screen.getByTestId('product-tile-Shirt'));
      await payByCard();
      expect(screen.getByTestId('paid-new-sale')).toBeTruthy();
      expect(screen.queryByTestId('email-sent-toast')).toBeNull();
    });

    describe('Send when online on an offline paid sale', () => {
      beforeEach(() => {
        vi.useFakeTimers();
        Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => false });
        act(() => { window.dispatchEvent(new Event('offline')); });
        fireEvent.click(screen.getByTestId('receipt-email-open'));
        fireEvent.change(screen.getByTestId('receipt-email-field'), { target: { value: 'buyer@example.com' } });
        fireEvent.click(screen.getByText('Send when online'));
      });
      afterEach(() => { Reflect.deleteProperty(window.navigator, 'onLine'); });

      it('shows both toast lines for the toast duration and keeps the queued footer', () => {
        const toast = within(screen.getByTestId('email-queued-toast'));
        expect(toast.getByText('Receipt email queued')).toBeTruthy();
        expect(toast.getByText('It will send as soon as this device can reach your store.')).toBeTruthy();
        const footer = 'Receipt to buyer@example.com is queued and sent when the till is online.';
        expect(screen.getByTestId('receipt-email-queued').textContent).toBe(footer);
        act(() => { vi.advanceTimersByTime(SALE_DONE_TOAST_MS - 1); });
        expect(screen.getByTestId('email-queued-toast')).toBeTruthy();
        act(() => { vi.advanceTimersByTime(1); });
        expect(screen.queryByTestId('email-queued-toast')).toBeNull();
        expect(screen.getByTestId('receipt-email-queued').textContent).toBe(footer);
      });

      it('clears the toast on reopen, shows it again on Send and clears it on New sale', () => {
        expect(screen.getByTestId('email-queued-toast')).toBeTruthy();
        fireEvent.click(screen.getByTestId('receipt-email-open'));
        expect(screen.queryByTestId('email-queued-toast')).toBeNull();
        fireEvent.change(screen.getByTestId('receipt-email-field'), { target: { value: 'buyer@example.com' } });
        fireEvent.click(screen.getByTestId('receipt-email-send'));
        expect(screen.getByTestId('email-queued-toast')).toBeTruthy();
        fireEvent.click(screen.getByTestId('paid-new-sale'));
        expect(screen.queryByTestId('email-queued-toast')).toBeNull();
      });

      it('shows only the footer when mounting with a previously queued receipt', async () => {
        const paidSale = vi.mocked(useSale).mock.results.at(-1)!.value;
        cleanup();
        vi.mocked(useSale).mockReturnValue(paidSale);
        try {
          await mount();
          expect(screen.getByTestId('receipt-email-queued').textContent).toContain('Receipt to buyer@example.com is queued');
          expect(screen.queryByTestId('email-queued-toast')).toBeNull();
        } finally { vi.mocked(useSale).mockReset(); }
      });

      it('replaces the queued toast with a sent footer and no sent toast on delivery', async () => {
        expect(screen.getByTestId('email-queued-toast')).toBeTruthy();
        Reflect.deleteProperty(window.navigator, 'onLine');
        await act(async () => { window.dispatchEvent(new Event('online')); });
        expect(screen.queryByTestId('email-queued-toast')).toBeNull();
        expect(screen.getByTestId('receipt-email-sent').textContent).toBe('Receipt sent to buyer@example.com.');
        expect(screen.queryByTestId('email-sent-toast')).toBeNull();
      });
    });

    it('shows the queued toast after a retryable failure while online', async () => {
      vi.useFakeTimers();
      vi.mocked(receiptEmail.emailReceipt).mockRejectedValueOnce(new CustomerServiceError('network', 'offline'));
      fireEvent.click(screen.getByTestId('receipt-email-open'));
      fireEvent.change(screen.getByTestId('receipt-email-field'), { target: { value: 'buyer@example.com' } });
      await act(async () => { fireEvent.click(screen.getByTestId('receipt-email-send')); });
      expect(receiptEmail.emailReceipt).toHaveBeenCalledOnce();
      const toast = within(screen.getByTestId('email-queued-toast'));
      expect(toast.getByText('Receipt email queued')).toBeTruthy();
      expect(toast.getByText('It will send as soon as this device can reach your store.')).toBeTruthy();
      expect(screen.queryByTestId('email-sent-toast')).toBeNull();
    });

    it("a drain that sends another sale's queued receipt shows nothing on this sale", async () => {
      const other = { ...savedSale(), id: 'other-sale', serverRefs: { orderId: 'order_other', totalMinor: 1200 } };
      const outbox = useOutboxContext();
      vi.mocked(useOutboxContext).mockReturnValue({ ...outbox, recent: [...outbox.recent, other] });
      await act(async () => { enqueueReceiptEmail(localStorage, 'https://store.test', other.id, 'other@example.com', Date.now()); });
      expect(receiptEmail.emailReceipt).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'order_other', 'other@example.com', { clientEmailId: undefined });
      expect(screen.queryByTestId('email-sent-toast')).toBeNull();
      expect(screen.queryByTestId('receipt-email-sent')).toBeNull();
      expect(screen.queryByTestId('receipt-email-queued')).toBeNull();
    });

    it("the drain replaces this sale's queued line with its sent line and no toast", async () => {
      const online = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
      try {
        act(() => { window.dispatchEvent(new Event('offline')); });
        fireEvent.click(screen.getByTestId('receipt-email-open'));
        fireEvent.change(screen.getByTestId('receipt-email-field'), { target: { value: 'buyer@example.com' } });
        fireEvent.click(screen.getByTestId('receipt-email-send'));
        expect(screen.getByTestId('receipt-email-queued').textContent).toContain('Receipt to buyer@example.com is queued');
        expect(screen.queryByTestId('email-sent-toast')).toBeNull();
      } finally {
        online.mockRestore();
      }
      await act(async () => { window.dispatchEvent(new Event('online')); });
      expect(receiptEmail.emailReceipt).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'order_current', 'buyer@example.com', { clientEmailId: expect.any(String) });
      expect(screen.getByTestId('receipt-email-sent').textContent).toBe('Receipt sent to buyer@example.com.');
      expect(screen.queryByTestId('receipt-email-queued')).toBeNull();
      expect(screen.queryByTestId('email-sent-toast')).toBeNull();
    });
  });

  it('clearing the default never rewrites an open sale', async () => {
    saveDefaultCustomer(localStorage, 'https://store.test', { id: 'ada', name: 'Ada Lovelace', email: 'ada@example.com' });
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent: [] });
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{
      id: 'shirt', title: 'Shirt', status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE',
        prices: [{ amount: 12, currency_code: 'eur' }] }],
    }] }));
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    expect(screen.getByRole('button', { name: 'Customer: Ada Lovelace' })).toBeTruthy();
    act(() => {
      forgetDeletedDefaultCustomer(localStorage, 'https://store.test', [{ code: 'customer_ignored', customerId: 'ada' }]);
    });
    expect(loadDefaultCustomer(localStorage, 'https://store.test')).toBeNull();
    expect(screen.getByRole('button', { name: 'Customer: Ada Lovelace' })).toBeTruthy();
  });

  it('shows a stopped product pull above the sales line', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({
      pullNotice: { code: 'unauthorized', since: 0, fixedBy: 'till' },
    }));
    await mount();
    const notice = screen.getByText("Products aren't updating: this till needs to sign in to the online store again.");
    const sales = screen.getByText('Sales are up to date.');
    expect(notice.compareDocumentPosition(sales) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('names the Medusa POS plugin when sales are not reaching the store (#129)', async () => {
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(),
      state: { pending: 1, sending: false, backendMissing: { since: 0 } },
    });
    await mount();
    expect(screen.getByText(/couldn't find the Medusa POS plugin on the online store/)).toBeTruthy();
  });

  it('names the Medusa POS plugin when the product pull reports missing_plugin (#129)', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({
      pullNotice: { code: 'missing_plugin', since: 0, fixedBy: 'store' },
    }));
    await mount();
    expect(screen.getByText("Products aren't updating: the online store is missing the Medusa POS plugin.")).toBeTruthy();
  });

  it('keeps search focusable and editable with the authRequired strip in the title slot, the frame and Sign out live', async () => {
    const { SignInAgain } = await import('../components/sign-in-again');
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), state: { pending: 1, sending: false, authRequired: true } });
    await mountFramed();
    const setOptions = vi.fn<NonNullable<Parameters<typeof SignInAgain>[0]['header']>['setOptions']>();
    const banner = render(<SessionProvider><SignInAgain header={{ setOptions }} /></SessionProvider>);
    expect(banner.container.textContent).toBe('');
    render(<header>{setOptions.mock.lastCall![0].headerTitle!()}</header>);
    expect(screen.getByText('1 sale saved, waiting to send ·').closest('header')).toBeTruthy();
    const input = screen.getByRole('searchbox') as HTMLInputElement;
    expect(getComputedStyle(input).display).not.toBe('none');
    expect(getComputedStyle(input).visibility).toBe('visible');
    act(() => input.focus());
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: '123456' } });
    expect(input.value).toBe('123456');
    fireEvent.click(within(screen.getByTestId('nav-rail')).getByRole('button', { name: 'Orders' }));
    expect(router.push).toHaveBeenCalledWith('/orders');
    fireEvent.click(signOutButton());
    fireEvent.click(screen.getByTestId('switch-confirm-confirm'));
    expect(localStorage.getItem('medusapos.session')).toBeNull();
  });

  it('keeps the scan box usable with the refused strip in the header title', async () => {
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), state: { pending: 1, sending: false, refused: { status: 400, reason: 'protocol' } } });
    await mount();
    const setOptions = vi.fn<NonNullable<Parameters<typeof StoreRefused>[0]['header']>['setOptions']>();
    const banner = render(<StoreRefused header={{ setOptions }} />);
    expect(banner.container.textContent).toBe('');
    render(<header>{setOptions.mock.lastCall![0].headerTitle!()}</header>);
    expect(screen.getByText('1 sale not accepted ·').closest('header')).toBeTruthy();
    const input = screen.getByRole('searchbox') as HTMLInputElement;
    act(() => input.focus());
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: '123456' } });
    expect(input.value).toBe('123456');
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(getComputedStyle(screen.getByRole('heading', { name: 'Not accepted by the store' }).parentElement!).position).toBe('absolute');
    expect(setOptions.mock.lastCall![0].headerTitle).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: 'Later' }));
    expect(setOptions.mock.lastCall![0].headerTitle).toBeTypeOf('function');
  });

  it('shows only sign-in when both authRequired and refused are set', async () => {
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), state: { pending: 1, sending: false, authRequired: true, refused: { status: 400, reason: 'protocol' } } });
    await mount();
    render(<SessionProvider><OutboxStrip>{null}</OutboxStrip></SessionProvider>);
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Details' })).toBeNull();
  });

  it('uses the catalogue layout width for two to six columns with room for 160 px tiles', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: Array.from({ length: 6 }, (_, i) => ({
      id: `p${i}`, title: `Product ${i}`, status: 'published',
      variants: [{ id: `p${i}-v`, title: 'One size', prices: [{ amount: 1, currency_code: 'eur' }] }],
    })) }));
    await mount();
    const pane = screen.getByTestId('catalogue-search-row').parentElement!.parentElement as HTMLElement & {
      __reactLayoutHandler: (event: { nativeEvent: { layout: { width: number } } }) => void;
    };
    expect(screen.getByTestId('product-tile-Product 0').parentElement!.parentElement!.children).toHaveLength(2);
    // TallyUI 6.48.0 puts column breakpoints at 8 + n * 168.
    for (const [width, columns] of [[300, 2], [511, 2], [512, 3], [679, 3], [680, 4], [847, 4], [848, 5], [1015, 5], [1016, 6], [1600, 6], [400, 2]]) {
      act(() => pane.__reactLayoutHandler({ nativeEvent: { layout: { width } } }));
      const cell = screen.getByTestId('product-tile-Product 0').parentElement!;
      expect(cell.parentElement!.children).toHaveLength(columns);
      expect(parseFloat(cell.style.width)).toBeCloseTo(100 / columns);
    }
  });
  it('keeps cached sellable products sorted while offline and adds selections to the cart', async () => {
    const product = (id: string, title: string, status = 'published') => ({
      id, title, status, variants: [{ id: `${id}-one`, title: 'One size', sku: id,
        prices: [{ amount: 12.5, currency_code: 'eur' }] }],
    });
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({
      // SKU "zebra": Enter looks a code up only from the till's minimum scan length (3 by default, ADR 0016).
      products: [product('zebra', 'Zebra'), product('draft', 'Draft', 'draft'), product('a', 'Apple')],
      state: 'offline', error: 'Failed to fetch',
    }));
    await mount();
    expect(screen.getByText('Offline · cached catalogue · 2 products')).toBeTruthy();
    expect(screen.getAllByRole('button').map((button) => button.getAttribute('data-testid')?.startsWith('product-tile-')
      ? within(button).getByText(/^(Apple|Zebra)$/).textContent : ['user-menu', 'view-toggle-table', 'product-settings-button', 'catalogue-sync', 'cart-settings-button', 'cart-add-menu', 'customer-chip'].includes(button.dataset.testid ?? '') ? button.getAttribute('aria-label') : button.textContent))
      .toEqual(['Offline', 'Register ›', 'Account: admin@store.test', 'Switch to table view', 'Product settings', 'In Stock', 'Apple', 'Zebra', 'Sync products', 'Customer: Guest', 'Add to cart', 'Cart settings']);
    expect(screen.queryByTestId('cart-checkout')).toBeNull(); // the empty cart draws no foot (TallyUI 3.19.0)
    expect(screen.queryByText('Sales are up to date.')).toBeNull();
    expect(screen.getByTestId('sync-status-quiet')).toBeTruthy();
    fireEvent.click(screen.getByTestId('product-tile-Apple'));
    expect(cartLineCells('Apple')).toEqual(['1', 'Apple', '€12.50', '€12.50']);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zebra' } });
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' });
    for (const name of ['Zebra', 'Apple']) {
      expect(cartLineCells(name)).toEqual(['1', name, '€12.50', '€12.50']);
    }
  });

  const toastProducts = [['zebra', 'Zebra'], ['a', 'Apple']].map(([id, title]) => ({ id, title, status: 'published',
    variants: [{ id: `${id}-one`, title: 'One size', sku: id, prices: [{ amount: 12.5, currency_code: 'eur' }] }] }));

  it('a code typed in the search box and entered shows the Added to cart toast, a tile tap shows {name} added to cart (H14)', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: toastProducts }));
    await mount();
    vi.useFakeTimers();
    try {
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zebra' } });
      fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' });
      expect(cartLineCells('Zebra')).toEqual(['1', 'Zebra', '€12.50', '€12.50']);
      expect(screen.getByTestId('scan-toast').textContent).toContain('Added to cart');
      expect(screen.getByTestId('scan-toast').textContent).toContain('Zebra');
      act(() => { vi.advanceTimersByTime(SCAN_ADDED_TOAST_MS); });
      expect(screen.queryByTestId('scan-toast')).toBeNull();
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'app' } });
      fireEvent.click(screen.getByTestId('product-tile-Apple'));
      expect(cartLineCells('Apple')).toEqual(['1', 'Apple', '€12.50', '€12.50']);
      expect(screen.getByTestId('scan-toast').textContent).toContain('Apple added to cart');
      expect(screen.getByTestId('scan-toast').textContent).not.toContain('Added to cart');
      cleanup();
    } finally { vi.useRealTimers(); }
  });

  it('counts tile adds in one toast until 4000 ms after the last tap', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: toastProducts }));
    await mount();
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByTestId('product-tile-Zebra'));
      const toast = screen.getByTestId('scan-toast');
      expect(toast.textContent).toBe('Zebra added to cart');
      act(() => { vi.advanceTimersByTime(1_000); });
      fireEvent.click(screen.getByTestId('product-tile-Apple'));
      expect(screen.getByTestId('scan-toast')).toBe(toast);
      expect(toast.textContent).toBe('2 items added to cart');
      act(() => { vi.advanceTimersByTime(ADDED_TO_CART_TOAST_MS - 1); });
      expect(screen.getByTestId('scan-toast')).toBe(toast);
      act(() => { vi.advanceTimersByTime(1); });
      expect(screen.queryByTestId('scan-toast')).toBeNull();
      fireEvent.click(screen.getByTestId('product-tile-Zebra'));
      expect(screen.getByTestId('scan-toast').textContent).toBe('Zebra added to cart');
      cleanup();
    } finally { vi.useRealTimers(); }
  });

  it('publishes the sellable catalogue for the session\'s store to the Products area, and withdraws it on unmount', async () => {
    const product = (id: string, title: string, status = 'published') => ({ id, title, status,
      variants: [{ id: `${id}-one`, title: 'One size', sku: id, prices: [{ amount: 12.5, currency_code: 'eur' }] }] });
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({
      products: [product('zebra', 'Zebra'), product('draft', 'Draft', 'draft'), product('a', 'Apple')],
    }));
    let seen: ReturnType<typeof useCatalogueSnapshot> | undefined;
    const Probe = () => { seen = useCatalogueSnapshot(); return null; };
    await mount();
    render(<Probe />);
    expect(seen).toMatchObject({ owner: 'sale', baseUrl: 'https://store.test', currency: 'EUR', status: 'ready' });
    expect((seen!.products as { id: string }[]).map(({ id }) => id)).toEqual(['a', 'zebra']);
    cleanup();
    render(<Probe />);
    expect(seen).toBeNull();
  });

  it('publishes its sync and Clear and Refresh with the catalogue, for the Products area\'s sync arrow', async () => {
    const syncNow = vi.fn();
    const clearAndRefresh = vi.fn();
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ syncNow, clearAndRefresh }));
    let seen: ReturnType<typeof useCatalogueSnapshot> | undefined;
    const Probe = () => { seen = useCatalogueSnapshot(); return null; };
    await mount();
    render(<Probe />);
    expect(seen?.sync).toBe(syncNow);
    act(() => seen!.clearAndRefresh!());
    expect(clearAndRefresh).toHaveBeenCalledTimes(1);
  });

  it('starts a fresh till with In Stock lit and shows sold-out products when turned off', async () => {
    localStorage.removeItem('medusapos.sale-in-stock.https://store.test');
    const products = [
      { id: 'apple', title: 'Apple', status: 'published', variants: [{ id: 'apple-one', title: 'One size',
        manage_inventory: true, inventory_quantity: 5, prices: [{ amount: 12.5, currency_code: 'eur' }] }] },
      { id: 'zebra', title: 'Zebra', status: 'published', variants: [{ id: 'zebra-one', title: 'One size',
        manage_inventory: true, inventory_quantity: 0, prices: [{ amount: 12.5, currency_code: 'eur' }] }] },
    ];
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products }));
    await mount();
    const chip = screen.getByRole('button', { name: 'In Stock', pressed: true });
    expect(screen.getByTestId('product-tile-Apple')).toBeTruthy();
    expect(screen.queryByTestId('product-tile-Zebra')).toBeNull();
    fireEvent.click(chip);
    expect(screen.getByRole('button', { name: 'In Stock', pressed: false })).toBeTruthy();
    expect(screen.getByTestId('product-tile-Apple')).toBeTruthy();
    expect(within(screen.getByTestId('product-tile-Zebra')).getByText('Out of Stock')).toBeTruthy();
  });

  describe('kept In Stock choice', () => {
    const key = 'medusapos.sale-in-stock.https://store.test';
    beforeEach(() => {
      vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [
        { id: 'apple', title: 'Apple', status: 'published', variants: [{ id: 'apple-one', title: 'One size',
          manage_inventory: true, inventory_quantity: 5, prices: [{ amount: 12.5, currency_code: 'eur' }] }] },
        { id: 'zebra', title: 'Zebra', status: 'published', variants: [{ id: 'zebra-one', title: 'One size',
          manage_inventory: true, inventory_quantity: 0, prices: [{ amount: 12.5, currency_code: 'eur' }] }] },
      ] }));
    });

    it("keeps In Stock across a remount for the same store, and never takes another store's", async () => {
      const other = 'medusapos.sale-in-stock.https://other.test';
      localStorage.setItem(other, 'true');
      await mount();
      const chip = screen.getByRole('button', { name: 'In Stock', pressed: false });
      expect(screen.getByTestId('product-tile-Zebra')).toBeTruthy();
      fireEvent.click(chip);
      cleanup();
      await mount();
      expect(screen.getByRole('button', { name: 'In Stock', pressed: true })).toBeTruthy();
      expect(screen.queryByTestId('product-tile-Zebra')).toBeNull();
      expect(localStorage.getItem(other)).toBe('true');
      expect(localStorage.getItem(key)).toBe('true');
    });

    it('Clear and Refresh turns In Stock back on, and it stays on after a remount', async () => {
      localStorage.setItem(key, 'false');
      await mount();
      expect(screen.getByRole('button', { name: 'In Stock', pressed: false })).toBeTruthy();
      fireEvent.contextMenu(screen.getByTestId('catalogue-sync'));
      fireEvent.click(screen.getByTestId('catalogue-clear-refresh'));
      expect(screen.getByRole('button', { name: 'In Stock', pressed: true })).toBeTruthy();
      cleanup();
      await mount();
      expect(screen.getByRole('button', { name: 'In Stock', pressed: true })).toBeTruthy();
    });

    it("Product settings' show out of stock is the same kept choice", async () => {
      localStorage.setItem(key, 'true');
      await mount();
      fireEvent.click(screen.getByTestId('product-settings-button'));
      fireEvent.click(screen.getByRole('switch', { name: 'Show out-of-stock products', checked: false }));
      cleanup();
      await mount();
      expect(screen.getByRole('button', { name: 'In Stock', pressed: false })).toBeTruthy();
    });
  });

  it.each([
    [undefined, 'Up to date · 0 products'],
    [{ count: 0, stale: false }, 'Up to date · 0 products'],
    [{ count: 1, stale: false }, 'Up to date · 0 products · 1 not sold in this channel'],
    [{ count: 1200, stale: true }, 'Up to date · 0 products · 1,200 not sold in this channel (last check failed)'],
  ])('shows the unlisted count %j on the status line', async (unlisted, text) => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ unlisted }));
    await mount();
    expect(screen.getByText(text)).toBeTruthy();
  });

  it.each([
    [0, 'Up to date · 0 products'],
    [1, 'Up to date · 1 product'],
    [2, 'Up to date · 2 products'],
    [1234, 'Up to date · 1,234 products'],
  ])('with %i sellable products the status line reads %j', async (count, text) => {
    const products = Array.from({ length: count }, (_, i) => ({ id: `p${i}`, title: `Product ${i}`, status: 'published',
      variants: [{ id: `p${i}-v`, title: 'One size', sku: `p${i}`, prices: [{ amount: 1, currency_code: 'eur' }] }] }));
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products }));
    await mount();
    expect(screen.getByText(text)).toBeTruthy();
  });

  it('the status line does not name the store', async () => {
    await mount();
    expect(await screen.findByText('Up to date · 0 products')).toBeTruthy();
    expect(screen.queryByText(/Test shop ·/)).toBeNull();
  });
  it('says a held unsupported settings result applies after the sale, not "Offline"', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
      variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] }] }));
    const view = await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    vi.mocked(useStoreSettings).mockReturnValue({ state: 'unsupported' });
    await act(async () => { view.rerender(<SessionProvider><ProductsScreen /></SessionProvider>); });
    expect(screen.getByText('Store settings changed; this applies after the current sale')).toBeTruthy();
    expect(screen.queryByText('Offline')).toBeNull();
    expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
  });

  it('shows exactly the three default quick-discount keys in order on the line price keypad', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
      variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] }] }));
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    fireEvent.click(within(cartLine('Shirt')).getByTestId('price-popover-trigger'));
    expect(screen.getAllByTestId(/^price-discount-/).map((key) => key.textContent)).toEqual(['−5%', '−10%', '−15%']);
  });

  it('applies the −10% quick discount: €10.80, with the €12.00 regular price struck through', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
      variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] }] }));
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    fireEvent.click(within(cartLine('Shirt')).getByTestId('price-popover-trigger'));
    fireEvent.click(screen.getByRole('button', { name: 'Discount (10%)' }));
    fireEvent.click(screen.getByTestId('price-popover-done'));
    expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00€10.80', '€10.80']);
    expect(within(cartLine('Shirt')).getByLabelText('Regular price €12.00')).toBeTruthy();
  });

  describe('the cart line keypads', () => {
    beforeEach(async () => {
      vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
        variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] }] }));
      await mount();
      fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    });

    it('a typed price is written when the price keypad closes by a tap outside', async () => {
      fireEvent.click(within(cartLine('Shirt')).getByTestId('price-popover-trigger'));
      expect(screen.queryByTestId('price-popover-apply')).toBeNull();
      expect(screen.queryByTestId('price-popover-cancel')).toBeNull();
      for (const key of ['9', 'decimal', '0', '0']) fireEvent.click(screen.getByTestId(`price-popover-keypad-key-${key}`));
      fireEvent.click(screen.getByTestId('price-popover-overlay'));
      expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00€9.00', '€9.00']);
      await waitFor(() => expect(screen.queryByTestId('price-popover')).toBeNull());
    });

    it('Escape closes the price keypad without writing', async () => {
      fireEvent.click(within(cartLine('Shirt')).getByTestId('price-popover-trigger'));
      fireEvent.click(screen.getByTestId('price-popover-keypad-key-9'));
      fireEvent.keyDown(screen.getByTestId('price-popover'), { key: 'Escape' });
      await waitFor(() => expect(screen.queryByTestId('price-popover')).toBeNull());
      expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
    });

    it('Done writes a typed price', () => {
      fireEvent.click(within(cartLine('Shirt')).getByTestId('price-popover-trigger'));
      fireEvent.click(screen.getByTestId('price-popover-keypad-key-9'));
      fireEvent.click(screen.getByTestId('price-popover-done'));
      expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00€9.00', '€9.00']);
    });

    it("the quantity keypad's steppers write at once, and − at 1 is Remove", () => {
      fireEvent.click(screen.getByRole('button', { name: 'Edit quantity of Shirt' }));
      fireEvent.click(screen.getByTestId('quantity-popover-step-up'));
      expect(cartLineCells('Shirt')[0]).toBe('2');
      expect(screen.getByTestId('quantity-popover')).toBeTruthy();
      fireEvent.click(screen.getByTestId('quantity-popover-step-down'));
      expect(cartLineCells('Shirt')[0]).toBe('1');
      expect(screen.queryByTestId('quantity-popover-step-down')).toBeNull();
      fireEvent.click(screen.getByTestId('quantity-popover-remove'));
      expect(screen.queryByRole('button', { name: 'Edit quantity of Shirt' })).toBeNull();
    });
  });

  it('shows the outbox status, puts the attention count on the frame\'s Orders and pushes Orders without replacing the route', async () => {
    const order = savedSale();
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(),
      state: { pending: 2, sending: true }, recent: [order, { ...order, id: 'rejected', syncStatus: 'rejected' },
        { ...order, id: 'warned', syncStatus: 'applied', warnings: [{ code: 'total_mismatch', serverMinor: 1000, expectedMinor: 1200 }] }],
    });
    await mountFramed();
    expect(screen.getByLabelText('2 sales waiting to sync').textContent).toBe('2 sales waiting to sync');
    expect(screen.getByText('Sending…')).toBeTruthy();
    expect(screen.getByTestId('nav-item-orders-badge').textContent).toBe('2');
    fireEvent.click(screen.getByTestId('nav-item-orders'));
    expect(router.push).toHaveBeenCalledExactlyOnceWith('/orders');
    expect(router.replace).not.toHaveBeenCalled();
  });

  it.each([false, true])('counts an outstanding refusal once on the Orders badge (also recent: %s)', async (alsoRecent) => {
    const refused = { ...savedSale(), syncStatus: 'rejected' as const };
    vi.mocked(useOutstandingSales).mockReturnValue([refused]);
    if (alsoRecent) vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent: [{ ...refused }] });
    await mountFramed();
    expect(screen.getByTestId('nav-item-orders-badge').textContent).toBe('1');
  });

  it('counts a stuck pending sale on the frame\'s Orders badge with nothing refused', async () => {
    const order = { ...savedSale(), syncStatus: 'pending' as const };
    const firstFailedAt = new Date('2026-11-22T09:05:00').getTime();
    const entry = { commandId: order.commandId, since: firstFailedAt, firstFailedAt, reason: 'platform_error' };
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent: [order],
      state: { pending: 1, sending: false, stuck: { commandIds: [order.commandId], since: firstFailedAt, firstFailedAt,
        reason: 'platform_error', orders: [entry] } },
    });
    await mountFramed();
    expect(screen.getByTestId('nav-item-orders-badge').textContent).toBe('1');
  });

  it('the receipt prints the finalized order reference, not (draft) (TallyUI 3.0.2)', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{
      id: 'shirt', title: 'Shirt', status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE',
        prices: [{ amount: 12, currency_code: 'eur' }] }],
    }] }));
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
    const record = vi.mocked(useOutboxContext().record);
    expect(record).toHaveBeenCalledTimes(1);
    const [finalized] = record.mock.calls[0];
    expect(screen.getByTestId('receipt-order').textContent).toBe(`Order ${finalized.id.slice(-8)}`);
    expect(screen.queryByText(/\(draft\)/)).toBeNull();
    expect(screen.getByText(formatReceiptDate(finalized.createdAt)).textContent)
      .toBe(formatReceiptDate(finalized.createdAt));
  });

  it.each([undefined, 'Alex Shopkeeper'])('records the cashier email and shows the receipt with name %s', async (name) => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{
      id: 'shirt', title: 'Shirt', status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE',
        prices: [{ amount: 12, currency_code: 'eur' }] }],
    }] }));
    await mount(true, false, name);
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
    expect(useOutboxContext().record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      syncStatus: 'pending', totalMinor: 1500, cashierRef: 'admin@store.test',
    }));
    expect(screen.getByRole('button', { name: 'Print receipt' })).toBeTruthy();
    expect(screen.getByText(`Cashier: ${name ?? 'admin@store.test'}`)).toBeTruthy();
  });

  it('shows the full status line and sync arrow in the catalogue footer', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ unlisted: { count: 1, stale: false } }));
    await mount();
    const statusRow = within(screen.getByTestId('catalogue-footer')).getByTestId('catalogue-status-row');
    expect(statusRow.contains(screen.getByTestId('catalogue-sync'))).toBe(true);
    expect(screen.getByTestId('catalogue-search-row').contains(statusRow)).toBe(false);
    expect(statusRow.textContent).toBe('Up to date · 0 products · 1 not sold in this channel');
  });

  it('shows the matching count until the cashier clears the search', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: ['Apple', 'Zebra'].map((title) => ({
      id: title, title, status: 'published', variants: [{ id: `${title}-one`, title: 'One size', prices: [{ amount: 1, currency_code: 'eur' }] }],
    })) }));
    await mount();
    const search = screen.getByRole('searchbox');
    const statusRow = screen.getByTestId('catalogue-status-row');
    fireEvent.change(search, { target: { value: 'Apple' } });
    expect(statusRow.textContent).toBe('Up to date · 2 products · 1 matching');
    fireEvent.change(search, { target: { value: '' } });
    expect(statusRow.textContent).toBe('Up to date · 2 products');
  });

  it('drops the matching count when Clear and Refresh remounts the catalogue', async () => {
    await mount();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Apple' } });
    expect(screen.getByTestId('catalogue-status-row').textContent).toBe('Up to date · 0 products · 0 matching');
    fireEvent.contextMenu(screen.getByTestId('catalogue-sync'));
    fireEvent.click(screen.getByTestId('catalogue-clear-refresh'));
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('catalogue-status-row').textContent).toBe('Up to date · 0 products');
  });

  it('puts the sync arrow on the status row and the product settings at the end of the search row; a tap syncs', async () => {
    const syncNow = vi.fn();
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ syncNow }));
    await mount();
    const searchRow = screen.getByTestId('catalogue-search-row');
    const statusRow = screen.getByTestId('catalogue-status-row');
    const sync = screen.getByTestId('catalogue-sync');
    const settingsButton = screen.getByTestId('product-settings-button');
    expect(statusRow.contains(sync)).toBe(true);
    expect(searchRow.contains(sync)).toBe(false);
    expect(searchRow.contains(settingsButton)).toBe(true);
    expect(statusRow.contains(settingsButton)).toBe(false);
    // v2's order: the field, the view icon, then the sliders.
    expect(within(searchRow).getByTestId('view-toggle').compareDocumentPosition(settingsButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(sync);
    expect(syncNow).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('catalogue-clear-refresh')).toBeNull();
  });

  it('Clear and Refresh clears the cache, turns In Stock back on and empties the search', async () => {
    const clearAndRefresh = vi.fn();
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ clearAndRefresh, products: [
      { id: 'apple', title: 'Apple', status: 'published', variants: [{ id: 'apple-one', title: 'One size',
        manage_inventory: true, inventory_quantity: 5, prices: [{ amount: 12.5, currency_code: 'eur' }] }] },
    ] }));
    await mount();
    expect(screen.getByRole('button', { name: 'In Stock', pressed: false })).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zebra' } });
    expect(screen.queryByTestId('product-tile-Apple')).toBeNull();
    fireEvent.contextMenu(screen.getByTestId('catalogue-sync'));
    fireEvent.click(screen.getByTestId('catalogue-clear-refresh'));
    expect(clearAndRefresh).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'In Stock', pressed: true })).toBeTruthy();
    expect(localStorage.getItem('medusapos.sale-in-stock.https://store.test')).toBe('true');
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('product-tile-Apple')).toBeTruthy();
  });
});
describe('Product settings sheet', () => {
  const viewKey = 'medusapos.catalogue.https://store.test';
  const settingsKey = 'medusapos.product-settings.https://store.test';
  const click = (id: string) => fireEvent.click(screen.getByTestId(`product-settings-${id}`));
  const tiles = () => productTiles().map((tile) => tile.dataset.testid);
  const nameAsc = { field: 'name', dir: 'asc' };
  const sortText = () => screen.getByTestId('product-settings-sort-field').textContent;
  const selectedSorts = () => [sortText(), ...screen.getAllByTestId(/^product-settings-sort-(asc|desc)$/)
    .filter((button) => button.getAttribute('aria-pressed') === 'true').map((button) => button.dataset.testid)];
  const tileSize = () => screen.getByTestId('product-settings-tile-size-value').textContent;
  const products: Replicated['products'] = [
    { id: 'apple', title: 'Apple', status: 'published', categories: [{ id: 'fruit', name: 'Fruit' }],
      variants: [{ id: 'apple-one', title: 'One size', manage_inventory: true, inventory_quantity: 5,
        prices: [{ amount: 5, currency_code: 'eur' }] }] },
    { id: 'zebra', title: 'Zebra', status: 'published', categories: [{ id: 'fruit', name: 'Fruit' }],
      variants: [{ id: 'zebra-one', title: 'One size', manage_inventory: true, inventory_quantity: 0,
        prices: [{ amount: 20, currency_code: 'eur' }] }] },
  ];
  beforeEach(() => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products }));
  });

  it('in the table view, a one-variant row ends with "+", which adds one line', async () => {
    await mount();
    expect(screen.queryAllByTestId(/^product-row-add-/)).toHaveLength(0);
    fireEvent.click(screen.getByTestId('view-toggle-table'));
    const add = screen.getByTestId('product-row-add-apple');
    expect(add.getAttribute('aria-label')).toBe('Add to cart');
    fireEvent.click(add);
    const lines = screen.getAllByRole('button', { name: /^Edit quantity of / });
    expect(lines).toHaveLength(1);
    expect(lines[0].getAttribute('aria-label')).toContain('Apple');
    expect(lines[0].textContent).toBe('1');
  });

  it('renders View Mode, Sort Direction and Variations as attached toggle groups', async () => {
    await mount();
    click('button');
    for (const label of ['View Mode', 'Sort Direction', 'Variations']) {
      expect(toggleGroups).toContainEqual(expect.objectContaining({ 'aria-label': label, attached: true }));
    }
  });

  it('opens and closes the sheet, switches to Table and shares the catalogue controls and persistence', async () => {
    await mount();
    expect(screen.getByRole('button', { name: 'Product settings' })).toBe(screen.getByTestId('product-settings-button'));
    click('button');
    expect(within(screen.getByTestId('product-settings-sheet')).getByText('Product settings')).toBeTruthy();
    for (const option of screen.getAllByTestId(/^product-settings-(view|variations|sort-asc|sort-desc)/)) {
      expect(option.hasAttribute('aria-pressed')).toBe(true);
    }
    expect(sortText()).toBe('Name');
    expect(screen.getByTestId('product-settings-sort-asc').getAttribute('aria-pressed')).toBe('true');
    click('view-table');
    expect(screen.getByTestId('product-row-apple')).toBeTruthy();
    expect(tiles()).toEqual([]);
    expect(JSON.parse(localStorage.getItem(viewKey)!)).toEqual({ ...DEFAULT_CATALOGUE_VIEW_STATE, view: 'table', sort: nameAsc });
    click('close');
    expect(screen.queryByTestId('product-settings-sheet')).toBeNull();
    fireEvent.click(screen.getByTestId('product-table-sort-price'));
    fireEvent.click(screen.getByTestId('category-nav-fruit'));
    fireEvent.click(screen.getByTestId('view-toggle-grid'));
    click('button');
    expect(screen.getByTestId('product-settings-view-grid').getAttribute('aria-pressed')).toBe('true');
    expect(sortText()).toBe('Price');
    expect(JSON.parse(localStorage.getItem(viewKey)!)).toEqual({ ...DEFAULT_CATALOGUE_VIEW_STATE,
      categoryId: 'fruit', sort: { field: 'price', dir: 'asc' } });
  });

  it('closes from the title X, as Cart Settings does, without changing a setting', async () => {
    await mount();
    click('button');
    const sheet = within(screen.getByTestId('product-settings-sheet'));
    const close = sheet.getByTestId('product-settings-x');
    expect(close.getAttribute('aria-label')).toBe('Close');
    expect(close.parentElement).toBe(sheet.getByText('Product settings').parentElement);
    click('variations-popover');
    click('view-table');
    const viewBefore = localStorage.getItem(viewKey);
    const settingsBefore = localStorage.getItem(settingsKey);
    fireEvent.click(close);
    expect(screen.queryByTestId('product-settings-sheet')).toBeNull();
    expect(localStorage.getItem(viewKey)).toBe(viewBefore);
    expect(localStorage.getItem(settingsKey)).toBe(settingsBefore);
    click('button');
    expect(screen.getByTestId('product-settings-close')).toBeTruthy();
    expect(screen.getByTestId('product-settings-restore')).toBeTruthy();
  });

  it('keeps Show out-of-stock products and the In Stock chip inverse in both directions', async () => {
    await mount();
    click('button');
    expect(screen.getByRole('switch', { name: 'Show out-of-stock products', checked: true })).toBeTruthy();
    click('out-of-stock');
    expect(screen.getByRole('button', { name: 'In Stock', pressed: true })).toBeTruthy();
    expect(tiles()).toEqual(['product-tile-Apple']);
    click('close');
    fireEvent.click(screen.getByRole('button', { name: 'In Stock' }));
    click('button');
    expect(screen.getByRole('switch', { name: 'Show out-of-stock products', checked: true })).toBeTruthy();
    expect(tiles()).toEqual(['product-tile-Apple', 'product-tile-Zebra']);
    click('close');
    fireEvent.click(screen.getByRole('button', { name: 'In Stock' }));
    click('button');
    expect(screen.getByRole('switch', { name: 'Show out-of-stock products', checked: false })).toBeTruthy();
    click('out-of-stock');
    expect(screen.getByRole('button', { name: 'In Stock', pressed: false })).toBeTruthy();
  });

  it('sorts grid tiles by Price then Descending and defaults a direction-only selection to Name', async () => {
    await mount();
    click('button');
    click('sort-desc');
    expect(JSON.parse(localStorage.getItem(viewKey)!).sort).toEqual({ field: 'name', dir: 'desc' });
    click('restore');
    expect(screen.getByRole('switch', { name: 'Show out-of-stock products', checked: false })).toBeTruthy();
    click('out-of-stock');
    click('browse-chips');
    click('sort-field');
    click('sort-field-price');
    expect(tiles()).toEqual(['product-tile-Apple', 'product-tile-Zebra']);
    click('sort-desc');
    expect(tiles()).toEqual(['product-tile-Zebra', 'product-tile-Apple']);
    expect(JSON.parse(localStorage.getItem(viewKey)!).sort).toEqual({ field: 'price', dir: 'desc' });
  });

  it('saves Popover and tile size, then restores defaults while retaining the category', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('category-nav-fruit'));
    click('button');
    click('variations-popover');
    expect(JSON.parse(localStorage.getItem(settingsKey)!)).toEqual({ variations: 'popover', tileFields: DEFAULT_TILE_FIELDS, browse: 'chips', tableColumns: DEFAULT_CATALOGUE_TABLE_COLUMNS, filterBar: { hidden: [] } });
    expect(screen.getByTestId('product-settings-variations-popover').getAttribute('aria-pressed')).toBe('true');
    const thumb = screen.getByRole('slider');
    for (let press = 0; press < 3; press++) fireEvent.keyDown(thumb, { key: 'ArrowRight' });
    expect(JSON.parse(localStorage.getItem(viewKey)!).gridColumns).toBe(4);
    click('view-table');
    click('sort-field');
    click('sort-field-price');
    click('sort-desc');
    expect(screen.getByRole('switch', { name: 'Show out-of-stock products', checked: true })).toBeTruthy();
    click('restore');
    expect(JSON.parse(localStorage.getItem(viewKey)!)).toEqual({ ...DEFAULT_CATALOGUE_VIEW_STATE, categoryId: 'fruit', sort: nameAsc });
    expect(JSON.parse(localStorage.getItem(settingsKey)!)).toEqual({ variations: 'list', tileFields: DEFAULT_TILE_FIELDS, browse: 'tiles', tableColumns: DEFAULT_CATALOGUE_TABLE_COLUMNS, filterBar: { hidden: [] } });
    expect(screen.getByRole('switch', { name: 'Show out-of-stock products', checked: false })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'In Stock', pressed: true })).toBeTruthy();
    expect(thumb.getAttribute('aria-valuenow')).toBe('1');
    expect(tileSize()).toBe('Auto');
    for (const id of ['view-grid', 'variations-list']) {
      expect(screen.getByTestId(`product-settings-${id}`).getAttribute('aria-pressed')).toBe('true');
    }
    expect(sortText()).toBe('Name');
    expect(screen.getByTestId('product-settings-sort-desc').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('product-settings-sort-asc').getAttribute('aria-pressed')).toBe('true');
    expect(tiles()).toEqual(['product-tile-Apple']);
  });

  it('opens a fresh till on Name ascending, as v2 does', async () => {
    await mount();
    click('button');
    expect(selectedSorts()).toEqual(['Name', 'product-settings-sort-asc']);
    expect(tiles()).toEqual(['product-tile-Apple', 'product-tile-Zebra']);
    expect(localStorage.getItem(viewKey)).toBeNull();
  });

  it('opens a saved view with no sort on Name ascending without rewriting it on mount', async () => {
    localStorage.setItem(viewKey, JSON.stringify({ ...DEFAULT_CATALOGUE_VIEW_STATE, view: 'table' }));
    await mount();
    click('button');
    expect(selectedSorts()).toEqual(['Name', 'product-settings-sort-asc']);
    expect(JSON.parse(localStorage.getItem(viewKey)!)).toEqual({ ...DEFAULT_CATALOGUE_VIEW_STATE, view: 'table' });
  });

  it("resizes the catalogue table's columns (v2)", async () => {
    localStorage.setItem(viewKey, JSON.stringify({ ...DEFAULT_CATALOGUE_VIEW_STATE, view: 'table' }));
    localStorage.setItem(settingsKey, JSON.stringify({ tableColumns: { show: { sku: true } } }));
    await mount();
    expect(screen.getByTestId('product-table-resize-sku')).toBeTruthy();
  });

  it('loads a saved sort as saved', async () => {
    localStorage.setItem(viewKey, JSON.stringify({ ...DEFAULT_CATALOGUE_VIEW_STATE, sort: { field: 'price', dir: 'desc' } }));
    await mount();
    expect(tiles()).toEqual(['product-tile-Zebra', 'product-tile-Apple']);
    click('button');
    expect(selectedSorts()).toEqual(['Price', 'product-settings-sort-desc']);
  });

  it('lands the table header\'s third click back on Name ascending, never no sort', async () => {
    localStorage.setItem(viewKey, JSON.stringify({ ...DEFAULT_CATALOGUE_VIEW_STATE, view: 'table' }));
    await mount();
    fireEvent.click(screen.getByTestId('product-table-sort-name'));
    expect(JSON.parse(localStorage.getItem(viewKey)!).sort).toEqual({ field: 'name', dir: 'desc' });
    fireEvent.click(screen.getByTestId('product-table-sort-name'));
    expect(JSON.parse(localStorage.getItem(viewKey)!).sort).toEqual(nameAsc);
    click('button');
    expect(selectedSorts()).toEqual(['Name', 'product-settings-sort-asc']);
  });

  it('on a phone, loads a saved table view and offers View Mode, as v2 (P3)', async () => {
    setWindowWidth(360, 780);
    localStorage.setItem(viewKey, JSON.stringify({ ...DEFAULT_CATALOGUE_VIEW_STATE, view: 'table', gridColumns: 3, categoryId: 'fruit' }));
    localStorage.setItem(settingsKey, JSON.stringify({ variations: 'popover' }));
    await mount();
    expect(screen.getByTestId('product-row-apple')).toBeTruthy();
    expect(tiles()).toEqual([]);
    expect(screen.getByTestId('view-toggle')).toBeTruthy();
    click('button');
    expect(screen.getByText('View Mode')).toBeTruthy();
    expect(screen.getByTestId('product-settings-view-table').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('product-settings-columns')).toBeTruthy();
    expect(screen.getByRole('slider').getAttribute('aria-valuenow')).toBe('3');
    expect(tileSize()).toBe('3');
    expect(screen.getByTestId('product-settings-variations-popover').getAttribute('aria-pressed')).toBe('true');
    click('restore');
    expect(JSON.parse(localStorage.getItem(viewKey)!)).toEqual({ ...DEFAULT_CATALOGUE_VIEW_STATE, categoryId: 'fruit', sort: nameAsc });
    expect(tiles()).toEqual(['product-tile-Apple']);
  });

  it('on a phone the Grid/Table toggle switches to rows and the choice is kept (P3)', async () => {
    setWindowWidth(360, 780);
    await mount();
    fireEvent.click(screen.getByTestId('view-toggle-table'));
    expect(screen.getByTestId('product-row-apple')).toBeTruthy();
    expect(tiles()).toEqual([]);
    expect(JSON.parse(localStorage.getItem(viewKey)!).view).toBe('table');
  });

  it('moving the Tile Size slider stores the same gridColumns the buttons stored', async () => {
    await mount();
    click('button');
    const thumb = screen.getByRole('slider');
    expect(thumb.getAttribute('aria-valuenow')).toBe('1');
    expect(tileSize()).toBe('Auto');
    for (let press = 0; press < 3; press++) fireEvent.keyDown(thumb, { key: 'ArrowRight' });
    expect(JSON.parse(localStorage.getItem(viewKey)!).gridColumns).toBe(4);
    expect(tileSize()).toBe('4');
    fireEvent.keyDown(thumb, { key: 'End' });
    expect(JSON.parse(localStorage.getItem(viewKey)!).gridColumns).toBe(8);
    fireEvent.keyDown(thumb, { key: 'Home' });
    expect(JSON.parse(localStorage.getItem(viewKey)!).gridColumns).toBe('auto');
    expect(tileSize()).toBe('Auto');
  });

  it('opens the slider on a saved tile size', async () => {
    localStorage.setItem(viewKey, JSON.stringify({ ...DEFAULT_CATALOGUE_VIEW_STATE, gridColumns: 3 }));
    await mount();
    click('button');
    expect(screen.getByRole('slider').getAttribute('aria-valuenow')).toBe('3');
    expect(tileSize()).toBe('3');
  });

  it('Sort By is a select of the six fields that keeps the direction', async () => {
    await mount();
    click('button');
    click('sort-desc');
    click('sort-field');
    expect(screen.getAllByTestId(/^product-settings-sort-field-/).map((item) => item.textContent))
      .toEqual(['Name', 'SKU', 'Barcode', 'Price', 'Stock', 'Category']);
    click('sort-field-price');
    expect(JSON.parse(localStorage.getItem(viewKey)!).sort).toEqual({ field: 'price', dir: 'desc' });
    expect(sortText()).toBe('Price');
  });

  it('Browse by shows the Medusa category count on Categories', async () => {
    for (const [docs, count] of [
      [products, '1 category'],
      [[products[0], { ...products[1], categories: [{ id: 'drinks', name: 'Drinks' }] }], '2 categories'],
      [products.map((product) => ({ ...product, categories: [] })), 'No categories yet'],
    ] as const) {
      vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [...docs] }));
      await mount();
      click('button');
      expect(screen.getByTestId('product-settings-browse-tiles-count').textContent).toBe(count);
      expect(within(screen.getByTestId('product-settings-sheet')).queryAllByTestId(/tags|brands|shortcuts/)).toHaveLength(0);
      cleanup();
    }
  });

  it.each(['chips', 'tiles'])('disables Categories with no categories loaded and keeps the saved %s choice', async (browse) => {
    const saved = JSON.stringify({ browse });
    localStorage.setItem(settingsKey, saved);
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: products.map((product) => ({ ...product, categories: [] })) }));
    await mount();
    click('button');
    const row = screen.getByTestId('product-settings-browse-tiles');
    expect(row.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByTestId('product-settings-browse-chips').getAttribute('aria-disabled')).toBeNull();
    expect(row.getAttribute('aria-selected')).toBe(String(browse === 'tiles'));
    click('browse-tiles');
    expect(localStorage.getItem(settingsKey)).toBe(saved);
    expect(screen.getByTestId('product-settings-browse-tiles').getAttribute('aria-selected')).toBe(String(browse === 'tiles'));
  });

  it('allows selecting Categories with one category', async () => {
    await mount();
    click('button');
    expect(screen.getByTestId('product-settings-browse-tiles').getAttribute('aria-disabled')).toBeNull();
    click('browse-tiles');
    expect(screen.getByTestId('product-settings-browse-tiles').getAttribute('aria-selected')).toBe('true');
  });

  it('keeps Categories enabled with a blank count while products are syncing without categories', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({
      state: 'syncing', products: products.map((product) => ({ ...product, categories: [] })),
    }));
    await mount();
    click('button');
    expect(screen.getByTestId('product-settings-browse-tiles').getAttribute('aria-disabled')).toBeNull();
    expect(screen.getByTestId('product-settings-browse-tiles-count').textContent).toBe('');
  });

  it('puts each switch before its label', async () => {
    await mount();
    click('button');
    for (const id of ['out-of-stock', ...Object.keys(DEFAULT_TILE_FIELDS).map((field) => `tile-field-${field}`)]) {
      const control = screen.getByTestId(`product-settings-${id}`);
      expect(control.parentElement?.firstElementChild).toBe(control);
      expect(control.nextElementSibling?.id).toBe(`product-settings-${id}-label`);
    }
  });

  it('previews a new quick filter as the grid will show it: In Stock, then its Order by or the grid\'s own', async () => {
    const item = (title: string, stock: number, price: number, allow_backorder = false) => ({ id: title, title, status: 'published',
      variants: [{ id: `${title}-one`, title: 'One size', manage_inventory: true, allow_backorder, inventory_quantity: stock, prices: [{ amount: price, currency_code: 'eur' }] }] });
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({
      products: [item('Pear', 9, 2), item('Zebra', 0, 9), item('Apple', 5, 3), item('Fig', -1, 8, true), item('Mango', 2, 1)] }));
    localStorage.setItem('medusapos.sale-in-stock.https://store.test', 'true');
    localStorage.setItem(viewKey, JSON.stringify({ sort: { field: 'name', dir: 'desc' } }));
    localStorage.setItem('medusapos.saved-filter-buttons.https://store.test',
      JSON.stringify([{ id: 'one', name: 'By price', filters: {}, sort: { field: 'price', dir: 'asc' } }]));
    const preview = (start: string) => {
      click('button'); click('customise-filter-bar'); click('add-quick-filter'); fireEvent.click(screen.getByTestId(start));
      const names = Array.from(screen.getByTestId('add-quick-filter-matches').parentElement!.children).slice(1).map((line) => line.textContent);
      fireEvent.click(screen.getByTestId('add-quick-filter-cancel')); fireEvent.click(screen.getByTestId('filter-bar-close'));
      return names;
    };
    await mount();
    expect(preview('quick-filter-starter-low-stock')).toEqual(['Mango', 'Apple', 'Pear']);
    expect(preview('quick-filter-start-scratch')).toEqual(['Pear', 'Mango', 'Apple']);
    click('button'); click('out-of-stock'); click('close');
    expect(preview('quick-filter-starter-low-stock')).toEqual(['Fig', 'Zebra', 'Mango', 'Apple', 'Pear']);
    fireEvent.click(screen.getByTestId('saved-filter-0'));
    expect(tiles()[0]).toBe('product-tile-Mango');
    expect(preview('quick-filter-start-scratch')).toEqual(['Zebra', 'Pear', 'Mango', 'Fig', 'Apple']);
  });

  describe('a quick filter with an Order by', () => {
    const tap = () => fireEvent.click(screen.getByTestId('saved-filter-0'));
    const storedSort = () => JSON.parse(localStorage.getItem(viewKey)!).sort;
    beforeEach(() => {
      localStorage.setItem('medusapos.saved-filter-buttons.https://store.test',
        JSON.stringify([{ id: 'one', name: 'Fruit by price', filters: { categoryId: 'fruit' }, sort: { field: 'price', dir: 'desc' } }]));
    });

    it('re-orders the grid by price, high to low, and a second tap puts back Name ascending', async () => {
      await mount();
      expect(tiles()).toEqual(['product-tile-Apple', 'product-tile-Zebra']);
      tap();
      expect(tiles()).toEqual(['product-tile-Zebra', 'product-tile-Apple']);
      expect(storedSort()).toEqual({ field: 'price', dir: 'desc' });
      expect(screen.getByTestId('saved-filter-0').getAttribute('aria-pressed')).toBe('true');
      tap();
      expect(tiles()).toEqual(['product-tile-Apple', 'product-tile-Zebra']);
      expect(JSON.parse(localStorage.getItem(viewKey)!)).toMatchObject({ categoryId: null, sort: nameAsc });
      expect(screen.getByTestId('saved-filter-0').getAttribute('aria-pressed')).toBe('false');
    });

    it('turns on again, by its own sort, after the cashier changes the sort, and goes off to the sort before it', async () => {
      await mount();
      tap();
      click('button'); click('sort-field'); click('sort-field-name'); click('x');
      expect(storedSort()).toEqual({ field: 'name', dir: 'desc' });
      expect(screen.getByTestId('saved-filter-0').getAttribute('aria-pressed')).toBe('false');
      tap();
      expect(storedSort()).toEqual({ field: 'price', dir: 'desc' });
      expect(tiles()).toEqual(['product-tile-Zebra', 'product-tile-Apple']);
      expect(screen.getByTestId('saved-filter-0').getAttribute('aria-pressed')).toBe('true');
      tap();
      expect(JSON.parse(localStorage.getItem(viewKey)!)).toMatchObject({ categoryId: null, sort: nameAsc });
    });

    it('keeps the cashier\'s sort when a button with no Order by is tapped next', async () => {
      const veg = (id: string, title: string) => ({ id, title, status: 'published', categories: [{ id: 'veg', name: 'Veg' }],
        variants: [{ id: `${id}-one`, title: 'One size', prices: [{ amount: 3, currency_code: 'eur' }] }] });
      vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [...products, veg('carrot', 'Carrot'), veg('leek', 'Leek')] }));
      localStorage.setItem('medusapos.saved-filter-buttons.https://store.test', JSON.stringify([
        { id: 'one', name: 'Fruit by price', filters: { categoryId: 'fruit' }, sort: { field: 'price', dir: 'desc' } },
        { id: 'two', name: 'Veg', filters: { categoryId: 'veg' } }]));
      await mount();
      tap();
      click('button'); click('sort-field'); click('sort-field-name'); click('x');
      fireEvent.click(screen.getByTestId('saved-filter-1'));
      expect(JSON.parse(localStorage.getItem(viewKey)!)).toMatchObject({ categoryId: 'veg', sort: { field: 'name', dir: 'desc' } });
      expect(tiles()).toEqual(['product-tile-Leek', 'product-tile-Carrot']);
      expect(screen.getByTestId('saved-filter-1').getAttribute('aria-pressed')).toBe('true');
    });
  });

  describe('Tile Fields', () => {
    // Apple's tile, with a SKU so the SKU switch has something to show.
    const apple = () => within(screen.getByTestId('product-tile-Apple'));
    const field = (name: string) => screen.getByTestId(`product-settings-tile-field-${name}`);
    beforeEach(() => {
      vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [
        { id: 'apple', title: 'Apple', status: 'published', variants: [{ id: 'apple-one', title: 'One size', sku: 'APL-1',
          manage_inventory: true, inventory_quantity: 5, prices: [{ amount: 5, currency_code: 'eur' }] }] },
      ] }));
    });

    it('hides the price and shows the SKU on the grid tiles as the switches say, keeping the name', async () => {
      await mount();
      expect(apple().queryByText(/€/)).toBeTruthy();
      expect(apple().queryByText('SKU APL-1')).toBeNull();
      click('button');
      expect(screen.getByRole('switch', { name: 'Price', checked: true })).toBe(field('price'));
      click('tile-field-price');
      click('tile-field-sku');
      click('close');
      expect(apple().queryByText(/€/)).toBeNull();
      expect(apple().getByText('Apple')).toBeTruthy();
      expect(apple().getByText('SKU APL-1')).toBeTruthy();
      expect(JSON.parse(localStorage.getItem(settingsKey)!)).toEqual({ variations: 'list',
        tileFields: { ...DEFAULT_TILE_FIELDS, price: false, sku: true }, browse: 'chips', tableColumns: DEFAULT_CATALOGUE_TABLE_COLUMNS, filterBar: { hidden: [] } });
    });

    it('keeps the tile fields when Variations changes to Popover', async () => {
      await mount();
      click('button');
      click('tile-field-price');
      click('tile-field-sku');
      click('variations-popover');
      click('close');
      expect(apple().queryByText(/€/)).toBeNull();
      expect(apple().getByText('SKU APL-1')).toBeTruthy();
      expect(JSON.parse(localStorage.getItem(settingsKey)!)).toEqual({ variations: 'popover',
        tileFields: { ...DEFAULT_TILE_FIELDS, price: false, sku: true }, browse: 'chips', tableColumns: DEFAULT_CATALOGUE_TABLE_COLUMNS, filterBar: { hidden: [] } });
    });

    it("keeps the choice across a remount for the same store, and never takes another store's", async () => {
      localStorage.setItem('medusapos.product-settings.https://other.test', JSON.stringify({ tileFields: { price: false } }));
      await mount();
      expect(apple().queryByText(/€/)).toBeTruthy();
      click('button');
      click('tile-field-sku');
      cleanup();
      await mount();
      expect(apple().getByText('SKU APL-1')).toBeTruthy();
      expect(apple().queryByText(/€/)).toBeTruthy();
      click('button');
      expect(field('sku').getAttribute('aria-checked')).toBe('true');
      expect(JSON.parse(localStorage.getItem('medusapos.product-settings.https://other.test')!)).toEqual({ tileFields: { price: false } });
    });

    it('Restore Default Settings brings the price back and sets every switch to its default', async () => {
      await mount();
      click('button');
      for (const name of ['name', 'price', 'onSale', 'categories', 'sku', 'barcode', 'stock']) click(`tile-field-${name}`);
      expect(apple().queryByText(/€/)).toBeNull();
      click('restore');
      expect(apple().queryByText(/€/)).toBeTruthy();
      expect(apple().getByText('Apple')).toBeTruthy();
      for (const [name, on] of Object.entries(DEFAULT_TILE_FIELDS)) {
        expect(field(name).getAttribute('aria-checked')).toBe(String(on));
      }
      expect(JSON.parse(localStorage.getItem(settingsKey)!)).toEqual({ variations: 'list', tileFields: DEFAULT_TILE_FIELDS, browse: 'tiles', tableColumns: DEFAULT_CATALOGUE_TABLE_COLUMNS, filterBar: { hidden: [] } });
    });
  });

  describe('Browse by', () => {
    const browse = (choice: 'chips' | 'tiles') => screen.getByTestId(`product-settings-browse-${choice}`).getAttribute('aria-selected');

    it('starts on product tiles under the category chips, with All products selected', async () => {
      await mount();
      expect(screen.queryByTestId('category-tile-all')).toBeNull();
      expect(screen.getByTestId('category-nav-fruit')).toBeTruthy();
      expect(tiles()).toEqual(['product-tile-Apple', 'product-tile-Zebra']);
      click('button');
      expect(screen.getByTestId('product-settings-browse-chips-label').textContent).toBe('All products');
      expect(screen.getByTestId('product-settings-browse-tiles-label').textContent).toBe('Categories');
      expect([browse('chips'), browse('tiles')]).toEqual(['true', 'false']);
    });

    it('opens on category tiles with Categories, opens a category from its tile, and goes back with All products', async () => {
      await mount();
      click('button');
      click('browse-tiles');
      expect(browse('tiles')).toBe('true');
      click('close');
      expect(screen.getByTestId('category-tile-all')).toBeTruthy();
      expect(screen.getByTestId('category-tile-fruit')).toBeTruthy();
      expect(screen.queryByTestId('category-nav-fruit')).toBeNull();
      expect(tiles()).toEqual([]);
      fireEvent.click(screen.getByTestId('category-tile-fruit'));
      expect(tiles()).toEqual(['product-tile-Apple', 'product-tile-Zebra']);
      expect(screen.queryByTestId('category-tile-all')).toBeNull();
      click('button');
      click('browse-chips');
      click('close');
      expect(screen.getByTestId('category-nav-fruit')).toBeTruthy();
      expect(screen.queryByTestId('category-tile-all')).toBeNull();
      expect(JSON.parse(localStorage.getItem(settingsKey)!).browse).toBe('chips');
    });

    it('joins the category tally into the status line at the tiles (19b B3)', async () => {
      localStorage.setItem(settingsKey, JSON.stringify({ browse: 'tiles' }));
      await mount();
      const status = screen.getByTestId('catalogue-status-row').textContent;
      expect(status).toMatch(/^1 category · Up to date · 2 products/);
      expect(screen.getByTestId('catalogue-footer').textContent).toBe(status);
    });

    it('keeps the category open when a saved quick filter also applies a search in tiles mode', async () => {
      localStorage.setItem(settingsKey, JSON.stringify({ browse: 'tiles' }));
      localStorage.setItem('medusapos.saved-filter-buttons.https://store.test',
        JSON.stringify([{ id: 'one', name: 'Fruit A', filters: { categoryId: 'fruit' }, search: 'App' }]));
      await mount();
      expect(screen.getByTestId('category-tile-all')).toBeTruthy();

      fireEvent.click(screen.getByTestId('saved-filter-0'));
      expect(screen.queryByTestId('category-tile-all')).toBeNull();
      expect(tiles()).toEqual(['product-tile-Apple']);
      expect(screen.getByTestId('saved-filter-0').getAttribute('aria-pressed')).toBe('true');
      expect(JSON.parse(localStorage.getItem(viewKey)!)).toMatchObject({ categoryId: 'fruit' });
    });

    it("keeps Categories across a remount for the same store, and never takes another store's", async () => {
      localStorage.setItem('medusapos.product-settings.https://other.test', JSON.stringify({ browse: 'tiles' }));
      await mount();
      expect(screen.queryByTestId('category-tile-all')).toBeNull();
      click('button');
      click('browse-tiles');
      cleanup();
      await mount();
      expect(screen.getByTestId('category-tile-all')).toBeTruthy();
      click('button');
      expect(browse('tiles')).toBe('true');
      expect(JSON.parse(localStorage.getItem('medusapos.product-settings.https://other.test')!)).toEqual({ browse: 'tiles' });
    });

    it('keeps the tile fields and variations already picked when Categories is pressed', async () => {
      await mount();
      click('button');
      click('tile-field-price');
      click('variations-popover');
      click('browse-tiles');
      expect(JSON.parse(localStorage.getItem(settingsKey)!)).toEqual({ variations: 'popover',
        tileFields: { ...DEFAULT_TILE_FIELDS, price: false }, browse: 'tiles', tableColumns: DEFAULT_CATALOGUE_TABLE_COLUMNS, filterBar: { hidden: [] } });
      expect(screen.getByTestId('product-settings-tile-field-price').getAttribute('aria-checked')).toBe('false');
    });

    it('a new device, with nothing stored, opens on category tiles as v2 does (D3)', async () => {
      localStorage.removeItem(settingsKey);
      await mount();
      expect(screen.getByTestId('category-tile-all')).toBeTruthy();
      expect(screen.queryByTestId('category-nav-fruit')).toBeNull();
      expect(tiles()).toEqual([]);
    });

    it("Restore Default Settings brings v2's Categories default back from the chips", async () => {
      await mount();
      click('button');
      expect(browse('chips')).toBe('true');
      click('restore');
      expect([browse('chips'), browse('tiles')]).toEqual(['false', 'true']);
      expect(screen.getByTestId('category-tile-all')).toBeTruthy();
      expect(screen.queryByTestId('category-nav-fruit')).toBeNull();
      expect(tiles()).toEqual([]);
      expect(JSON.parse(localStorage.getItem(settingsKey)!)).toEqual({ variations: 'list', tileFields: DEFAULT_TILE_FIELDS, browse: 'tiles', tableColumns: DEFAULT_CATALOGUE_TABLE_COLUMNS, filterBar: { hidden: [] } });
    });
  });

  // v2's Variations "Open in place" (the stored 'list', the default) is TU's drill on the grid; Popover stays a popover,
  // and the table view keeps TU's list chooser (AUDIT 3, DEMO 02c).
  describe('Open in place', () => {
    const variant = (id: string, value: string) => ({ id, title: value, sku: id.toUpperCase(), options: [{ option_id: 'variant', value }],
      manage_inventory: true, inventory_quantity: 5, prices: [{ amount: 7, currency_code: 'eur' }] });
    beforeEach(() => {
      vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'mug', title: 'Mug', status: 'published',
        options: [{ id: 'variant', title: 'Variant', values: [{ value: 'Default' }, { value: 'B' }] }],
        variants: [variant('mug-default', 'Default'), variant('mug-b', 'B')] }] }));
    });
    const drillTiles = () => screen.queryAllByTestId(/^variation-tile-[^-]+-[^-]+$/).map((tile) => tile.dataset.testid);

    it('opens a two-variant product in place: the breadcrumb and a tile per variant, not the list chooser', async () => {
      await mount();
      fireEvent.click(screen.getByTestId('product-tile-Mug'));
      expect(screen.getByTestId('products-breadcrumb')).toBeTruthy();
      expect(drillTiles()).toEqual(['variation-tile-mug-default', 'variation-tile-mug-b']);
      expect(screen.queryByLabelText('Choose variant')).toBeNull();
    });

    it('adds the pressed variant to the sale, and Back returns to the grid', async () => {
      await mount();
      fireEvent.click(screen.getByTestId('product-tile-Mug'));
      expect(screen.queryAllByRole('button', { name: /^Edit quantity of / })).toHaveLength(0);
      fireEvent.click(screen.getByTestId('variation-tile-mug-b'));
      expect(screen.getAllByRole('button', { name: /^Edit quantity of / }).map((button) => button.getAttribute('aria-label')))
        .toEqual([expect.stringMatching(/Mug.*B|B.*Mug/)]);
      fireEvent.click(screen.getByTestId('variations-parent-tile'));
      expect(screen.queryByTestId('products-breadcrumb')).toBeNull();
      expect(screen.getByTestId('product-tile-Mug')).toBeTruthy();
    });

    it('with Popover stored, pressing the product does not open the drill', async () => {
      localStorage.setItem(settingsKey, JSON.stringify({ variations: 'popover' }));
      await mount();
      fireEvent.click(screen.getByTestId('product-tile-Mug'));
      expect(screen.queryByTestId('products-breadcrumb')).toBeNull();
      expect(drillTiles()).toEqual([]);
    });

    it('in the table view, a two-variant row ends with Variations, which opens the list chooser', async () => {
      await mount();
      fireEvent.click(screen.getByTestId('view-toggle-table'));
      const variations = screen.getByTestId('product-row-add-mug');
      expect(variations.getAttribute('aria-label')).toBe('Variations');
      fireEvent.click(variations);
      expect(screen.getByLabelText('Choose variant')).toBeTruthy();
      expect(screen.queryAllByRole('button', { name: /^Edit quantity of / })).toHaveLength(0);
    });

    it(`in the table view, the thumbnail and the variations button show the variants in place, and a variant's "+" adds that variant once`, async () => {
      await mount();
      fireEvent.click(screen.getByTestId('view-toggle-table'));
      expect(screen.queryByTestId('product-row-expanded-mug')).toBeNull();
      fireEvent.click(screen.getByTestId('product-row-expand-mug'));
      const expanded = within(screen.getByTestId('product-row-expanded-mug'));
      expect(expanded.getByTestId('variation-row-mug-default')).toBeTruthy();
      const variantB = expanded.getByTestId('variation-row-mug-b');
      fireEvent.click(within(variantB).getByTestId('variation-row-add-mug-b'));
      const lines = screen.getAllByRole('button', { name: /^Edit quantity of / });
      expect(lines).toHaveLength(1);
      expect(lines[0].getAttribute('aria-label')).toMatch(/Mug.*\bB\b|\bB\b.*Mug/);
      expect(lines[0].textContent).toBe('1');
      fireEvent.click(screen.getByTestId('product-row-variations-mug'));
      expect(screen.queryByTestId('product-row-expanded-mug')).toBeNull();
    });

    it('in the table view, pressing the product row opens the list chooser, not the drill', async () => {
      await mount();
      fireEvent.click(screen.getByTestId('view-toggle-table'));
      fireEvent.click(screen.getByTestId('product-row-mug'));
      expect(screen.getByLabelText('Choose variant')).toBeTruthy();
      expect(screen.queryByTestId('products-breadcrumb')).toBeNull();
    });
  });
});

afterEach(() => {
  cleanup();
  nativeCamera.on = false;
  localStorage.removeItem('medusapos.cart.https://store.test');
  localStorage.removeItem('medusapos.cart.https://store.test|admin@store.test');
  storeConfig.demo = originalDemoMode;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('ProductsScreen cart settings', () => {
  beforeEach(() => { vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt',
    status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] }] })); });

  it('uses the saved quick discounts on the line price keypad', async () => {
    saveCartSettings(localStorage, 'https://store.test', { ...DEFAULT_CART_SETTINGS, quickDiscounts: [20, 30, 40] });
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    fireEvent.click(within(cartLine('Shirt')).getByTestId('price-popover-trigger'));
    expect(screen.getAllByTestId(/^price-discount-/).map((key) => key.textContent)).toEqual(['−20%', '−30%', '−40%']);
  });

  it('renders Panel position and Open orders position as attached toggle groups', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    for (const label of ['Panel position', 'Open orders position']) {
      expect(toggleGroups).toContainEqual(expect.objectContaining({ 'aria-label': label, attached: true }));
    }
  });

  it('ignores a deselect of Panel position and Open orders position', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    fireEvent.click(screen.getByTestId('cart-settings-side-left'));
    fireEvent.click(screen.getByTestId('cart-settings-open-orders-top'));
    const saved = loadCartSettings(localStorage, 'https://store.test', 'admin@store.test');
    expect(saved).toMatchObject({ cartSide: 'left', openOrders: 'top' });

    const write = vi.spyOn(localStorage, 'setItem');
    for (const label of ['Panel position', 'Open orders position']) {
      const group = toggleGroups.filter((props) => props['aria-label'] === label).pop();
      if (group?.type !== 'single' || !group.onValueChange) throw new Error(`Missing single-select handler for ${label}`);
      const { onValueChange } = group;
      expect(() => act(() => { onValueChange(''); })).not.toThrow();
    }
    expect(write).not.toHaveBeenCalled();
    expect(loadCartSettings(localStorage, 'https://store.test', 'admin@store.test')).toEqual(saved);
    expect(screen.getByTestId('cart-settings-side-left').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('cart-settings-open-orders-top').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByTestId('cart-settings-restore'));
  });

  it('moves the wide cart left and restores the default right position', async () => {
    setWindowWidth(1024);
    await mount();
    expect(screen.getByTestId('till-panels').style.flexDirection).toBe('row');
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    fireEvent.click(screen.getByTestId('cart-settings-side-left'));
    expect(screen.getByTestId('till-panels').style.flexDirection).toBe('row-reverse');
    expect(screen.getByTestId('cart-settings-side-left').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByTestId('cart-settings-restore'));
    expect(screen.getByTestId('till-panels').style.flexDirection).toBe('row');
    act(() => setWindowWidth(1280));
  });

  it("opens the sale with the signed-in cashier's own cart settings, not the till's", async () => {
    setWindowWidth(1024);
    saveCartSettings(localStorage, 'https://store.test', { ...DEFAULT_CART_SETTINGS, cartSide: 'left' }, 'admin@store.test');
    await mount();
    expect(screen.getByTestId('till-panels').style.flexDirection).toBe('row-reverse');
    act(() => setWindowWidth(1280));
  });

  describe('the drawer for Paid in and Paid out', () => {
    let profiles: BehaviorSubject<object[] | null>;
    beforeEach(() => {
      profiles = new BehaviorSubject<object[] | null>([]);
      const $ = profiles.pipe(filter((list) => list !== null), map((list) => list.map((profile) => ({ toJSON: () => profile }))));
      vi.mocked(useOutboxOrders).mockReturnValue({ database: { collections: { [PRINTER_PROFILES_COLLECTION]: { find: () => ({ $ }) } } } } as never);
    });
    afterEach(() => { vi.mocked(useOutboxOrders).mockReset().mockReturnValue(null); });
    const printer = (id: string, autoOpenDrawer: boolean, isDefault = false) => ({ id, name: id, connectionType: 'network', vendor: 'epson',
      address: '10.0.0.5', port: 9100, language: 'esc-pos', autoOpenDrawer, isDefault });
    async function openSettings(on = true) {
      saveCartSettings(localStorage, 'https://store.test', { ...DEFAULT_CART_SETTINGS, openDrawerOnMovement: on }, 'admin@store.test');
      await mount();
      fireEvent.click(screen.getByTestId('cart-settings-button'));
    }
    const noRow = () => {
      for (const id of ['drawer-printer', 'drawer-none', 'drawer-setup']) expect(screen.queryByTestId(`cart-settings-${id}`)).toBeNull();
    };

    it('shows no printer row while off, and saves the switch for this cashier', async () => {
      await openSettings(false);
      expect(screen.getByTestId('cart-settings-open-drawer-hint').textContent).toBe('The drawer opens when the cashier confirms.');
      noRow();
      fireEvent.click(screen.getByTestId('cart-settings-open-drawer-on-movement'));
      expect(loadCartSettings(localStorage, 'https://store.test', 'admin@store.test').openDrawerOnMovement).toBe(true);
      expect(screen.getByTestId('cart-settings-drawer-none')).toBeTruthy();
    });

    it('names the printer the kick asks, once the printers are read', async () => {
      profiles.next(null);
      await openSettings();
      noRow();
      act(() => { profiles.next([printer('Bar', true), printer('Counter', true, true), printer('Kitchen', false)]); });
      expect(screen.getByTestId('cart-settings-drawer-printer').textContent).toBe('DrawerCounter');
    });

    it.each([['Change', true], ['Set up', false]])('%s closes the sheet and goes to Settings › Printing', async (label, opens) => {
      profiles.next([printer('Counter', opens)]);
      await openSettings();
      const none = screen.queryByTestId('cart-settings-drawer-none');
      expect(none?.textContent).toBe(opens ? undefined : 'Nothing opens until a printer opens the drawer');
      expect(screen.getByTestId('cart-settings-drawer-setup').textContent).toBe(label);
      vi.mocked(router.push).mockClear();
      await waitFor(() => {
        const button = screen.queryByTestId('cart-settings-drawer-setup');
        if (button) fireEvent.click(button);
        expect(router.push).toHaveBeenCalledWith({ pathname: '/settings', params: { section: 'printing' } });
      });
      expect(screen.queryByTestId('cart-settings-open-drawer-on-movement')).toBeNull();
    });
  });

  // v2's Divider (au3, AUDIT 2): drag to give the products or the cart more room, remembered on this device.
  describe('divider between products and cart', () => {
    const handle = () => screen.getByTestId('till-panels-handle');
    afterEach(() => { act(() => setWindowWidth(1280)); });

    it("shows the handle at v2's 60/40 split when nothing is stored", async () => {
      setWindowWidth(1024);
      await mount();
      expect(handle().getAttribute('aria-valuenow')).toBe('60');
    });

    it('saves a key step per store and opens at it again', async () => {
      setWindowWidth(1024);
      const view = await mount();
      fireEvent.keyDown(handle(), { key: 'ArrowRight' });
      expect(handle().getAttribute('aria-valuenow')).toBe('65');
      expect(loadSplitRatio(localStorage, 'https://store.test')).toBeCloseTo(0.65);
      view.unmount();
      await mount();
      expect(handle().getAttribute('aria-valuenow')).toBe('65');
    });

    it('starts at the stored ratio and keeps it on the tender stage', async () => {
      saveSplitRatio(localStorage, 'https://store.test', 0.7);
      setWindowWidth(1024);
      await mount();
      expect(handle().getAttribute('aria-valuenow')).toBe('70');
      fireEvent.click(screen.getByTestId('product-tile-Shirt'));
      await checkout();
      const panels = screen.getByTestId('till-panels');
      expect(within(panels).getByTestId('tender-slot')).toBeTruthy();
      expect(within(panels).getByTestId('tender-order-summary')).toBeTruthy();
      expect(handle().getAttribute('aria-valuenow')).toBe('70');
    });

    it('shows the divider and honours the cart side at 768 × 1024', async () => {
      setWindowWidth(768, 1024);
      await mount();
      expect(screen.getByTestId('till-panels').style.flexDirection).toBe('row');
      expect(handle()).toBeTruthy();
      fireEvent.click(screen.getByTestId('cart-settings-button'));
      fireEvent.click(screen.getByTestId('cart-settings-side-left'));
      expect(screen.getByTestId('till-panels').style.flexDirection).toBe('row-reverse');
    });

    it.each([
      ['L1', 844, 390],
      ['L2', 767, 1024],
      ['L4', 1024, 479],
    ] as const)('%s: shows the phone tabs at %i × %i', async (_label, width, height) => {
      setWindowWidth(width, height);
      await mount();
      expect(screen.queryByTestId('phone-tab-bar')).toBeTruthy();
      expect(within(screen.getByTestId('phone-tab-bar')).getByRole('tab', { name: 'Products' })).toBeTruthy();
      expect(screen.queryByTestId('till-panels')).toBeNull();
    });

    it('L3: shows a row with a divider and no tabs at 768 × 480', async () => {
      setWindowWidth(768, 480);
      await mount();
      expect(screen.getByTestId('till-panels').style.flexDirection).toBe('row');
      expect(handle()).toBeTruthy();
      expect(screen.queryByTestId('phone-tab-bar')).toBeNull();
    });
  });

  it('moves open orders from below checkout to above the cart header', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    expect(screen.getByTestId('cart-checkout').compareDocumentPosition(screen.getByTestId('open-sale-tabs'))
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    fireEvent.click(screen.getByTestId('cart-settings-open-orders-top'));
    expect(screen.getByTestId('cart-settings-open-orders-top').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('open-sale-tabs').compareDocumentPosition(screen.getByTestId('cart-settings-button'))
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByTestId('cart-settings-open-orders-top'));
    expect(screen.getByTestId('open-sale-tabs').compareDocumentPosition(screen.getByTestId('cart-settings-button'))
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('saves 20 from the quick discount keypad on Done', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    fireEvent.click(screen.getByTestId('cart-settings-discount-1'));
    for (const key of ['2', '0', 'done']) fireEvent.click(screen.getByTestId(`cart-settings-discount-keypad-key-${key}`));
    expect(screen.getByTestId('cart-settings-discount-3').textContent).toBe('−20%');
    expect(loadCartSettings(localStorage, 'https://store.test', 'admin@store.test').quickDiscounts).toEqual([10, 15, 20]);
  });

  it('replaces the held discount with the first digit and removes an emptied key on Done', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    fireEvent.click(screen.getByTestId('cart-settings-discount-2'));
    const field = screen.getByLabelText('Quick discount 2') as HTMLInputElement;
    fireEvent.click(screen.getByTestId('cart-settings-discount-keypad-key-7'));
    expect(field.value).toBe('7');
    fireEvent.click(screen.getByTestId('cart-settings-discount-keypad-key-backspace'));
    expect(field.value).toBe('');
    fireEvent.click(screen.getByTestId('cart-settings-discount-keypad-key-done'));
    expect(screen.getByTestId('cart-settings-discount-2').textContent).toBe('−15%');
    expect(loadCartSettings(localStorage, 'https://store.test', 'admin@store.test').quickDiscounts).toEqual([5, 15]);
  });

  it('refuses 101 from the quick discount keypad and keeps the stored value', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    fireEvent.click(screen.getByTestId('cart-settings-discount-1'));
    for (const key of ['1', '0', '1', 'done']) fireEvent.click(screen.getByTestId(`cart-settings-discount-keypad-key-${key}`));
    expect(screen.getByRole('alert').textContent).toBe('Enter a whole percentage above 0 and up to 100');
    expect((screen.getByLabelText('Quick discount 1') as HTMLInputElement).value).toBe('101');
    expect(loadCartSettings(localStorage, 'https://store.test', 'admin@store.test').quickDiscounts).toEqual([5, 10, 15]);
    fireEvent.pointerDown(screen.getByTestId('cart-settings-discounts-help'));
    expect(screen.getByTestId('cart-settings-discount-1').textContent).toBe('−5%');
    expect(screen.getByRole('alert').textContent).toBe('Enter a whole percentage above 0 and up to 100');
    expect(loadCartSettings(localStorage, 'https://store.test', 'admin@store.test').quickDiscounts).toEqual([5, 10, 15]);
  });

  it('discards the keypad edit on Escape and leaves Cart Settings open', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    fireEvent.click(screen.getByTestId('cart-settings-discount-1'));
    fireEvent.click(screen.getByTestId('cart-settings-discount-keypad-key-9'));
    fireEvent.keyDown(screen.getByLabelText('Quick discount 1'), { key: 'Escape' });
    expect(screen.queryByTestId('cart-settings-discount-keypad')).toBeNull();
    expect(screen.getByTestId('cart-settings-sheet')).toBeTruthy();
    expect(screen.getByTestId('cart-settings-discount-1').textContent).toBe('−5%');
    expect(loadCartSettings(localStorage, 'https://store.test', 'admin@store.test').quickDiscounts).toEqual([5, 10, 15]);
  });

  it('keeps focus in the quick discount field on a keypad press', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    fireEvent.click(screen.getByTestId('cart-settings-discount-1'));
    const field = screen.getByLabelText('Quick discount 1');
    expect(document.activeElement).toBe(field);
    fireEvent.pointerDown(field);
    fireEvent.click(field);
    const digit = screen.getByTestId('cart-settings-discount-keypad-key-2');
    expect(fireEvent.pointerDown(digit)).toBe(false);
    expect(fireEvent.mouseDown(digit)).toBe(false);
    fireEvent.click(digit);
    expect(document.activeElement).toBe(field);
  });

  it('on a phone the quick discount keypad is no bottom sheet and leaves the focus in the field', async () => {
    setWindowWidth(390, 844);
    await mount();
    fireEvent.click(screen.getByTestId('phone-tab-cart'));
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    fireEvent.click(screen.getByTestId('cart-settings-discount-1'));
    expect(document.activeElement).toBe(screen.getByLabelText('Quick discount 1'));
    fireEvent.click(screen.getByTestId('cart-settings-discount-keypad-key-7'));
    expect((screen.getByLabelText('Quick discount 1') as HTMLInputElement).value).toBe('7');
  });

  it('a typed 0 empties a quick discount key', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    fireEvent.click(screen.getByTestId('cart-settings-discount-1'));
    fireEvent.change(screen.getByLabelText('Quick discount 1'), { target: { value: '0' } });
    fireEvent.keyDown(screen.getByLabelText('Quick discount 1'), { key: 'Enter' });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(loadCartSettings(localStorage, 'https://store.test', 'admin@store.test').quickDiscounts).toEqual([10, 15]);
    const row = within(screen.getByTestId('cart-settings-discounts'));
    expect(row.getAllByTestId(/^cart-settings-discount-/).map((key) => key.textContent)).toEqual(['−10%', '−15%', '+']);
    expect(row.getByLabelText('Add quick discount 3')).toBe(row.getByTestId('cart-settings-discount-3'));
    fireEvent.click(screen.getByTestId('cart-settings-close'));
    fireEvent.click(within(cartLine('Shirt')).getByTestId('price-popover-trigger'));
    expect(screen.getAllByTestId(/^price-discount-/).map((key) => key.textContent)).toEqual(['−10%', '−15%']);
  });

  it('clears all quick discount keys and leaves the price keypad without discounts', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    for (const slot of [3, 2, 1]) {
      fireEvent.click(screen.getByTestId(`cart-settings-discount-${slot}`));
      const field = screen.getByLabelText(`Quick discount ${slot}`);
      fireEvent.change(field, { target: { value: '' } });
      fireEvent.keyDown(field, { key: 'Enter' });
    }
    expect(screen.getByTestId('cart-settings-discounts-help').textContent).toBe('No quick keys. The price keypad shows the digits only.');
    expect(loadCartSettings(localStorage, 'https://store.test', 'admin@store.test').quickDiscounts).toEqual([]);
    fireEvent.click(screen.getByTestId('cart-settings-close'));
    fireEvent.click(within(cartLine('Shirt')).getByTestId('price-popover-trigger'));
    expect(screen.queryAllByTestId(/^price-discount-/)).toHaveLength(0);
  });

  it('appends a quick discount typed in an empty slot', async () => {
    saveCartSettings(localStorage, 'https://store.test', { ...DEFAULT_CART_SETTINGS, quickDiscounts: [10, 15] });
    await mount();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    fireEvent.click(screen.getByLabelText('Add quick discount 3'));
    const field = screen.getByLabelText('Quick discount 3') as HTMLInputElement;
    expect(field.value).toBe('');
    fireEvent.change(field, { target: { value: '25' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(loadCartSettings(localStorage, 'https://store.test', 'admin@store.test').quickDiscounts).toEqual([10, 15, 25]);
  });

  it('refuses 101 and keeps the stored quick discount unchanged', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    fireEvent.click(screen.getByTestId('cart-settings-discount-1'));
    const field = screen.getByLabelText('Quick discount 1');
    fireEvent.change(field, { target: { value: '101' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(screen.getByRole('alert').textContent).toBe('Enter a whole percentage above 0 and up to 100');
    expect(screen.getByLabelText('Quick discount 1')).toBe(field);
    expect(loadCartSettings(localStorage, 'https://store.test', 'admin@store.test').quickDiscounts).toEqual([5, 10, 15]);
  });

  it('draws the quick discounts as one joined row', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    const row = screen.getByTestId('cart-settings-discounts');
    const frame = classes(row);
    expect(frame).toEqual(expect.arrayContaining(['rounded-md', 'border', 'border-input', 'overflow-hidden']));
    expect(frame.some((name) => name.startsWith('gap-'))).toBe(false);
    const keys = within(row).getAllByTestId(/^cart-settings-discount-/);
    expect(keys.map((key) => key.dataset.testid)).toEqual(['cart-settings-discount-1', 'cart-settings-discount-2', 'cart-settings-discount-3']);
    const cells = Array.from(row.children);
    expect(cells).toHaveLength(3);
    keys.forEach((key, index) => {
      expect(cells[index].contains(key)).toBe(true);
      expect(classes(cells[index])).toEqual(expect.arrayContaining(['flex-1', 'min-h-11']));
      expect(classes(cells[index]).includes('border-l')).toBe(index > 0);
      expect(classes(cells[index]).includes('border-input')).toBe(index > 0);
      expect(classes(within(key).getByText(['−5%', '−10%', '−15%'][index]))).toContain('text-primary');
    });
    fireEvent.click(keys[1]);
    const field = within(row).getByLabelText('Quick discount 2');
    expect(row.children[1]).toBe(cells[1]);
    expect(cells[1].contains(field)).toBe(true);
    expect(classes(cells[1])).toContain('border-l');
    expect(classes(cells[1])).toContain('border-input');
    expect(within(row).getAllByTestId(/^cart-settings-discount-/)).toEqual([keys[0], keys[2]]);
    fireEvent.change(field, { target: { value: '30' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(within(row).getByTestId('cart-settings-discount-3').textContent).toBe('−30%');
    expect(loadCartSettings(localStorage, 'https://store.test', 'admin@store.test').quickDiscounts).toEqual([5, 15, 30]);
  });

  it('shows the quick discounts as keys and saves an edited key on Enter', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    expect(screen.getAllByTestId(/^cart-settings-discount-/).map((key) => key.textContent)).toEqual(['−5%', '−10%', '−15%']);
    expect(screen.queryByLabelText('Quick discount 1')).toBeNull();
    fireEvent.click(screen.getByTestId('cart-settings-discount-2'));
    const field = screen.getByLabelText('Quick discount 2') as HTMLInputElement;
    expect(field.value).toBe('10');
    fireEvent.change(field, { target: { value: '25' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(screen.queryByLabelText('Quick discount 2')).toBeNull();
    expect(screen.getByTestId('cart-settings-discount-3').textContent).toBe('−25%');
    fireEvent.click(screen.getByTestId('cart-settings-close'));
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    fireEvent.click(within(cartLine('Shirt')).getByTestId('price-popover-trigger'));
    expect(screen.getAllByTestId(/^price-discount-/).map((key) => key.textContent)).toEqual(['−5%', '−15%', '−25%']);
  });

  it('saves an edited quick discount when the field loses focus', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    fireEvent.click(screen.getByTestId('cart-settings-discount-3'));
    fireEvent.change(screen.getByLabelText('Quick discount 3'), { target: { value: '40' } });
    fireEvent.blur(screen.getByLabelText('Quick discount 3'));
    expect(screen.getByTestId('cart-settings-discount-3').textContent).toBe('−40%');
    expect(loadCartSettings(localStorage, 'https://store.test', 'admin@store.test').quickDiscounts).toEqual([5, 10, 40]);
  });

  describe('quick discount keys: doubles, order and the free key', () => {
    const DOUBLE = 'That discount is already a key';
    const key = (slot: number) => screen.getByTestId(`cart-settings-discount-${slot}`);
    const field = (slot: number) => screen.getByLabelText(`Quick discount ${slot}`) as HTMLInputElement;
    const pad = (...names: string[]) => names.forEach((name) => fireEvent.click(screen.getByTestId(`cart-settings-discount-keypad-key-${name}`)));
    const texts = () => screen.getAllByTestId(/^cart-settings-discount-\d$/).map((node) => node.textContent);
    const saved = () => loadCartSettings(localStorage, 'https://store.test', 'admin@store.test').quickDiscounts;
    const alert = () => screen.queryByRole('alert')?.textContent;
    const mouse = (node: Element) => { fireEvent.pointerDown(node); fireEvent.click(node); };
    // The popover waits for a touch's click, so the field's blur leaves the key first.
    const touch = (node: Element) => {
      fireEvent.pointerDown(node, { pointerType: 'touch' }); fireEvent.blur(document.activeElement!); fireEvent.click(node, { detail: 1 });
    };
    async function openSettings(quickDiscounts = [5, 10, 15]) {
      saveCartSettings(localStorage, 'https://store.test', { ...DEFAULT_CART_SETTINGS, quickDiscounts });
      await mount();
      fireEvent.click(screen.getByTestId('cart-settings-button'));
      return vi.spyOn(Storage.prototype, 'setItem');
    }
    const cartWrites = (setItem: { mock: { calls: unknown[][] } }) =>
      setItem.mock.calls.filter(([name]) => String(name).startsWith('medusapos.cart.')).length;
    afterEach(() => { vi.restoreAllMocks(); });

    it('refuses a double on Done with the key open, then saves the correction', async () => {
      const setItem = await openSettings();
      mouse(key(1)); pad('1', '0');
      expect(field(1).getAttribute('aria-invalid')).not.toBe('true');
      pad('done');
      expect([alert(), field(1).value, field(1).getAttribute('aria-invalid')]).toEqual([DOUBLE, '10', 'true']);
      expect(cartWrites(setItem)).toBe(0);
      pad('0');
      expect(field(1).value).toBe('100');
      pad('backspace', 'backspace', '2', 'done');
      expect(alert()).toBeUndefined();
      expect(texts()).toEqual(['−10%', '−12%', '−15%']);
      expect(saved()).toEqual([10, 12, 15]);
    });

    it.each([['a double', ['1', '0'], DOUBLE], ['101', ['1', '0', '1'], 'Enter a whole percentage above 0 and up to 100']])(
      'shows the refusal of %s above the open keypad, then under the row once the key is left', async (_, digits, text) => {
        await openSettings();
        mouse(key(1)); pad(...digits);
        const keypad = screen.getByTestId('cart-settings-discount-keypad');
        const popover = keypad.closest('[role="dialog"]')!;
        expect(popover.contains(screen.getByTestId('cart-settings-discounts'))).toBe(false);
        pad('done');
        // getByRole fails on a second alert.
        const inside = screen.getByRole('alert');
        expect(inside.textContent).toBe(text);
        expect(popover.contains(inside)).toBe(true);
        expect(inside.nextElementSibling).toBe(keypad);
        expect(screen.getByTestId('cart-settings-discount-keypad')).toBe(keypad);
        expect(document.activeElement).toBe(field(1));
        mouse(screen.getByTestId('cart-settings-discounts-help'));
        expect(screen.queryByTestId('cart-settings-discount-keypad')).toBeNull();
        const under = screen.getByRole('alert');
        expect(under.textContent).toBe(text);
        expect(under.previousElementSibling).toBe(screen.getByTestId('cart-settings-discounts-help'));
      });

    it('keeps the key open and focused after Enter with a double', async () => {
      const setItem = await openSettings();
      mouse(key(1));
      fireEvent.change(field(1), { target: { value: '15' } });
      fireEvent.keyDown(field(1), { key: 'Enter' });
      // react-native-web blurs a submitted field in a timeout.
      await act(() => new Promise<void>((resolve) => { setTimeout(resolve, 10); }));
      expect([alert(), field(1).value]).toEqual([DOUBLE, '15']);
      expect(document.activeElement).toBe(field(1));
      expect(cartWrites(setItem)).toBe(0);
    });

    it('drops a double on a press outside and clears the message when a key opens', async () => {
      const setItem = await openSettings();
      mouse(key(1)); pad('1', '0');
      mouse(screen.getByTestId('cart-settings-discounts-help'));
      expect(texts()).toEqual(['−5%', '−10%', '−15%']);
      expect(alert()).toBe(DOUBLE);
      mouse(key(2));
      expect(field(2).value).toBe('10');
      expect(alert()).toBeUndefined();
      expect(cartWrites(setItem)).toBe(0);
    });

    it.each([['a mouse', mouse], ['a touch', touch], ['a bare click', (node: Element) => { fireEvent.click(node); }]])(
      'drops a double when %s press opens another key, and keeps the message', async (_, press) => {
        const setItem = await openSettings();
        mouse(key(1)); pad('1', '0');
        press(key(3));
        expect(key(1).textContent).toBe('−5%');
        expect([alert(), field(3).value, field(3).getAttribute('aria-invalid') === 'true']).toEqual([DOUBLE, '15', false]);
        fireEvent.keyDown(field(3), { key: 'Escape' });
        expect(alert()).toBeUndefined();
        expect(cartWrites(setItem)).toBe(0);
      });

    it('saves nothing for the same value or an empty free key', async () => {
      const setItem = await openSettings([15, 5]);
      mouse(key(1)); pad('1', '5', 'done');
      expect(alert()).toBeUndefined();
      mouse(key(3)); pad('done');
      expect(alert()).toBeUndefined();
      expect(texts()).toEqual(['−15%', '−5%', '+']);
      expect(cartWrites(setItem)).toBe(0);
    });

    it('sorts after a removal and opens the next key with the value now in it', async () => {
      await openSettings([15, 5, 10]);
      mouse(key(1)); pad('0');
      fireEvent.click(key(2));
      expect(saved()).toEqual([5, 10]);
      expect(field(2).value).toBe('10');
    });

    it.each([[[], ['+', '', '']], [[5], ['−5%', '+', '']], [[5, 10], ['−5%', '−10%', '+']], [[5, 10, 15], ['−5%', '−10%', '−15%']]])(
      'shows "+" on the first free key only: %j', async (list, shown) => {
        await openSettings(list);
        expect(texts()).toEqual(shown);
        if (list.length < 3) expect(classes(within(key(list.length + 1)).getByText('+'))).toContain('text-primary');
        for (let slot = list.length + 1; slot <= 3; slot++) expect(screen.getByLabelText(`Add quick discount ${slot}`)).toBe(key(slot));
      });
  });

  it('closes from the title X and lays the footer out as v2 does', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    fireEvent.click(screen.getByTestId('cart-settings-x'));
    expect(screen.queryByTestId('cart-settings-sheet')).toBeNull();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    expect(screen.getByTestId('cart-settings-restore').compareDocumentPosition(screen.getByTestId('cart-settings-close'))
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  const heads = () => screen.getAllByRole('columnheader').map((head) => head.textContent);
  const column = (id: string) => screen.getByTestId(`cart-settings-column-${id}`);
  const DEFAULT_SWITCHES = { quantity: 'true', 'quantity-split': 'false', image: 'false', name: 'true', 'name-sku': 'false',
    sku: 'false', price: 'true', 'price-onSale': 'true', regularPrice: 'false', subtotal: 'false', total: 'true', 'total-onSale': 'true' };
  const defaultOrder = ['quantity', 'image', 'name', 'sku', 'price', 'regularPrice', 'subtotal', 'total'];
  const gripOrder = () => screen.getAllByTestId(/^cart-settings-drag-/).map((grip) => grip.dataset.testid!.replace('cart-settings-drag-', ''));
  const switches = () => Object.fromEntries(Object.keys(DEFAULT_SWITCHES).map((id) => [id, column(id).getAttribute('aria-checked')]));

  it('shows the Columns switches with v2 defaults', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    expect(screen.getByText('Columns')).toBeTruthy();
    expect(switches()).toEqual(DEFAULT_SWITCHES);
    expect(gripOrder()).toEqual(defaultOrder);
  });

  it('uses the saved order for the groups and the cart heads', async () => {
    saveCartSettings(localStorage, 'https://store.test', { ...DEFAULT_CART_SETTINGS, columns: { order: ['total', 'price'] } });
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    expect(gripOrder()).toEqual(['subtotal', 'total', 'sku', 'price', 'quantity', 'image', 'name', 'regularPrice']);
    expect(heads()).toEqual(['Total', 'Price', 'Qty', 'Item']);
  });

  it('adds the Regular Price head and saves the switch', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    expect(heads()).not.toContain('Regular Price');
    fireEvent.click(column('regularPrice'));
    expect(heads()).toContain('Regular Price');
    expect(loadCartSettings(localStorage, 'https://store.test', 'admin@store.test').columns.regularPrice).toEqual({ show: true });
  });

  it('adds the Subtotal head just before Total and saves the switch', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    expect(heads()).not.toContain('Subtotal');
    fireEvent.click(column('subtotal'));
    expect(heads()).toEqual(['Qty', 'Item', 'Price', 'Subtotal', 'Total']);
    expect(loadCartSettings(localStorage, 'https://store.test', 'admin@store.test').columns.subtotal).toEqual({ show: true });
  });

  it('strikes the regular price of a sale line until On Sale is switched off', async () => {
    saveCartSettings(localStorage, 'https://store.test', { ...DEFAULT_CART_SETTINGS, columns: { price: { show: true } } });
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
      variants: [{ id: 'blue', sku: 'BLUE', calculated_price: { currency_code: 'eur', original_amount: 12, calculated_amount: 8,
        is_original_price_tax_inclusive: false, is_calculated_price_tax_inclusive: false, calculated_price: { price_list_type: 'sale' } } }] }] }));
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    expect(within(cartLine('Shirt')).getByLabelText('Regular price €12.00').style.textDecoration).toContain('line-through');
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    expect(column('price-onSale').getAttribute('aria-checked')).toBe('true');
    fireEvent.click(column('price-onSale'));
    expect(within(cartLine('Shirt')).queryByText('€12.00')).toBeNull();
    expect(loadCartSettings(localStorage, 'https://store.test', 'admin@store.test').columns.price).toEqual({ show: true, onSale: false });
  });

  it('strikes the original total of a discounted line until On Sale under Total is switched off', async () => {
    capabilities.mockResolvedValue({ orderCreate: 2 });
    saveCartSettings(localStorage, 'https://store.test', { ...DEFAULT_CART_SETTINGS, columns: { total: { show: true } } });
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    fireEvent.click(within(cartLine('Shirt')).getByTestId('price-popover-trigger'));
    fireEvent.click(screen.getByTestId('price-popover-action-discount'));
    fireEvent.change(screen.getByLabelText('Discount value'), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    const struck = () => within(cartLine('Shirt')).queryByTestId('cart-line-original-total');
    expect(struck()!.textContent).toBe('€12.00');
    expect(struck()!.style.textDecoration).toContain('line-through');
    expect(struck()!.nextElementSibling!.textContent).toBe('€10.80');
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    expect(column('total-onSale').getAttribute('aria-checked')).toBe('true');
    fireEvent.click(column('total-onSale'));
    expect(struck()).toBeNull();
    expect(loadCartSettings(localStorage, 'https://store.test', 'admin@store.test').columns.total).toEqual({ show: true, onSale: false });
  });

  it('shows a SKU column and hides the Total column, and saves both', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    expect(heads()).not.toContain('SKU');
    expect(within(cartLine('Shirt')).queryByText('BLUE')).toBeNull();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    fireEvent.click(column('sku'));
    expect(heads()).toContain('SKU');
    expect(within(cartLine('Shirt')).getByText('BLUE')).toBeTruthy();
    fireEvent.click(column('total'));
    expect(heads()).not.toContain('Total');
    expect(loadCartSettings(localStorage, 'https://store.test', 'admin@store.test').columns)
      .toEqual({ ...DEFAULT_CART_SETTINGS.columns, sku: { show: true }, total: { show: false, onSale: true } });
  });

  it('shows the SKU under the line name', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    expect(within(cartLine('Shirt')).queryByTestId('cart-line-sku')).toBeNull();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    fireEvent.click(column('name-sku'));
    expect(within(cartLine('Shirt')).getByTestId('cart-line-sku').textContent).toBe('BLUE');
  });

  it('restores the default columns', async () => {
    saveCartSettings(localStorage, 'https://store.test', { ...DEFAULT_CART_SETTINGS, columns: { ...DEFAULT_CART_SETTINGS.columns, order: ['total'] } });
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    const defaults = ['Qty', 'Item', 'Price', 'Total'];
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    expect(gripOrder().slice(0, 2)).toEqual(['subtotal', 'total']);
    fireEvent.click(column('image'));
    fireEvent.click(column('price'));
    expect(heads()).not.toEqual(defaults);
    fireEvent.click(screen.getByTestId('cart-settings-restore'));
    expect(heads()).toEqual(defaults);
    expect(switches()).toEqual(DEFAULT_SWITCHES);
    expect(gripOrder()).toEqual(defaultOrder);
  });

  const sheetSide = () => screen.getByTestId('cart-settings-sheet').getAttribute('data-side');

  it('opens Cart Settings from the left, over the products, on a wide till', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    expect(sheetSide()).toBe('left');
  });

  it('opens Cart Settings from the right when the cart is on the left', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    fireEvent.click(screen.getByTestId('cart-settings-side-left'));
    expect(sheetSide()).toBe('right');
    fireEvent.click(screen.getByTestId('cart-settings-restore'));
    expect(sheetSide()).toBe('left');
  });

  it('keeps Cart Settings on the right on a phone', async () => {
    setWindowWidth(390, 844);
    await mount();
    fireEvent.click(screen.getByRole('tab', { name: /^Cart, / }));
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    expect(sheetSide()).toBe('right');
  });

  // Three products, added Zebra, Apple, Mango: the cart's lines in DOM order, read from their quantity triggers.
  const fruit = (id: string, title: string, amount: number) => ({ id, title, status: 'published',
    variants: [{ id: `${id}-one`, title: 'One size', sku: id, prices: [{ amount, currency_code: 'eur' }] }] });
  async function addFruit() {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [fruit('zebra', 'Zebra', 3), fruit('apple', 'Apple', 5),
      fruit('mango', 'Mango', 1)] }));
    await mount();
    for (const title of ['Zebra', 'Apple', 'Mango']) fireEvent.click(screen.getByTestId(`product-tile-${title}`));
  }
  const lineOrder = () => screen.getAllByRole('button', { name: /^Edit quantity of / })
    .map((button) => button.getAttribute('aria-label')!.replace('Edit quantity of ', ''));

  it('shows the cart lines newest first by default', async () => {
    await addFruit();
    expect(lineOrder()).toEqual(['Mango', 'Apple', 'Zebra']);
  });

  it('shows the cart lines in name order when Sort items is Name', async () => {
    saveCartSettings(localStorage, 'https://store.test', { ...DEFAULT_CART_SETTINGS, sortItems: 'name' });
    await addFruit();
    expect(lineOrder()).toEqual(['Apple', 'Mango', 'Zebra']);
  });

  it.each(['newest-top', 'name'] as const)('keeps the discount on Zebra when sorted by %s', async (sortItems) => {
    capabilities.mockResolvedValue({ orderCreate: 2 });
    saveCartSettings(localStorage, 'https://store.test', { ...DEFAULT_CART_SETTINGS, sortItems });
    await addFruit();
    fireEvent.click(within(cartLine('Zebra')).getByTestId('price-popover-trigger'));
    fireEvent.click(screen.getByTestId('price-popover-action-discount'));
    const form = within(screen.getByRole('group', { name: 'Discount on Zebra' }));
    fireEvent.click(form.getByRole('button', { name: 'Amount' }));
    fireEvent.change(form.getByLabelText('Discount value'), { target: { value: '0.10' } });
    fireEvent.click(form.getByRole('button', { name: 'Apply' }));
    expect(lineOrder()).toEqual(sortItems === 'name' ? ['Apple', 'Mango', 'Zebra'] : ['Mango', 'Apple', 'Zebra']);
    const zebra = cartLine('Zebra').closest<HTMLElement>('[data-testid^="cart-row-"]')!;
    expect(within(zebra).getByRole('button', { name: 'Remove discount −€0.10' })).toBeTruthy();
  });

  it('shows Sort items with the saved choice, Newest at top by default', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    expect(screen.getByTestId('cart-settings-sort-items').textContent).toBe('Newest at top');
    cleanup();
    saveCartSettings(localStorage, 'https://store.test', { ...DEFAULT_CART_SETTINGS, sortItems: 'name' });
    await mount();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    expect(screen.getByTestId('cart-settings-sort-items').textContent).toBe('Name');
  });

  it('saves Name from the Sort items select and re-orders the cart lines', async () => {
    await addFruit();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    fireEvent.click(screen.getByTestId('cart-settings-sort-items'));
    expect(screen.getAllByTestId(/^cart-settings-sort-(?!items)/).map((item) => item.textContent))
      .toEqual(['Newest at bottom', 'Newest at top', 'Name', 'Price']);
    fireEvent.click(screen.getByTestId('cart-settings-sort-name'));
    expect(loadCartSettings(localStorage, 'https://store.test', 'admin@store.test').sortItems).toBe('name');
    expect(screen.getByTestId('cart-settings-sort-items').textContent).toBe('Name');
    expect(lineOrder()).toEqual(['Apple', 'Mango', 'Zebra']);
  });

  it('restores Sort items to Newest at top', async () => {
    saveCartSettings(localStorage, 'https://store.test', { ...DEFAULT_CART_SETTINGS, sortItems: 'name' });
    await mount();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    fireEvent.click(screen.getByTestId('cart-settings-restore'));
    expect(loadCartSettings(localStorage, 'https://store.test', 'admin@store.test').sortItems).toBe('newest-top');
    expect(screen.getByTestId('cart-settings-sort-items').textContent).toBe('Newest at top');
  });
});

async function mount(signedIn = true, orders = false, name?: string, email = 'admin@store.test', framed = false) {
  if (signedIn) saveSession(localStorage, {
    baseUrl: 'https://store.test', email, name,
    token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature`,
  });
  const page = orders ? <OrdersScreen /> : <ProductsScreen />;
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(<SessionProvider>{framed ? <AppFrame signedIn>{page}</AppFrame> : page}<PortalHost /></SessionProvider>); });
  return view;
}
// As _layout.tsx renders the sale: under the app frame, on the wide window beforeEach sets (the rail).
const mountFramed = () => mount(true, false, undefined, undefined, true);
function signOutButton(lockMessage?: string) {
  if (!screen.queryByTestId('cashier-sheet')) fireEvent.click(screen.getByTestId('user-menu'));
  if (lockMessage) expect(screen.getByTestId('user-sheet-locked').textContent).toBe(lockMessage);
  return screen.getByRole('button', { name: 'Sign out' });
}
function openMenu(name: string) {
  fireEvent.click(screen.getByTestId('cart-add-menu'));
  fireEvent.click(screen.getByRole('menuitem', { name }));
}

function savedSale(): PosOrder {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
  builder.addPayment({ method: 'cash', amountMinor: 1200 });
  return finalizeOrder(builder.getSnapshot());
}

describe('Orders screen and sync status', () => {
  it('shows no attention table when no orders need attention', async () => {
    // Every sale this till holds is in the table only while the store is out of reach.
    listOrders.mockRejectedValueOnce(new CustomerServiceError('network', 'offline'));
    const order = savedSale();
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent: [
      order, { ...order, id: 'applied', syncStatus: 'applied', warnings: [] },
    ] });
    await mount(true, true);
    expect(screen.queryByTestId('orders-attention-title')).toBeNull();
    expect(screen.queryByTestId('orders-attention')).toBeNull();
    const table = within(screen.getByTestId('orders-table'));
    expect(table.getByTestId(`orders-row-${order.id}`)).toBeTruthy();
    expect(table.getByTestId('orders-row-applied')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Send feedback' })).toBeNull();
  });
  it('lists rejected and warned sales under attention with their notices, and every sale in the table with statuses, totals and server display IDs', async () => {
    // Every sale this till holds is in the table only while the store is out of reach.
    listOrders.mockRejectedValueOnce(new CustomerServiceError('network', 'offline'));
    const order = savedSale();
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent: [
      { ...order, id: 'rejected', syncStatus: 'rejected', error: { code: 'invalid', message: 'Unknown variant' } },
      { ...order, id: 'warned', syncStatus: 'applied', serverRefs: { orderId: 'server', displayId: '42', totalMinor: 1000 },
        lines: order.lines.map((line) => ({ ...line, quantity: 3 })),
        warnings: [{ code: 'insufficient_stock', variantId: 'blue', quantity: 2 },
          { code: 'total_mismatch', serverMinor: 1000, expectedMinor: 1200 }] }, order,
    ] });
    await mount(true, true);
    // The first Today heads the attention group, the second the main table.
    expect(screen.getAllByRole('heading').map((heading) => heading.textContent)).toEqual(['2 sales need attention', 'Today', 'Today']);
    // needsAttention takes the refused sale and the applied one with store warnings; the plain pending sale stays out.
    const attention = within(screen.getByTestId('orders-attention'));
    expect(attention.getByTestId('orders-attention-row-rejected')).toBeTruthy();
    expect(attention.getByTestId('orders-attention-row-warned')).toBeTruthy();
    expect(screen.queryByTestId(`orders-attention-row-${order.id}`)).toBeNull();
    // Each notice once, in its own sale's notices row under attention.
    const notices = (id: string) => within(attention.getByTestId(`orders-attention-row-${id}-notices`));
    expect(notices('rejected').getByText("The online store refused this sale. Ask the store owner to look at the till's sync log.")).toBeTruthy();
    for (const label of ['2 sold without stock: Blue shirt', 'Store total €10.00 vs POS €12.00']) {
      expect(screen.getAllByText(label)).toHaveLength(1);
      expect(notices('warned').getByText(label)).toBeTruthy();
    }
    expect(screen.getByTestId('orders-attention-row-warned-number').textContent).toContain('#42');
    const status = (id: string) => screen.getByTestId(`orders-row-${id}-status`).textContent;
    expect([status('rejected'), status('warned'), status(order.id)]).toEqual(['Cancelled', 'Completed', 'Pending']);
    expect(screen.getByTestId('orders-row-warned-number').textContent).toContain('#42');
    for (const id of ['rejected', 'warned', order.id]) {
      expect(screen.getByTestId(`orders-row-${id}-total`).textContent).toBe('€12.00');
    }
  });

  it.each(['invalid', 'idempotency_mismatch', 'warnings'])('offers Retry only for requeueable rejections: %s', async (kind) => {
    const order = savedSale();
    const recent: PosOrder[] = [kind === 'warnings'
      ? { ...order, syncStatus: 'applied', warnings: [{ code: 'total_mismatch', serverMinor: 1000, expectedMinor: 1200 }] }
      : { ...order, syncStatus: 'rejected', error: { code: kind, message: 'Rejected' } }];
    const requeue = vi.fn().mockResolvedValue(1);
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent, requeue });
    await mount(true, true);
    if (kind === 'invalid') {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(requeue).toHaveBeenCalledExactlyOnceWith([order.id]);
    } else {
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      expect(requeue).not.toHaveBeenCalled();
    }
    // In the sale's notices row under Needs attention (#314); the table rows carry no notices.
    expect(screen.queryAllByText("The online store has a different sale under this sale's number. Don't send it again; ask the store owner to compare the two."))
      .toHaveLength(kind === 'idempotency_mismatch' ? 1 : 0);
  });

  it.each([0, 1])('blocks repeat Retry taps until requeue resolves %s or the order leaves rejected', async (result) => {
    const order: PosOrder = { ...savedSale(), syncStatus: 'rejected' };
    let resolve!: (count: number) => void;
    const requeue = vi.fn(() => new Promise<number>((done) => { resolve = done; }));
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent: [order], requeue });
    await mount(true, true);
    const retry = screen.getByRole('button', { name: 'Retry' });
    act(() => { fireEvent.click(retry); fireEvent.click(retry); });
    expect(requeue).toHaveBeenCalledExactlyOnceWith([order.id]);
    expect(retry.getAttribute('aria-disabled')).toBe('true');
    await act(async () => { resolve(result); });
    expect(retry.getAttribute('aria-disabled')).toBe(result === 0 ? null : 'true');
    fireEvent.click(retry);
    expect(requeue).toHaveBeenCalledTimes(result === 0 ? 2 : 1);
  });

  it.each(['pending', 'applied'] as const)('clears Retry state when the outbox reports %s', async (syncStatus) => {
    const order: PosOrder = { ...savedSale(), syncStatus: 'rejected' };
    const requeue = vi.fn().mockResolvedValue(1);
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent: [order], requeue });
    const view = await mount(true, true);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent: [{ ...order, syncStatus }] });
    view.rerender(<SessionProvider><OrdersScreen /></SessionProvider>);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent: [order] });
    view.rerender(<SessionProvider><OrdersScreen /></SessionProvider>);
    expect(screen.getByRole('button', { name: 'Retry' }).getAttribute('aria-disabled')).toBeNull();
  });

  it('redirects Orders to login when signed out', async () => {
    await mount(false, true);
    expect(screen.getByText('redirect:/login')).toBeTruthy();
    expect(screen.queryByText('Recent')).toBeNull();
  });

  it('shows retry seconds and updates the countdown', () => {
    vi.useFakeTimers();
    try {
      render(<SyncStatus state={{ pending: 1, sending: false, lastRetryReason: 'network', nextAttemptAt: Date.now() + 3000 }} />);
      expect(screen.getByLabelText('1 sale waiting to sync').textContent).toBe('1 sale waiting to sync');
      expect(screen.getByText('Retrying in 3 s.')).toBeTruthy();
      act(() => { vi.advanceTimersByTime(1000); });
      expect(screen.getByText('Retrying in 2 s.')).toBeTruthy();
      expect(screen.queryByText('Retrying in 3 s.')).toBeNull();
      cleanup();
    } finally { vi.useRealTimers(); }
  });
});

describe('ProductsScreen live stock', () => {
  const item = (id: string, stocked: number) => ({ inventory_item_id: id, required_quantity: 1,
    inventory: { location_levels: [{ stocked_quantity: stocked, reserved_quantity: 0 }] } });
  const shirt = { id: 'shirt', title: 'Shirt', status: 'published', variants: [
    { id: 'small', title: 'Small', sku: 'S', prices: [], manage_inventory: true, inventory_items: [item('inv-small', 0)] },
    { id: 'large', title: 'Large', sku: 'L', prices: [], manage_inventory: true, inventory_items: [item('inv-large', 4)] },
  ] };

  it('reads stock from the overlay before the replicated product', async () => {
    const pass = new Date('2026-09-24T10:42:00Z');
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [shirt], lastSyncedAt: new Date(0),
      lastStockCheckAt: pass, stockOverlay: new Map([
        ['inv-small', [{ stocked_quantity: 3, reserved_quantity: 0 }]],
        ['inv-large', [{ stocked_quantity: 2, reserved_quantity: 2 }]],
      ]) }));
    await mount();
    // The grid opens Shirt in place; the table row opens the list chooser, which shows the as-of time.
    fireEvent.click(screen.getByTestId('view-toggle-table'));
    fireEvent.click(screen.getByTestId('product-row-shirt'));
    const asOf = `as of ${formatStockSyncTime(pass)}`;
    expect(screen.getByRole('button', { name: /Small/ }).textContent).toContain(`In Stock · ${asOf}`);
    expect(screen.getByRole('button', { name: /Large/ }).textContent).toContain(`Out of Stock · ${asOf}`);
  });

  it('writes the as-of time as a German device does', async () => {
    const options = Intl.DateTimeFormat().resolvedOptions();
    const language = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ ...options, locale: 'de-DE' });
    onTestFinished(() => language.mockRestore());
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [shirt], lastSyncedAt: new Date(0),
      lastStockCheckAt: new Date('2026-09-24T10:42:00Z') }));
    await mount();
    fireEvent.click(screen.getByTestId('view-toggle-table'));
    fireEvent.click(screen.getByTestId('product-row-shirt'));
    expect(screen.getByRole('button', { name: /Large/ }).textContent).toMatch(/In Stock · as of 24\. Sept\., \d{2}:42$/);
  });

  it('reconciles stock once for each applied order with a new insufficient_stock warning', async () => {
    const short: PosOrder = { ...savedSale(), syncStatus: 'applied',
      warnings: [{ code: 'insufficient_stock', variantId: 'blue', quantity: 2 }] };
    const outbox = useOutboxContext();
    vi.mocked(useOutboxContext).mockReturnValue({ ...outbox, recent: [short, { ...short, id: 'queued', syncStatus: 'pending' }] });
    const view = await mount();
    expect(reconcileStock).toHaveBeenCalledTimes(1);
    vi.mocked(useOutboxContext).mockReturnValue({ ...outbox, recent: [{ ...short }] });
    view.rerender(<SessionProvider><ProductsScreen /></SessionProvider>);
    expect(reconcileStock).toHaveBeenCalledTimes(1);
  });
});

describe('ProductsScreen sale layout (ADR 0009)', () => {
  const button = (name: string | RegExp) => screen.getByRole('button', { name });
  const search = () => screen.queryByRole('searchbox');
  beforeEach(() => { vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt',
    status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] }] })); });

  it('at 390 wide the tender is titled Checkout Order with its reference, and its close returns to the cart', async () => {
    setWindowWidth(390, 844);
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    fireEvent.click(screen.getByRole('tab', { name: /^Cart, / }));
    await checkout();
    const title = screen.getByTestId('screen-title').getAttribute('data-title');
    const order = vi.mocked(useSale).mock.results.at(-1)!.value.order;
    expect(title).not.toBe('Checkout Order');
    expect(title).toBe(`Checkout Order ${orderReference(order)}`);
    expect(screen.queryByTestId('user-menu')).toBeNull();
    const close = screen.getByTestId('tender-close');
    expect(button('Close')).toBe(close);
    act(() => { fireEvent.click(close); });
    expect(screen.queryByRole('button', { name: 'Complete sale' })).toBeNull();
    expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00']);
    expect(screen.getByTestId('screen-title').getAttribute('data-title')).toBe('Test shop · Register 1');
    expect(screen.queryByTestId('tender-close')).toBeNull();
    expect(screen.getByTestId('user-menu')).toBeTruthy();
  });

  it('at 1280 wide the title names the store and register, through the tender, with no close', async () => {
    await mount();
    expect(screen.getByTestId('screen-title').getAttribute('data-title')).toBe('Test shop · Register 1');
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await checkout();
    expect(button('Complete sale')).toBeTruthy();
    expect(screen.getByTestId('screen-title').getAttribute('data-title')).toBe('Test shop · Register 1');
    expect(screen.queryByTestId('tender-close')).toBeNull();
    expect(screen.getByTestId('user-menu')).toBeTruthy();
  });

  it('at 1280 wide the title falls back to the connector name when the store name is blank', async () => {
    const { createPosConnector } = await import('../lib/pos-connector');
    vi.mocked(fetchStoreSettings).mockResolvedValue({ ...settings, storeName: '' });
    await mount();
    expect(screen.getByTestId('screen-title').getAttribute('data-title')).toBe(`${createPosConnector().name} · Register 1`);
  });

  it('at 360 wide adds stay on Products, the Cart tab opens the cart, Products returns, and tender and new sale take over', async () => {
    setWindowWidth(360);
    await mount();
    expect(screen.getByRole('tab', { name: 'Cart, New' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Products' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    expect(screen.getByRole('tab', { name: 'Cart, 1 item' })).toBeTruthy();
    expect(screen.getByTestId('phone-tab-cart-count').textContent).toBe('1');
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    expect(screen.getByRole('tab', { name: 'Cart, 2 items' })).toBeTruthy();
    expect(screen.getByTestId('phone-tab-cart-count').textContent).toBe('2');
    expect(search()).toBeTruthy();
    expect(screen.queryByTestId('cart-checkout')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /^Cart, / }));
    expect(cartLineCells('Shirt')).toEqual(['2', 'Shirt', '€24.00']);
    expect(screen.getByTestId('cart-checkout').textContent).toBe('Checkout €30.00');
    expect(within(screen.getByTestId('cart-footer')).queryByText('Total')).toBeNull();
    expect(search()).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Products' }));
    expect(search()).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Cart, 2 items' }));
    expect(cartLineCells('Shirt')).toEqual(['2', 'Shirt', '€24.00']);
    await checkout();
    expect(button('Complete sale')).toBeTruthy();
    expect(screen.queryByTestId('phone-tab-bar')).toBeNull();
    // TallyUI 3.14.0's tender pane has its own Cash tile: the one Cash button left is the pane's, the cart's pay button is gone.
    expect(button('Cash').closest('[data-testid="tender-pane"]')).toBeTruthy();
    expect(search()).toBeNull();
    expect(screen.queryByTestId('cart-checkout')).toBeNull();
    fireEvent.click(screen.getByTestId('tender-close'));
    await payByCard();
    fireEvent.click(button('New sale'));
    expect(screen.getByRole('tab', { name: 'Cart, New' })).toBeTruthy();
    expect(search()).toBeTruthy();
  }, 15000);

  // v2's phone header (row 17a.2): the store and register on Products and Cart, the register state only when not open.
  const title = () => screen.getByTestId('screen-title').getAttribute('data-title');
  const tab = (name: RegExp) => screen.getByRole('tab', { name });

  it('at 360 wide with an open register the title names the store and register on both tabs, with no register state', async () => {
    setWindowWidth(360);
    await mount();
    expect(title()).toBe('Test shop · Register 1');
    fireEvent.click(tab(/^Cart/));
    expect(tab(/^Cart/).getAttribute('aria-selected')).toBe('true');
    expect(title()).toBe('Test shop · Register 1');
    expect(screen.queryByTestId('header-register-state')).toBeNull();
    expect(screen.getByTestId('user-menu')).toBeTruthy();
  });

  it('at 360 wide with a closed register the header shows Closed, and pressing it opens the Cart tab', async () => {
    // A finished close leaves no session (sessions still enabled); a session whose status is 'closed' is "Close not finished".
    const fixture = openRegisterFixture({ enabled: true });
    vi.mocked(useRegister).mockReturnValue({ ...fixture, register: { ...fixture.register, session: null } });
    setWindowWidth(360);
    await mount();
    const control = screen.getByTestId('header-register-state');
    expect(control.textContent).toBe('Closed');
    expect(screen.getByRole('button', { name: 'Register: Closed' })).toBe(control);
    // A closed register opens the cart on a phone by itself, so go back to Products first: the press must bring it back.
    fireEvent.click(tab(/^Products/));
    expect(tab(/^Cart/).getAttribute('aria-selected')).toBe('false');
    act(() => { fireEvent.click(control); });
    expect(tab(/^Cart/).getAttribute('aria-selected')).toBe('true');
  });

  it('at 360 wide with a session still closed the header reads Close not finished, as the wide header does', async () => {
    const fixture = openRegisterFixture();
    vi.mocked(useRegister).mockReturnValue({ ...fixture,
      register: { ...fixture.register, session: { ...fixture.register.session!, status: 'closed' } } });
    setWindowWidth(360);
    await mount();
    expect(screen.getByTestId('header-register-state').textContent).toBe('Close not finished');
  });

  it('at 360 wide with no register chosen the header reads Choose register', async () => {
    vi.mocked(useRegister).mockReturnValue({ ...openRegisterFixture(), boundRegisterId: null });
    setWindowWidth(360);
    await mount();
    expect(screen.getByTestId('header-register-state').textContent).toBe('Choose register');
    expect(screen.getByRole('button', { name: 'Choose register' })).toBe(screen.getByTestId('header-register-state'));
  });

  it('at 1280 wide shows the catalogue and cart with no bar; the discount opens from the menu and pay is pinned', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    expect(search()).toBeTruthy();
    expect(screen.queryByTestId('phone-tab-bar')).toBeNull();
    // CartPanel's scroll region isn't a separate testID; the footer comes after the last line.
    const lastLine = cartLine('Shirt');
    expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
    expect(lastLine.compareDocumentPosition(screen.getByTestId('cart-footer')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    openMenu('Add Discount');
    fireEvent.click(within(screen.getByTestId('cart-add-discount-sheet')).getByRole('button', { name: 'Cancel' }));
    const footer = within(screen.getByTestId('cart-footer'));
    expect(footer.getByTestId('cart-checkout').textContent).toBe('Checkout €15.00');
    expect(footer.queryByText('Total')).toBeNull(); // v2's cart: the total is on Checkout, no Total row
    // The ⋮ beside Checkout holds Order details, then Void while the sale has lines and no payments.
    fireEvent.click(footer.getByRole('button', { name: 'More actions' }));
    expect(within(footer.getByTestId('cart-foot-menu')).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Order details', 'Void']);
  });

  // v2 (pos/checkout/payment-methods.mdx#close): in a browser Esc goes back one step, as the ✕ does, unless you are
  // typing in a field or a dialog is open.
  const escape = (target: Element = document.body) => act(() => { fireEvent.keyDown(target, { key: 'Escape' }); });

  it('at 390 wide Escape leaves the tender for the cart, as the close does', async () => {
    setWindowWidth(390, 844);
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    fireEvent.click(screen.getByRole('tab', { name: /^Cart, / }));
    await checkout();
    expect(button('Complete sale')).toBeTruthy();
    escape();
    expect(screen.queryByRole('button', { name: 'Complete sale' })).toBeNull();
    expect(screen.queryByTestId('tender-close')).toBeNull();
    expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00']);
  });

  it('at 1280 wide Escape leaves the tender for the cart', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await checkout();
    expect(button('Complete sale')).toBeTruthy();
    escape();
    expect(screen.queryByRole('button', { name: 'Complete sale' })).toBeNull();
    expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
  });

  it.each(['/products', '/orders', '/customers', '/reports', '/settings'])('at 1280 wide Escape on %s keeps the tender open under it', async (route) => {
    const view = await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await checkout();
    expect(button('Complete sale')).toBeTruthy();
    try {
      vi.mocked(usePathname).mockReturnValue(route);
      await act(async () => { view.rerender(<SessionProvider><ProductsScreen /><PortalHost /></SessionProvider>); });
      escape();
      vi.mocked(usePathname).mockReturnValue('/');
      await act(async () => { view.rerender(<SessionProvider><ProductsScreen /><PortalHost /></SessionProvider>); });
      expect(button('Complete sale')).toBeTruthy();
      expect(screen.queryByTestId('cart-checkout')).toBeNull();
    } finally { vi.mocked(usePathname).mockReturnValue('/'); }
  });

  it('at 1280 wide Escape back on the Sale after an area leaves the tender', async () => {
    const view = await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await checkout();
    expect(button('Complete sale')).toBeTruthy();
    try {
      vi.mocked(usePathname).mockReturnValue('/orders');
      await act(async () => { view.rerender(<SessionProvider><ProductsScreen /><PortalHost /></SessionProvider>); });
      escape();
      vi.mocked(usePathname).mockReturnValue('/');
      await act(async () => { view.rerender(<SessionProvider><ProductsScreen /><PortalHost /></SessionProvider>); });
      expect(button('Complete sale')).toBeTruthy();
      escape();
      expect(screen.queryByRole('button', { name: 'Complete sale' })).toBeNull();
      expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
    } finally { vi.mocked(usePathname).mockReturnValue('/'); }
  });

  it.each(['/products', '/orders', '/customers', '/reports', '/settings'])('at 390 wide Escape on %s keeps the tender open under it', async (route) => {
    setWindowWidth(390, 844);
    const view = await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    fireEvent.click(screen.getByRole('tab', { name: /^Cart, / }));
    await checkout();
    expect(button('Complete sale')).toBeTruthy();
    try {
      vi.mocked(usePathname).mockReturnValue(route);
      await act(async () => { view.rerender(<SessionProvider><ProductsScreen /><PortalHost /></SessionProvider>); });
      escape();
      vi.mocked(usePathname).mockReturnValue('/');
      await act(async () => { view.rerender(<SessionProvider><ProductsScreen /><PortalHost /></SessionProvider>); });
      expect(button('Complete sale')).toBeTruthy();
      expect(screen.getByTestId('tender-close')).toBeTruthy();
    } finally { vi.mocked(usePathname).mockReturnValue('/'); }
  });

  it('at 390 wide Escape back on the Sale after an area leaves the tender for the cart', async () => {
    setWindowWidth(390, 844);
    const view = await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    fireEvent.click(screen.getByRole('tab', { name: /^Cart, / }));
    await checkout();
    expect(button('Complete sale')).toBeTruthy();
    try {
      vi.mocked(usePathname).mockReturnValue('/orders');
      await act(async () => { view.rerender(<SessionProvider><ProductsScreen /><PortalHost /></SessionProvider>); });
      escape();
      vi.mocked(usePathname).mockReturnValue('/');
      await act(async () => { view.rerender(<SessionProvider><ProductsScreen /><PortalHost /></SessionProvider>); });
      expect(button('Complete sale')).toBeTruthy();
      escape();
      expect(screen.queryByRole('button', { name: 'Complete sale' })).toBeNull();
      expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00']);
      expect(screen.getByRole('tab', { name: /^Cart, / }).getAttribute('aria-selected')).toBe('true');
    } finally { vi.mocked(usePathname).mockReturnValue('/'); }
  });

  it('at 1280 wide an Escape typed in the Terminal reference field keeps the tender', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await checkout();
    pickMethod('external');
    const field = screen.getByLabelText('Terminal reference');
    act(() => { field.focus(); });
    expect(document.activeElement).toBe(field);
    escape(field);
    expect(button('Complete sale')).toBeTruthy();
  });

  it('at 1280 wide an Escape with the user sheet open closes only the sheet; a second leaves the tender', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await checkout();
    act(() => { fireEvent.click(screen.getByTestId('user-menu')); });
    expect(screen.getByTestId('cashier-sheet')).toBeTruthy();
    escape();
    expect(screen.queryByTestId('cashier-sheet')).toBeNull();
    expect(button('Complete sale')).toBeTruthy();
    escape();
    expect(screen.queryByRole('button', { name: 'Complete sale' })).toBeNull();
  });

  it('at 1280 wide Escape does nothing while the sale saves, as the disabled close; the save then shows the receipt', async () => {
    let save!: () => void;
    const record = vi.fn(() => new Promise<void>((resolve) => { save = resolve; }));
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), record });
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
    expect(record).toHaveBeenCalledTimes(1);
    const refused = 'This sale is being saved. Retry to finish it.';
    expect(screen.queryByText(refused)).toBeNull();
    escape();
    expect(button('Complete sale')).toBeTruthy();
    expect(screen.queryByTestId('cart-checkout')).toBeNull();
    // A cancelTender while saving is refused with this error: Escape must not even try.
    expect(screen.queryByText(refused)).toBeNull();
    await act(async () => { save(); });
    expect(button('Print receipt')).toBeTruthy();
  });

  it('at 390 wide Escape does not open the cancel view while the sale saves; the save then shows the receipt', async () => {
    setWindowWidth(390, 844);
    let save!: () => void;
    const record = vi.fn(() => new Promise<void>((resolve) => { save = resolve; }));
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), record });
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    fireEvent.click(screen.getByRole('tab', { name: /^Cart, / }));
    await payByCard();
    expect(record).toHaveBeenCalledTimes(1);
    escape();
    expect(screen.queryByTestId('tender-cancel-view')).toBeNull();
    expect(button('Complete sale')).toBeTruthy();
    expect(screen.queryByText('This sale is being saved. Retry to finish it.')).toBeNull();
    await act(async () => { save(); });
    expect(button('Print receipt')).toBeTruthy();
  });

  // On the phone every Checkout is pressed in the cart view, so the cart is already open; a window narrowed to a
  // phone during a wide tender is the one way in with Products the open view, and Escape still lands on the cart.
  it('Escape from a tender started wide and narrowed to 390 lands on the cart, not Products', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await checkout();
    act(() => setWindowWidth(390, 844));
    expect(screen.getByTestId('tender-close')).toBeTruthy();
    escape();
    expect(screen.queryByRole('button', { name: 'Complete sale' })).toBeNull();
    expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00']);
    expect(search()).toBeNull();
    expect(screen.getByRole('tab', { name: /^Cart, / }).getAttribute('aria-selected')).toBe('true');
  });
});

// A cashier can't act on "Failed to fetch": the status line says what it means, and the console keeps the error.
describe('ProductsScreen status line after a failed update', () => {
  const statusLine = () => screen.getByTestId('catalogue-status-row').textContent;
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { warn.mockRestore(); });

  it.each([
    ['connecting', 'Connecting'],
    ['syncing', 'Syncing'],
    ['synced', "Couldn't update"],
    ['error', "Couldn't update"],
    ['offline', 'Offline · cached catalogue'],
  ] as const)('%s with an error reads "%s", then the counts, on a desktop and a phone', async (state, words) => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ state, error: 'HTTP 500', unlisted: { count: 2, stale: true } }));
    const view = await mount();
    expect(statusLine()).toBe(`${words} · 0 products · 2 not sold in this channel (last check failed)`);
    expect(statusLine()).not.toContain('HTTP 500');
    view.unmount();
    setWindowWidth(390, 844);
    await mount();
    expect(statusLine()).toBe(`${words} · 0 products`);
    expect(statusLine()).not.toContain('HTTP 500');
  });

  it('still says "Sync error" when the update failed without an error text', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ state: 'error' }));
    await mount();
    expect(statusLine()).toBe('Sync error · 0 products');
  });

  it('writes each new error to the console once, and the same one again only after a good update', async () => {
    const written = () => warn.mock.calls.filter((call: unknown[]) => call[0] === "The catalogue couldn't be updated:").map((call: unknown[]) => call[1]);
    const view = await mount();
    const show = async (over: Partial<Replicated>) => {
      vi.mocked(useReplicatedProducts).mockReturnValue(replicated(over));
      await act(async () => { view.rerender(<SessionProvider><ProductsScreen /><PortalHost /></SessionProvider>); });
    };
    expect(written()).toEqual([]);
    await show({ state: 'offline', error: 'Failed to fetch' });
    await show({ state: 'syncing', error: 'Failed to fetch' });
    expect(written()).toEqual(['Failed to fetch']);
    await show({ state: 'error', error: 'HTTP 500' });
    expect(written()).toEqual(['Failed to fetch', 'HTTP 500']);
    await show({});
    await show({ state: 'error', error: 'HTTP 500' });
    expect(written()).toEqual(['Failed to fetch', 'HTTP 500', 'HTTP 500']);
  });
});

// v2's header "● Offline": the browser's offline event shows it at once, before any pull fails.
describe('ProductsScreen network offline header', () => {
  const setOnLine = (value: boolean) => Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => value });
  const goNetwork = (online: boolean) => act(() => { setOnLine(online); window.dispatchEvent(new Event(online ? 'online' : 'offline')); });
  const headerState = () => screen.queryByTestId('header-register-state');
  const statusLine = () => screen.getByTestId('catalogue-status-row').textContent;
  // jsdom's own getter is on Navigator.prototype; dropping the instance override restores it.
  afterEach(() => { delete (window.navigator as { onLine?: boolean }).onLine; });

  it('wide: going offline shows Offline with the sales to send and the cached catalogue, and coming back clears both', async () => {
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), state: { pending: 2, sending: false } });
    await mount();
    expect(headerState()).toBeNull();
    expect(statusLine()).toContain('Up to date');
    goNetwork(false);
    expect(headerState()?.textContent).toBe('Offline · 2 sales to send');
    expect(statusLine()).toContain('Offline · cached catalogue');
    goNetwork(true);
    expect(headerState()).toBeNull();
    expect(statusLine()).toContain('Up to date');
  });

  it('wide: an online till shows the sale awaiting store after a failed send', async () => {
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), state: { pending: 1, sending: false, nextAttemptAt: Date.now() + 5000 } });
    await mount();
    expect(within(screen.getByTestId('wide-header-register')).getByTestId('header-register-state').textContent).toBe('1 sale awaiting store');
  });

  it('phone: going offline with nothing to send shows Offline in the header', async () => {
    setWindowWidth(360);
    await mount();
    expect(headerState()).toBeNull();
    goNetwork(false);
    expect(headerState()?.textContent).toBe('Offline');
  });

  it('a till that starts with no network shows Offline in the wide header straight away', async () => {
    setOnLine(false);
    await mount();
    expect(within(screen.getByTestId('wide-header-register')).getByTestId('header-register-state').textContent).toBe('Offline');
  });

  // v2's "Device went offline" toast: after CONNECTIVITY_SETTLE_MS (5 s), closable, back after the next outage.
  const toast = () => screen.queryByTestId('offline-toast');
  it('wide: the offline toast shows after 5 s offline, closes, and shows again after the next outage', async () => {
    await mount();
    vi.useFakeTimers();
    try {
      goNetwork(false);
      expect(toast()).toBeNull();
      act(() => { vi.advanceTimersByTime(5_000); });
      expect(toast()?.textContent).toContain('Device went offline');
      expect(headerState()?.textContent).toBe('Offline');
      fireEvent.click(screen.getByTestId('offline-toast-close'));
      expect(toast()).toBeNull();
      goNetwork(true);
      goNetwork(false);
      expect(toast()).toBeNull();
      act(() => { vi.advanceTimersByTime(5_000); });
      expect(toast()?.textContent).toContain('Device went offline');
      cleanup();
    } finally { vi.useRealTimers(); }
  });

  it('wide: back online after a shown outage, Connection restored shows after 5 s and goes 3 s later', async () => {
    await mount();
    vi.useFakeTimers();
    try {
      goNetwork(false);
      act(() => { vi.advanceTimersByTime(5_000); });
      expect(toast()?.textContent).toContain('Device went offline');
      goNetwork(true);
      act(() => { vi.advanceTimersByTime(4_999); });
      expect(screen.queryByTestId('connection-restored-toast')).toBeNull();
      act(() => { vi.advanceTimersByTime(1); });
      expect(screen.getByTestId('connection-restored-toast').textContent).toBe('Connection restored');
      expect(toast()).toBeNull();
      act(() => { vi.advanceTimersByTime(3_000); });
      expect(screen.queryByTestId('connection-restored-toast')).toBeNull();
      expect(toast()).toBeNull();
      cleanup();
    } finally { vi.useRealTimers(); }
  });

  it('wide: Connection restored is hidden while the tender is open and shows back in the cart within its 3 s', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt',
      status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] }] }));
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    vi.useFakeTimers();
    try {
      goNetwork(false);
      act(() => { vi.advanceTimersByTime(5_000); });
      expect(toast()?.textContent).toContain('Device went offline');
      await checkout();
      expect(screen.getByRole('button', { name: 'Complete sale' })).toBeTruthy();
      goNetwork(true);
      act(() => { vi.advanceTimersByTime(5_000); });
      expect(screen.queryByTestId('connection-restored-toast')).toBeNull();
      act(() => { fireEvent.keyDown(document.body, { key: 'Escape' }); });
      expect(screen.getByTestId('connection-restored-toast').textContent).toBe('Connection restored');
      act(() => { vi.advanceTimersByTime(3_000); });
      expect(screen.queryByTestId('connection-restored-toast')).toBeNull();
      cleanup();
    } finally { vi.useRealTimers(); }
  });

  it('wide: a recovery whose 3 s pass inside the tender shows nothing back in the cart', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt',
      status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] }] }));
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    vi.useFakeTimers();
    try {
      goNetwork(false);
      act(() => { vi.advanceTimersByTime(5_000); });
      expect(toast()?.textContent).toContain('Device went offline');
      await checkout();
      expect(screen.getByRole('button', { name: 'Complete sale' })).toBeTruthy();
      goNetwork(true);
      act(() => { vi.advanceTimersByTime(8_000); });
      act(() => { fireEvent.keyDown(document.body, { key: 'Escape' }); });
      expect(screen.getByTestId('cart-checkout')).toBeTruthy();
      expect(screen.queryByTestId('connection-restored-toast')).toBeNull();
      act(() => { vi.advanceTimersByTime(5_000); });
      expect(screen.queryByTestId('connection-restored-toast')).toBeNull();
      cleanup();
    } finally { vi.useRealTimers(); }
  });

  it('phone: Connection restored is hidden over the Cart view and shows over Products', async () => {
    setWindowWidth(390, 844);
    await mount();
    vi.useFakeTimers();
    try {
      goNetwork(false);
      act(() => { vi.advanceTimersByTime(5_000); });
      expect(toast()?.textContent).toContain('Device went offline');
      goNetwork(true);
      fireEvent.click(screen.getByTestId('phone-tab-cart'));
      expect(screen.getByTestId('phone-tab-cart').getAttribute('aria-selected')).toBe('true');
      act(() => { vi.advanceTimersByTime(5_000); });
      expect(screen.queryByTestId('connection-restored-toast')).toBeNull();
      fireEvent.click(screen.getByTestId('phone-tab-products'));
      expect(screen.getByTestId('connection-restored-toast').textContent).toBe('Connection restored');
      cleanup();
    } finally { vi.useRealTimers(); }
  });

  it('phone: the offline toast shows over Products only, not over the Cart view', async () => {
    setWindowWidth(390, 844);
    await mount();
    vi.useFakeTimers();
    try {
      goNetwork(false);
      act(() => { vi.advanceTimersByTime(5_000); });
      expect(toast()?.textContent).toContain('Device went offline');
      fireEvent.click(screen.getByTestId('phone-tab-cart'));
      expect(screen.getByTestId('phone-tab-cart').getAttribute('aria-selected')).toBe('true');
      expect(toast()).toBeNull();
      fireEvent.click(screen.getByTestId('phone-tab-products'));
      expect(toast()?.textContent).toContain('Device went offline');
      cleanup();
    } finally { vi.useRealTimers(); }
  });

  it('wide: with the network up but the pull offline, the toast reads Website is unreachable after 5 s', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ state: 'offline' }));
    // The outage starts with the screen, so the clock is faked before mount.
    vi.useFakeTimers();
    try {
      await mount();
      expect(toast()).toBeNull();
      act(() => { vi.advanceTimersByTime(5_000); });
      expect(toast()?.textContent).toContain('Website is unreachable');
      cleanup();
    } finally { vi.useRealTimers(); }
  });
});

describe('ProductsScreen session routing', () => {
  it('redirects to login without a session', async () => {
    await mount(false);
    expect(screen.getByText('redirect:/login')).toBeTruthy();
    expect(useReplicatedProducts).not.toHaveBeenCalled();
  });
  it('clears the session and redirects to login when Sign out is pressed', async () => {
    await mount();
    fireEvent.click(signOutButton());
    fireEvent.click(screen.getByTestId('switch-confirm-confirm'));
    expect(localStorage.getItem('medusapos.session')).toBeNull();
    // The screen's own <Redirect href="/login">, with no extra navigation.
    expect(screen.getByText('redirect:/login')).toBeTruthy();
    expect(router.replace).not.toHaveBeenCalled();
  });
  it('a demo account lands back on /demo after Sign out (#196)', async () => {
    storeConfig.demo = true;
    await mount(true, false, undefined, 'cashier@demo.medusapos.com');
    fireEvent.click(signOutButton());
    fireEvent.click(screen.getByTestId('switch-confirm-confirm'));
    expect(localStorage.getItem('medusapos.session')).toBeNull();
    expect(screen.getByText('redirect:/demo')).toBeTruthy();
  });
  it('a demo email on a non-demo build still lands on /login (#196)', async () => {
    storeConfig.demo = false;
    await mount(true, false, undefined, 'cashier@demo.medusapos.com');
    fireEvent.click(signOutButton());
    fireEvent.click(screen.getByTestId('switch-confirm-confirm'));
    expect(screen.getByText('redirect:/login')).toBeTruthy();
  });
  it('signs out when product replication reports unauthorized', async () => {
    await mount();
    const [, context, onUnauthorized] = vi.mocked(useReplicatedProducts).mock.calls[0];
    expect({ ...context.headers }).toEqual({ Authorization: 'Bearer ' + JSON.parse(localStorage.getItem('medusapos.session')!).token });
    expect(context).toMatchObject({ connectorId: 'medusa', baseUrl: 'https://store.test', pricingContext: pricing.pricingContext });
    act(() => onUnauthorized());
    expect(localStorage.getItem('medusapos.session')).toBeNull();
    expect(screen.getByText('redirect:/login')).toBeTruthy();
    expect(screen.queryByTestId('user-menu')).toBeNull();
  });
});

// Sign out unmounts the sale and closes the outbox, so it waits for a pending save (the #150 review).
// outbox.test.tsx covers the same lock on the real outbox.
describe('ProductsScreen Sign out while a sale is saving', () => {
  const SALE_SAVING = 'This sale is being saved. Retry to finish it.';
  beforeEach(() => { vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt',
    status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] }] })); });
  const signedOut = () => localStorage.getItem('medusapos.session') === null;

  it.each([[false, 'Opening the other sale. Wait a moment.'], [true, SALE_SAVING]] as const)(
    'locks Sign out and hand-over while switching (saving: %s)', async (saving, message) => {
      const { useSale: realUseSale } = await vi.importActual<typeof import('@tallyui/pos')>('@tallyui/pos');
      vi.mocked(useSale).mockImplementation((...args) => ({ ...realUseSale(...args), saving, switching: true }));
      try {
        await mountFramed();
        const signOut = signOutButton(message);
        expect(signOut.getAttribute('aria-disabled')).toBe('true');
        expect(screen.getByTestId('cashier-sheet-another-account').getAttribute('aria-disabled')).toBe('true');
        fireEvent.click(signOut);
        expect(signedOut()).toBe(false);
      } finally {
        vi.mocked(useSale).mockImplementation(realUseSale);
      }
    });

  it('defers a replication 401 until the sale finishes switching', async () => {
    const { useSale: realUseSale } = await vi.importActual<typeof import('@tallyui/pos')>('@tallyui/pos');
    let switching = true;
    vi.mocked(useSale).mockImplementation((...args) => ({ ...realUseSale(...args), switching }));
    try {
      const view = await mount();
      const onUnauthorized = vi.mocked(useReplicatedProducts).mock.lastCall![2];
      act(() => onUnauthorized());
      expect(signedOut()).toBe(false);
      switching = false;
      await act(async () => { view.rerender(<SessionProvider><ProductsScreen /><PortalHost /></SessionProvider>); });
      expect(signedOut()).toBe(true);
    } finally {
      vi.mocked(useSale).mockImplementation(realUseSale);
    }
  });

  it.each(['stored', 'continue'] as const)('is disabled with the lock message during a held save and does nothing, then works once the save settles (%s)', async (settles) => {
    let save!: () => void;
    let fail!: (error: Error) => void;
    const record = vi.fn(() => new Promise<void>((resolve, reject) => { save = resolve; fail = reject; }));
    const isStored = vi.fn().mockResolvedValue(settles === 'continue');
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), record, isStored });
    await mountFramed();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await checkout();
    pickMethod('external');
    expect(signOutButton().getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(screen.getByTestId('cashier-sheet-close'));
    await act(async () => { take(); });
    expect(record).toHaveBeenCalledTimes(1);

    // Held: disabled in place, with the tender's lock message, and a press signs nothing out.
    const signOut = signOutButton(SALE_SAVING);
    expect(signOut.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(signOut);
    expect(signedOut()).toBe(false);
    expect(router.replace).not.toHaveBeenCalled();
    expect(screen.queryByText('redirect:/login')).toBeNull();
    fireEvent.click(screen.getByTestId('cashier-sheet-close'));
    // The frame's Orders, Reports and Settings stay live: they push onto the stack, over the mounted sale.
    const rail = within(screen.getByTestId('nav-rail'));
    fireEvent.click(rail.getByRole('button', { name: 'Orders' }));
    fireEvent.click(rail.getByRole('button', { name: 'Reports' }));
    fireEvent.click(rail.getByRole('button', { name: 'Settings' }));
    expect(vi.mocked(router.push).mock.calls).toEqual([['/orders'], ['/reports'], ['/settings']]);

    if (settles === 'stored') {
      await act(async () => { save(); });
      expect(screen.getByRole('button', { name: 'Print receipt' })).toBeTruthy();
      expect(screen.queryByTestId('cashier-sheet')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'New sale' }));
    } else {
      await act(async () => { fail(new Error('Storage full')); });
      const continueButton = await screen.findByRole('button', { name: 'Continue' });
      expect(isStored).toHaveBeenCalledTimes(1);
      // Confirmed stored, but still locked until Continue is pressed.
      expect(signOutButton().getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(signOutButton());
      expect(signedOut()).toBe(false);
      fireEvent.click(screen.getByTestId('cashier-sheet-close'));
      fireEvent.click(continueButton);
      expect(screen.getByText('Tap a product to start a sale')).toBeTruthy();
    }
    const unlocked = signOutButton();
    expect(unlocked.getAttribute('aria-disabled')).toBeNull();
    expect(screen.queryByText(SALE_SAVING)).toBeNull();
    fireEvent.click(unlocked);
    fireEvent.click(screen.getByTestId('switch-confirm-confirm'));
    expect(signedOut()).toBe(true);
    expect(screen.getByText('redirect:/login')).toBeTruthy();
  });

  // The central sale hold (ADR 0015): an automatic sign-out also waits for the receipt to clear.
  it('defers a replication 401 during a held save; the receipt shows and stays, and it signs out once after New sale', async () => {
    let save!: () => void;
    const record = vi.fn(() => new Promise<void>((resolve) => { save = resolve; }));
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), record });
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
    // Replication reports 401 twice while the save is held: nothing signs out or navigates.
    const onUnauthorized = vi.mocked(useReplicatedProducts).mock.lastCall![2];
    act(() => { onUnauthorized(); onUnauthorized(); });
    expect(signedOut()).toBe(false);
    expect(screen.queryByText('redirect:/login')).toBeNull();
    expect(screen.getByText('Signed out after this sale is saved')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Complete sale' })).toBeTruthy();

    await act(async () => { save(); });
    expect(screen.getByRole('button', { name: 'Print receipt' })).toBeTruthy();
    expect(signedOut()).toBe(false);
    // On the receipt, no earlier save: the wording says New sale, not "Signed out after this sale is saved" (#86 review, item 2).
    expect(screen.queryByText('Signed out after this sale is saved')).toBeNull();
    expect(screen.getByText('You\'ll be signed out when you start a new sale.')).toBeTruthy();
    expect(clearProductCache).not.toHaveBeenCalled();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'New sale' })); });
    expect(signedOut()).toBe(true);
    expect(screen.getByText('redirect:/login')).toBeTruthy();
    expect(screen.queryByText('You\'ll be signed out when you start a new sale.')).toBeNull();
    expect(clearProductCache).toHaveBeenCalledTimes(1);
  });

  it('stays disabled after a failed save that is not confirmed stored, until Retry stores it', async () => {
    const record = vi.fn().mockRejectedValueOnce(new Error('Storage full')).mockResolvedValue(undefined);
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), record, isStored: vi.fn().mockResolvedValue(false) });
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
    expect(screen.getByRole('alert').textContent).toBe('The sale could not be saved: Storage full');
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    fireEvent.click(signOutButton());
    expect(signedOut()).toBe(false);
    expect(router.replace).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('cashier-sheet-close'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(screen.getByRole('button', { name: 'Print receipt' })).toBeTruthy();
    expect(screen.queryByTestId('cashier-sheet')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'New sale' }));
    fireEvent.click(signOutButton());
    fireEvent.click(screen.getByTestId('switch-confirm-confirm'));
    expect(signedOut()).toBe(true);
  });

  // TallyUI #161: while a save is in flight and unconfirmed, useSale re-asks isStored every 5 s (HUNG_SAVE_CHECK_MS),
  // through this app's own wiring (no hungSaveCheckMs). The outbox record doesn't settle until the test settles it: a
  // hung insert. The real SessionProvider and OutboxProvider hold sign-out on it, over a stand-in for TallyUI's
  // useOrderOutbox whose savesInFlight counts its record calls not yet settled, as TallyUI's does (#163).
  let settle: { resolve: () => void; reject: (error: Error) => void };
  let hungSession: ReturnType<typeof useSession>;
  let hungOutbox: ReturnType<typeof useOutboxContext>;
  function HungSessionProbe() { hungSession = useSession(); return null; }
  function HungOutboxProbe() { hungOutbox = useOutboxContext(); return null; }
  const hungTree = () => <SessionProvider><HungSessionProbe />
    <OutboxProvider><HungOutboxProbe /><ProductsScreen /><PortalHost /></OutboxProvider></SessionProvider>;
  let hungView: ReturnType<typeof render>;
  async function hungSale(isStored: (order: PosOrder) => Promise<boolean>) {
    const record = vi.fn((_order: PosOrder) => new Promise<void>((resolve, reject) => { settle = { resolve, reject }; }));
    vi.mocked(useOrderOutbox).mockImplementation(function useHungOutbox() {
      const [savesInFlight, setSavesInFlight] = useState(0);
      // Not null: these tests are about the hung-save mechanics, not the order-store-open gate (#86 review, item 5).
      return { orders: { eventBulks$: NEVER } as never, state: { pending: 0, sending: false }, recent: [], savesInFlight, stuckCommandIds: [], isStored,
        flush: vi.fn().mockResolvedValue(undefined), requeue: vi.fn().mockResolvedValue(0), discard: vi.fn(), markAttentionHandled: vi.fn().mockResolvedValue(true), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined),
        async record(order: PosOrder) {
          setSavesInFlight((count) => count + 1);
          try { await record(order); } finally { setSavesInFlight((count) => count - 1); }
        } };
    });
    vi.mocked(useOutboxContext).mockImplementation(realOutbox.useOutboxContext);
    saveSession(localStorage, { baseUrl: 'https://store.test', email: 'admin@store.test',
      token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature` });
    await act(async () => { hungView = render(hungTree()); });
    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
    expect(record).toHaveBeenCalledTimes(1);
    return record.mock.calls[0][0];
  }
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const signOutDisabled = () => {
    const disabled = signOutButton().getAttribute('aria-disabled');
    fireEvent.click(screen.getByTestId('cashier-sheet-close'));
    return disabled;
  };
  /** Continue on a hung save confirmed stored at the first 5 s check: the new sale shows, Sign out waits for the old save. */
  async function continuePastHungSave() {
    await advance(5000);
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getByText('Tap a product to start a sale')).toBeTruthy();
    const signOut = signOutButton(EARLIER_SALE_SAVING);
    expect(signOut.getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByText(SALE_SAVING)).toBeNull();
    fireEvent.click(signOut);
    expect(signedOut()).toBe(false);
    expect(screen.queryByText('redirect:/login')).toBeNull();
  }

  // Walks a 10 s hung save through several screens; on CI it runs near 4.6 s.
  it('offers Continue with no tap once a hung save is confirmed stored; Continue starts a new sale, and Sign out waits for that save', async () => {
    const isStored = vi.fn<(order: PosOrder) => Promise<boolean>>().mockResolvedValueOnce(false).mockResolvedValue(true);
    try {
      const saved = await hungSale(isStored);
      await advance(4999);
      expect(isStored).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
      expect(signOutDisabled()).toBe('true');
      // The first check, at 5 s, answers not stored yet; the next, at 10 s, confirms it.
      await advance(1);
      expect(isStored).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
      await advance(5000);
      expect(isStored).toHaveBeenCalledTimes(2);
      expect(isStored).toHaveBeenLastCalledWith(saved);
      const continueButton = screen.getByRole('button', { name: 'Continue' });
      // Confirmed stored, but still locked until Continue is pressed.
      expect(signOutDisabled()).toBe('true');
      fireEvent.click(signOutButton());
      expect(signedOut()).toBe(false);
      fireEvent.click(screen.getByTestId('cashier-sheet-close'));
      fireEvent.click(continueButton);
      expect(screen.getByText('Tap a product to start a sale')).toBeTruthy();
      // The #85 review: the abandoned save is still in flight, and RxDB's close would wait on it, so Sign out stays
      // locked, described as an earlier sale's. The next sale isn't held.
      expect(signOutButton(EARLIER_SALE_SAVING).getAttribute('aria-disabled')).toBe('true');
      expect(screen.queryByText(SALE_SAVING)).toBeNull();
      fireEvent.click(signOutButton());
      expect(signedOut()).toBe(false);
      fireEvent.click(screen.getByTestId('cashier-sheet-close'));
      fireEvent.click(screen.getByTestId('product-tile-Shirt'));
      expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
      // The poll has stopped.
      await advance(15000);
      expect(isStored).toHaveBeenCalledTimes(2);
      expect(signOutDisabled()).toBe('true');
      // Once the old save settles, Sign out is released and works.
      await act(async () => { settle.resolve(); });
      expect(signOutDisabled()).toBeNull();
      expect(screen.queryByText(EARLIER_SALE_SAVING)).toBeNull();
      // Sign out parks a cart first, and this harness has no drafts to park it in.
      fireEvent.click(within(screen.getByTestId('cart-footer')).getByRole('button', { name: 'More actions' })); fireEvent.click(screen.getByRole('menuitem', { name: 'Void' }));
      await act(async () => { fireEvent.click(screen.getByTestId('cart-void-confirm')); });
      fireEvent.click(signOutButton());
      fireEvent.click(screen.getByTestId('switch-confirm-confirm'));
      expect(signedOut()).toBe(true);
      expect(screen.getByText('redirect:/login')).toBeTruthy();
      cleanup();
    } finally { vi.useRealTimers(); }
  }, 15_000);

  it('keeps a deferred 401 pending past Continue while the abandoned hung save is in flight, then signs out once it settles', async () => {
    try {
      await hungSale(vi.fn().mockResolvedValue(true));
      act(() => { vi.mocked(useReplicatedProducts).mock.lastCall![2](); });
      expect(screen.getByText('Signed out after this sale is saved')).toBeTruthy();
      await continuePastHungSave();
      expect(clearProductCache).not.toHaveBeenCalled();
      await advance(15000);
      expect(signedOut()).toBe(false);
      await act(async () => { settle.resolve(); });
      expect(signedOut()).toBe(true);
      expect(screen.getByText('redirect:/login')).toBeTruthy();
      expect(clearProductCache).toHaveBeenCalledTimes(1);
      cleanup();
    } finally { vi.useRealTimers(); }
  });

  it('releases Sign out when the abandoned hung save rejects late, after Continue', async () => {
    try {
      await hungSale(vi.fn().mockResolvedValue(true));
      await continuePastHungSave();
      await act(async () => { settle.reject(new Error('Storage full')); });
      // The new sale carries on, with no error from the old one.
      expect(screen.getByText('Tap a product to start a sale')).toBeTruthy();
      expect(screen.queryByText(/could not be saved/)).toBeNull();
      expect(signOutDisabled()).toBeNull();
      fireEvent.click(signOutButton());
      fireEvent.click(screen.getByTestId('switch-confirm-confirm'));
      expect(signedOut()).toBe(true);
      cleanup();
    } finally { vi.useRealTimers(); }
  });

  it('offers no Continue while a hung save is never confirmed stored, and Sign out stays locked', async () => {
    const isStored = vi.fn<(order: PosOrder) => Promise<boolean>>().mockResolvedValue(false);
    try {
      await hungSale(isStored);
      await advance(15000);
      expect(isStored).toHaveBeenCalledTimes(3);
      expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Complete sale' })).toBeTruthy();
      expect(signOutButton(SALE_SAVING).getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(signOutButton());
      expect(signedOut()).toBe(false);
      expect(screen.queryByText('redirect:/login')).toBeNull();
      cleanup();
    } finally { vi.useRealTimers(); }
  });

  // (d) The #85 re-review's gap: store settings that unmount the sale screen after Continue release its sale hold, but
  // the saves hold is OutboxProvider's, so an automatic sign-out still waits for the abandoned save.
  it('keeps an automatic sign-out waiting on the abandoned hung save after store settings unmount the sale, then signs out once it settles', async () => {
    try {
      await hungSale(vi.fn().mockResolvedValue(true));
      await continuePastHungSave();
      vi.mocked(useStoreSettings).mockReturnValue({ state: 'unsupported' });
      await act(async () => { hungView.rerender(hungTree()); });
      expect(screen.getByText('This store can\'t supply its settings to the till')).toBeTruthy();
      expect(screen.queryByTestId('user-menu')).toBeNull();
      // (g) #86 review, item 1: the earlier-sale note shows above the settings screen too, not only the sale screen.
      expect(screen.getByText(EARLIER_SALE_SAVING)).toBeTruthy();
      act(() => { hungSession.reportUnauthorized(); });
      expect(hungOutbox.savesInFlight).toBe(1);
      expect(hungSession.signOutDeferred).toBe(true);
      expect(signedOut()).toBe(false);
      expect(screen.getByText('An earlier sale is still being saved. You\'ll be signed out once it\'s saved.')).toBeTruthy();
      await advance(15000);
      expect(hungOutbox.savesInFlight).toBe(1);
      expect(signedOut()).toBe(false);
      expect(screen.queryByText('redirect:/login')).toBeNull();
      expect(clearProductCache).not.toHaveBeenCalled();

      await act(async () => { settle.resolve(); });
      expect(hungOutbox.savesInFlight).toBe(0);
      expect(signedOut()).toBe(true);
      expect(screen.getByText('redirect:/login')).toBeTruthy();
      expect(clearProductCache).toHaveBeenCalledTimes(1);
      cleanup();
    } finally { vi.useRealTimers(); }
  });

  // (e) Sign out's lock, shown: the visible note under the header, not the lock reason in the sheet.
  it.each(['without', 'with'] as const)('shows why Sign out is locked after Continue on a hung save (%s a deferred 401) until the save settles', async (deferred) => {
    const DEFERRED_NOTE = 'An earlier sale is still being saved. You\'ll be signed out once it\'s saved.';
    const visible = (text: string) => screen.queryByText(text, { ignore: '[data-testid="user-sheet-locked"], script, style' });
    try {
      await hungSale(vi.fn().mockResolvedValue(true));
      expect(visible(EARLIER_SALE_SAVING)).toBeNull();
      await continuePastHungSave();
      expect(visible(EARLIER_SALE_SAVING)!.closest('[data-print="hide"]')).toBeTruthy();
      expect(visible(DEFERRED_NOTE)).toBeNull();
      expect(screen.queryByText('Signed out after this sale is saved')).toBeNull();
      if (deferred === 'with') {
        act(() => { hungSession.reportUnauthorized(); });
        expect(visible(EARLIER_SALE_SAVING)).toBeNull();
        expect(visible(DEFERRED_NOTE)).toBeTruthy();
        expect(screen.queryByText('Signed out after this sale is saved')).toBeNull();
      }
      // The sheet still explains the lock.
      expect(signOutButton(EARLIER_SALE_SAVING)).toBeTruthy();

      await act(async () => { settle.resolve(); });
      expect(visible(EARLIER_SALE_SAVING)).toBeNull();
      expect(visible(DEFERRED_NOTE)).toBeNull();
      expect(signedOut()).toBe(deferred === 'with');
      if (deferred === 'without') expect(signOutDisabled()).toBeNull();
      cleanup();
    } finally { vi.useRealTimers(); }
  });
});

// Settings → Scanner's minChars is the Products search's minCodeLength (ADR 0016, TallyUI #148).
describe('ProductsScreen search minCodeLength', () => {
  beforeEach(() => { vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt',
    status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'AB123', prices: [{ amount: 12, currency_code: 'eur' }] }] }] })); });

  it.each([[6, false], [3, true]])('with minChars %i, Enter on the 5-character code "AB123" adds the product: %s', async (minChars, adds) => {
    saveScannerSettings(localStorage, 'https://store.test', { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 100, minChars });
    await mount();
    const search = screen.getByRole('searchbox') as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'AB123' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    if (adds) {
      expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
      expect(search.value).toBe('');
    } else {
      // No code lookup: the text stays a search, still showing its match, and the cart stays empty.
      expect(screen.queryByRole('button', { name: 'Edit quantity of Shirt' })).toBeNull();
      expect(screen.getByText('Tap a product to start a sale')).toBeTruthy();
      expect(search.value).toBe('AB123');
      expect(screen.getByTestId('product-tile-Shirt')).toBeTruthy();
    }
  });
});

describe('ProductsScreen search code miss', () => {
  beforeEach(async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt',
      status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'AB123', prices: [{ amount: 12, currency_code: 'eur' }] }] }] }));
    saveScannerSettings(localStorage, 'https://store.test', { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 100, minChars: 3 });
    await mount();
  });

  describe('UPC-A twin', () => {
    beforeEach(async () => {
      cleanup();
      vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
        variants: [{ id: 'blue', title: 'Blue', barcode: '036000291452', prices: [{ amount: 12, currency_code: 'eur' }] }] }] }));
      await mount();
    });

    it('adds the barcode twin on Enter and shows the Added toast', () => {
      const search = screen.getByRole('searchbox');
      fireEvent.change(search, { target: { value: '0036000291452' } });
      fireEvent.keyDown(search, { key: 'Enter' });
      expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
      expect(screen.getByTestId('scan-toast').textContent).toContain('Added to cart');
      expect(screen.queryByText('Barcode not found')).toBeNull();
    });
  });

  it('Enter on an unknown code shows the Barcode not found toast and keeps the code in the box', () => {
    const search = screen.getByRole('searchbox') as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'NOPE1' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    const toast = screen.getByTestId('scan-toast');
    expect(toast.textContent).toContain('Barcode not found');
    expect(toast.textContent).toContain('NOPE1 — not in this store');
    expect(search.value).toBe('NOPE1');
    expect(screen.queryByRole('button', { name: 'Edit quantity of Shirt' })).toBeNull();
  });

  it('Enter on an unknown code offline keeps the search and offers database status', async () => {
    cleanup();
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ state: 'offline', products: [{ id: 'shirt', title: 'Shirt',
      status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'AB123', prices: [{ amount: 12, currency_code: 'eur' }] }] }] }));
    await mount();
    const search = screen.getByRole('searchbox') as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'NOPE1' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    const toast = screen.getByTestId('scan-toast');
    expect(toast.textContent).toContain('Scanning unavailable');
    expect(toast.textContent).toContain('NOPE1 — Not on this device, and the store can’t be searched while offline');
    expect(search.value).toBe('NOPE1');
    fireEvent.click(screen.getByTestId('scan-toast-view-status'));
    expect(router.push).toHaveBeenCalledExactlyOnceWith({ pathname: '/health', params: { section: 'database' } });
    expect(screen.queryByTestId('scan-toast')).toBeNull();
  });

  it.each([
    ['syncing', 'Products are still loadingNOPE1 — not on this device yet. Scan it again in a moment'],
    ['error', 'Scanning unavailableNOPE1 — Not on this device, and the last product update failedView status'],
  ] as const)('Enter on an unknown code while %s says so and keeps the search', async (state, text) => {
    const { products } = vi.mocked(useReplicatedProducts).mock.results.at(-1)!.value as Replicated;
    cleanup();
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ state, products }));
    await mount();
    const search = screen.getByRole('searchbox') as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'NOPE1' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(screen.getByTestId('scan-toast').textContent).toBe(text);
    expect(search.value).toBe('NOPE1');
  });

  it('Enter on a product name shows no toast and keeps the search', () => {
    const search = screen.getByRole('searchbox') as HTMLInputElement;
    for (const term of ['Shirt', 'shir']) {
      fireEvent.change(search, { target: { value: term } });
      fireEvent.keyDown(search, { key: 'Enter' });
      expect(screen.queryByTestId('scan-toast')).toBeNull();
      expect(search.value).toBe(term);
    }
  });

  it('Enter straight after a search that matched shows the toast for an unknown code', () => {
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'Shi' } });
    fireEvent.change(search, { target: { value: 'ZZ999' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    const toast = screen.getByTestId('scan-toast');
    expect(toast.textContent).toContain('Barcode not found');
    expect(toast.textContent).toContain('ZZ999 — not in this store');
  });

  it("Enter on a known code adds the product and shows v2's added toast", () => {
    const search = screen.getByRole('searchbox') as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'AB123' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
    expect(search.value).toBe('');
    expect(screen.getByTestId('scan-toast').textContent).toContain('Added to cart');
    expect(screen.getByTestId('scan-toast').textContent).toContain('Shirt');
  });

  it('Enter on text shorter than minCodeLength shows no toast', () => {
    const search = screen.getByRole('searchbox') as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'NO' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(screen.queryByTestId('scan-toast')).toBeNull();
    expect(search.value).toBe('NO');
  });
});

// Settings → Scanner's prefix and suffix come off before the search's Enter code lookup, as v2 (AUDIT 25).
describe('ProductsScreen search scanner prefix and suffix', () => {
  beforeEach(() => { vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt',
    status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'AB123', prices: [{ amount: 12, currency_code: 'eur' }] }] }] })); });

  async function enter(settings: { prefix: string; suffix: string; minChars?: number }, text: string) {
    saveScannerSettings(localStorage, 'https://store.test', { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 100, minChars: 3, ...settings });
    await mount();
    const search = screen.getByRole('searchbox') as HTMLInputElement;
    fireEvent.change(search, { target: { value: text } });
    fireEvent.keyDown(search, { key: 'Enter' });
    return search;
  }

  it('Enter on "#AB123!" with prefix "#" and suffix "!" adds the product and clears the box', async () => {
    const search = await enter({ prefix: '#', suffix: '!' }, '#AB123!');
    expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
    expect(search.value).toBe('');
  });

  it('Enter on "#NOPE1!" names the bare code in the Barcode not found toast and adds nothing', async () => {
    await enter({ prefix: '#', suffix: '!' }, '#NOPE1!');
    const toast = screen.getByTestId('scan-toast');
    expect(toast.textContent).toContain('Barcode not found');
    expect(toast.textContent).toContain('NOPE1 — not in this store');
    expect(toast.textContent).not.toContain('#');
    expect(toast.textContent).not.toContain('!');
    expect(screen.queryByRole('button', { name: 'Edit quantity of Shirt' })).toBeNull();
  });

  it('Enter on "#AB123" with prefix "#" and no suffix adds the product', async () => {
    await enter({ prefix: '#', suffix: '' }, '#AB123');
    expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
  });

  it('Enter on "#AB123!" with no prefix or suffix (the default) adds nothing', async () => {
    await enter({ prefix: '', suffix: '' }, '#AB123!');
    expect(screen.queryByRole('button', { name: 'Edit quantity of Shirt' })).toBeNull();
    expect(screen.getByText('Tap a product to start a sale')).toBeTruthy();
  });

  it('minChars counts the stripped code: "#AB123!" is 5 characters after stripping, below 6, so no lookup', async () => {
    await enter({ prefix: '#', suffix: '!', minChars: 6 }, '#AB123!');
    expect(screen.queryByRole('button', { name: 'Edit quantity of Shirt' })).toBeNull();
    expect(screen.getByText('Tap a product to start a sale')).toBeTruthy();
    expect(screen.queryByTestId('scan-toast')).toBeNull();
  });
});

// v2's camera scan (web): the Use camera setting (on by default) draws TU's camera button beside the search.
// It needs a camera API (stubbed in jsdom), and it is drawn
// only while the Sale's cart is in front, so the camera stops under an area.
describe('ProductsScreen camera scan', () => {
  function supportedBrowser() {
    vi.stubGlobal('BarcodeDetector', class { async detect() { return []; } });
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => ({}) } });
  }
  const cameraOn = () => saveScannerSettings(localStorage, 'https://store.test', { ...DEFAULT_SCANNER_SETTINGS, camera: true });
  afterEach(() => { Reflect.deleteProperty(navigator, 'mediaDevices'); vi.mocked(usePathname).mockReturnValue('/'); });

  describe('native (iOS)', () => {
    const original = Platform.OS;
    beforeEach(() => {
      Platform.OS = 'ios';
      nativeCamera.on = true;
      cameraOn();
      vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt',
        status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'AB123', prices: [{ amount: 12, currency_code: 'eur' }] }] }] }));
    });
    afterEach(() => { Platform.OS = original; });

    it('on iOS a native camera decode adds the line through the scan handler, with the scan toast', async () => {
      permissions.mockReturnValue([{ granted: true, canAskAgain: true }, vi.fn()]);
      await mountWithHub();
      fireEvent.click(screen.getByTestId('camera-scan-button'));
      expect(screen.getByTestId('scanner-viewfinder')).toBeTruthy();
      act(() => { recordCamera.mock.lastCall![0].onBarcodeScanned({ data: 'AB123', type: 'ean13' }); });
      expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
      const toast = screen.getByTestId('scan-toast');
      expect(toast.textContent).toContain('Added to cart');
      expect(toast.textContent).toContain('Shirt');
    });

    it('shows the device-only scan note when the products pull is offline', async () => {
      permissions.mockReturnValue([{ granted: true, canAskAgain: true }, vi.fn()]);
      vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ state: 'offline' }));
      await mountWithHub();
      fireEvent.click(screen.getByTestId('camera-scan-button'));
      expect(screen.getByTestId('camera-scanner-readiness').textContent).toBe('Offline — only products already on this device will scan.');
    });

    it('says the sync is still starting until the first products are here', async () => {
      permissions.mockReturnValue([{ granted: true, canAskAgain: true }, vi.fn()]);
      vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ state: 'syncing', products: [] }));
      const till = await mountWithHub();
      fireEvent.click(screen.getByTestId('camera-scan-button'));
      expect(screen.getByTestId('camera-scanner-readiness').textContent).toBe('Sync is still starting — some products may not be found yet.');
      vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ state: 'syncing', products: [{ id: 'shirt', title: 'Shirt',
        status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'AB123', prices: [{ amount: 12, currency_code: 'eur' }] }] }] }));
      await till.rerender();
      expect(screen.queryByTestId('camera-scanner-readiness')).toBeNull();
    });

    it('with products synced, shows the note only while the open scanner is offline', async () => {
      permissions.mockReturnValue([{ granted: true, canAskAgain: true }, vi.fn()]);
      await mountWithHub();
      fireEvent.click(screen.getByTestId('camera-scan-button'));
      expect(screen.getByTestId('scanner-viewfinder')).toBeTruthy();
      expect(screen.queryByTestId('camera-scanner-readiness')).toBeNull();
      act(() => { window.dispatchEvent(new Event('offline')); });
      expect(screen.getByTestId('camera-scanner-readiness').textContent).toBe('Offline — only products already on this device will scan.');
      act(() => { window.dispatchEvent(new Event('online')); });
      expect(screen.getByTestId('scanner-viewfinder')).toBeTruthy();
      expect(screen.queryByTestId('camera-scanner-readiness')).toBeNull();
    });

    it('on iOS the scanner asks for the camera until permission is granted', async () => {
      const requestPermission = vi.fn().mockResolvedValue(undefined);
      permissions.mockReturnValue([{ granted: false, canAskAgain: true }, requestPermission]);
      await mountWithHub();
      fireEvent.click(screen.getByTestId('camera-scan-button'));
      expect(screen.getByTestId('camera-permission-request')).toBeTruthy();
      expect(screen.queryByTestId('scanner-viewfinder')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Allow camera' }));
      expect(requestPermission).toHaveBeenCalledTimes(1);
    });
  });

  it('with nothing saved, the Sale shows the camera button on a supported browser', async () => {
    supportedBrowser();
    await mount();
    expect(screen.getByRole('searchbox')).toBeTruthy();
    expect(screen.getByTestId('camera-scan-button')).toBeTruthy();
  });

  it('with the camera setting saved off, the Sale draws no camera button', async () => {
    supportedBrowser();
    saveScannerSettings(localStorage, 'https://store.test', { ...DEFAULT_SCANNER_SETTINGS, camera: false });
    await mount();
    expect(screen.getByRole('searchbox')).toBeTruthy();
    expect(screen.queryByTestId('camera-scan-button')).toBeNull();
  });

  it('with it on, on the web, the camera button shows beside the search', async () => {
    supportedBrowser();
    cameraOn();
    await mount();
    expect(screen.getByTestId('camera-scan-button')).toBeTruthy();
  });

  it('with it on, on iOS, the camera button shows without a BarcodeDetector', async () => {
    const original = Platform.OS;
    Platform.OS = 'ios';
    try {
      cameraOn();
      await mount();
      expect(screen.getByTestId('camera-scan-button')).toBeTruthy();
    } finally { Platform.OS = original; }
  });

  it('with it on but no BarcodeDetector in the browser, the camera button shows', async () => {
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => ({}) } });
    cameraOn();
    await mount();
    expect(screen.getByRole('searchbox')).toBeTruthy();
    expect(screen.getByTestId('camera-scan-button')).toBeTruthy();
  });

  it('with it on but no camera API in the browser, no camera button', async () => {
    cameraOn();
    await mount();
    expect(screen.getByRole('searchbox')).toBeTruthy();
    expect(screen.queryByTestId('camera-scan-button')).toBeNull();
  });

  it('with it on and supported, no camera button while an area is over the Sale', async () => {
    supportedBrowser();
    cameraOn();
    vi.mocked(usePathname).mockReturnValue('/orders');
    await mount();
    expect(screen.getByRole('searchbox')).toBeTruthy();
    expect(screen.queryByTestId('camera-scan-button')).toBeNull();
  });

  // A count makes catalogue-area inert, so an open scanner could be neither closed nor used: no camera then.
  it.each([['open', true], ['counting', false]] as const)('with it on and supported, session status %s draws the camera button: %s', async (status, shown) => {
    supportedBrowser();
    cameraOn();
    const fixture = openRegisterFixture();
    vi.mocked(useRegister).mockReturnValue({ ...fixture, register: { ...fixture.register, session: { ...fixture.register.session!, status } } });
    await mount();
    expect(screen.getByRole('searchbox')).toBeTruthy();
    expect(screen.queryByTestId('camera-scan-button') !== null).toBe(shown);
  });
});

// The #82 review: every sign-out path honours SessionProvider's sale hold, through the real provider and screen.
describe('ProductsScreen: every sign-out waits for a saving sale', () => {
  const NOTE = 'Signed out after this sale is saved';
  const jwt = (exp: number) => `header.${btoa(JSON.stringify({ exp }))}.signature`;
  const inADay = () => jwt(Math.floor(Date.now() / 1000) + 86400);
  let context: ReturnType<typeof useSession>;
  function SessionProbe() { context = useSession(); return null; }
  let reject!: (error: Error) => void;
  const held = () => new Promise<never>((_resolve, fail) => { reject = fail; });
  const signedIn = () => localStorage.getItem('medusapos.session') !== null;
  const button = (name: string) => screen.getByRole('button', { name });
  beforeEach(() => { vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt',
    status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] }] })); });
  afterEach(() => { vi.mocked(refreshSession).mockReset(); vi.mocked(login).mockReset(); });

  it('builds a new connector for each store session and keeps it for the whole session', async () => {
    saveSession(localStorage, { baseUrl: 'https://store.test', email: 'admin@store.test', token: inADay() });
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(<SessionProvider><SessionProbe /><ProductsScreen /></SessionProvider>); });
    const a = vi.mocked(useReplicatedProducts).mock.lastCall![0];

    await act(async () => { view.rerender(<SessionProvider><SessionProbe /><ProductsScreen /></SessionProvider>); });
    expect(vi.mocked(useReplicatedProducts).mock.lastCall![0]).toBe(a);
    const renewed = jwt(Math.floor(Date.now() / 1000) + 2 * 86400);
    vi.mocked(login).mockResolvedValue({ baseUrl: 'https://store.test', email: 'admin@store.test', token: renewed });
    await act(async () => { await context.signIn('https://store.test', 'admin@store.test', 'password'); });
    expect(context.session?.token).toBe(renewed);
    expect(vi.mocked(useReplicatedProducts).mock.lastCall![0]).toBe(a);

    act(() => { context.signOut(); });
    expect(screen.getByText('redirect:/login')).toBeTruthy();
    await act(async () => { await context.signIn('https://store.test', 'admin@store.test', 'password'); });
    const b = vi.mocked(useReplicatedProducts).mock.lastCall![0];
    expect(b).not.toBe(a);
  });

  async function mountTill(token = inADay()) {
    saveSession(localStorage, { baseUrl: 'https://store.test', email: 'admin@store.test', token });
    await act(async () => { render(<SessionProvider><SessionProbe /><ProductsScreen /><PortalHost /></SessionProvider>); });
  }
  it('leaves automatic receipt printing off for the next cashier on the same till', async () => {
    await mountTill();
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    fireEvent.click(screen.getByTestId('cart-settings-auto-print-receipt'));
    expect(screen.getByTestId('cart-settings-auto-print-receipt').getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByTestId('cart-settings-close'));
    act(() => { context.signOut(); });
    const session = { baseUrl: 'https://store.test', email: 'ben@store.test', token: inADay() };
    vi.mocked(login).mockResolvedValue(session);
    await act(async () => { await context.signIn(session.baseUrl, session.email, 'password'); });
    fireEvent.click(screen.getByTestId('cart-settings-button'));
    expect(screen.getByTestId('cart-settings-auto-print-receipt').getAttribute('aria-checked')).toBe('false');
  });
  it('resumes a stopped product pull after the session is renewed in place, never on mount', async () => {
    const resumePull = vi.fn();
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({
      pullNotice: { code: 'unauthorized', since: 0, fixedBy: 'till' }, resumePull,
    }));
    await mountTill();
    expect(resumePull).not.toHaveBeenCalled();
    const renewed = jwt(Math.floor(Date.now() / 1000) + 2 * 86400);
    vi.mocked(login).mockResolvedValue({ baseUrl: 'https://store.test', email: 'admin@store.test', token: renewed });
    await act(async () => { await context.signIn('https://store.test', 'admin@store.test', 'password'); });
    expect(context.session?.token).toBe(renewed);
    expect(resumePull).toHaveBeenCalledTimes(1);
  });

  it('a token renewed in place keeps the same sync context and onUnauthorized, so catalogue sync never restarts; requests read the new token', async () => {
    await mountTill();
    const [, syncContext, onUnauthorized] = vi.mocked(useReplicatedProducts).mock.calls[0];
    const renewed = jwt(Math.floor(Date.now() / 1000) + 2 * 86400);
    vi.mocked(login).mockResolvedValue({ baseUrl: 'https://store.test', email: 'admin@store.test', token: renewed });
    await act(async () => { await context.signIn('https://store.test', 'admin@store.test', 'password'); });
    const [, latestContext, latestOnUnauthorized] = vi.mocked(useReplicatedProducts).mock.lastCall!;
    expect(latestContext).toBe(syncContext);
    expect(latestOnUnauthorized).toBe(onUnauthorized);
    expect(syncContext.headers.Authorization).toBe('Bearer ' + renewed);
  });

  /** Tenders the shirt by card; the first save fails and isn't stored, the retry stores it. */
  async function failedSave(token?: string) {
    const record = vi.fn().mockRejectedValueOnce(new Error('Storage full')).mockResolvedValue(undefined);
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), record, isStored: vi.fn().mockResolvedValue(false) });
    await mountTill(token);
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
    expect(screen.getByRole('alert').textContent).toBe('The sale could not be saved: Storage full');
  }

  const paths: Record<string, { token?: () => string; arm?: () => void; request: () => void }> = {
    // Disabled while saving (a press does nothing); the request it would make is the context's signOut.
    'the Sign out button': { request: () => { fireEvent.click(signOutButton()); fireEvent.click(screen.getByTestId('cashier-sheet-close')); context.signOut(); } },
    'a product replication 401': { request: () => vi.mocked(useReplicatedProducts).mock.lastCall![2]() },
    'the capabilities check': {
      arm: () => { capabilities.mockImplementation(held); },
      request: () => reject(new SignInError('invalid_credentials', 'Token expired', 401)),
    },
    'the store-settings fetch': {
      // Only the mount-time read is held; the Checkout re-read (#762) resolves normally.
      arm: () => { vi.mocked(fetchStoreSettings).mockImplementationOnce(held); },
      request: () => reject(new StoreSettingsError('unauthorized', 'Please sign in again.')),
    },
    'a refresh refused with invalid_credentials': {
      token: () => jwt(Math.floor(Date.now() / 1000) + 3600),
      arm: () => { vi.mocked(refreshSession).mockImplementation(held); },
      request: () => reject(new LoginError('invalid_credentials', 'Token expired')),
    },
  };

  it.each(Object.keys(paths))('%s: deferred during a failed save, then signs out once after Retry and New sale', async (name) => {
    const path = paths[name];
    path.arm?.();
    await failedSave(path.token?.());
    if (name === 'the Sign out button') fireEvent.click(screen.getByTestId('user-menu'));
    await act(async () => { path.request(); });
    // The sale stays mounted on its tender, and the session stays.
    expect(button('Retry')).toBeTruthy();
    expect(signedIn()).toBe(true);
    expect(screen.queryByText('redirect:/login')).toBeNull();
    expect(screen.getByText(NOTE)).toBeTruthy();

    await act(async () => { fireEvent.click(button('Retry')); });
    expect(button('Print receipt')).toBeTruthy();
    expect(signedIn()).toBe(true);
    expect(clearProductCache).not.toHaveBeenCalled();

    await act(async () => { fireEvent.click(button('New sale')); });
    expect(signedIn()).toBe(false);
    expect(screen.getByText('redirect:/login')).toBeTruthy();
    expect(clearProductCache).toHaveBeenCalledTimes(1);
  });

  // The #82 re-review: the sale screen can unmount for other reasons (LiveTabGate's park, a blocking storage prompt).
  // Its release must not run the pending sign-out then; the next mounted sale screen's release does.
  it('keeps a deferred sign-out pending when the sale screen unmounts mid-save, and runs it once a sale screen remounts', async () => {
    const record = vi.fn(() => new Promise<void>(() => {}));
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), record });
    const Root = ({ sale }: { sale: boolean }) => <SessionProvider><SessionProbe />{sale ? <ProductsScreen /> : null}</SessionProvider>;
    saveSession(localStorage, { baseUrl: 'https://store.test', email: 'admin@store.test', token: inADay() });
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(<Root sale />); });
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
    act(() => { vi.mocked(useReplicatedProducts).mock.lastCall![2](); });
    expect(screen.getByText(NOTE)).toBeTruthy();

    await act(async () => { view.rerender(<Root sale={false} />); });
    expect(signedIn()).toBe(true);
    expect(clearProductCache).not.toHaveBeenCalled();
    expect(context.signOutDeferred).toBe(true);

    await act(async () => { view.rerender(<Root sale />); });
    expect(signedIn()).toBe(false);
    expect(screen.getByText('redirect:/login')).toBeTruthy();
    expect(clearProductCache).toHaveBeenCalledTimes(1);
  });

  it('drops a request deferred under one token once the session is renewed to another, and never signs out', async () => {
    const renewed = jwt(Math.floor(Date.now() / 1000) + 2 * 86400);
    vi.mocked(login).mockResolvedValue({ baseUrl: 'https://store.test', email: 'admin@store.test', token: renewed });
    await failedSave();
    act(() => { vi.mocked(useReplicatedProducts).mock.lastCall![2](); });
    expect(screen.getByText(NOTE)).toBeTruthy();
    // SignInAgain's renewal: the pending request goes, and so does the note.
    await act(async () => { await context.signIn('https://store.test', 'admin@store.test', 'password'); });
    expect(context.session?.token).toBe(renewed);
    expect(screen.queryByText(NOTE)).toBeNull();

    await act(async () => { fireEvent.click(button('Retry')); });
    await act(async () => { fireEvent.click(button('New sale')); });
    expect(signedIn()).toBe(true);
    expect(screen.queryByText('redirect:/login')).toBeNull();
    expect(clearProductCache).not.toHaveBeenCalled();
    expect(screen.getByText('Tap a product to start a sale')).toBeTruthy();
  });
});

// #86 review, item 2: the earlier-sale note's exact wording, by savesInFlight, sale.saving, signOutDeferred and the receipt stage.
describe('ProductsScreen earlier-sale note wording', () => {
  let context: ReturnType<typeof useSession>;
  function SessionProbe() { context = useSession(); return null; }
  // The sheet’s Sign out reason shares EARLIER_SALE_SAVING's exact text while signOutLocked, so plain-text
  // checks must ignore it (as the hung-save tests above do), or getByText matches both nodes.
  const visible = (text: string) => screen.getByText(text, { ignore: '[data-testid="user-sheet-locked"], script, style' });
  beforeEach(() => { vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt',
    status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] }] })); });

  async function arrange(savesInFlight: number, record: (order: PosOrder) => Promise<void>) {
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), savesInFlight, record });
    saveSession(localStorage, { baseUrl: 'https://store.test', email: 'admin@store.test',
      token: `header.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86400 }))}.signature` });
    await act(async () => { render(<SessionProvider><SessionProbe /><ProductsScreen /></SessionProvider>); });
  }
  async function pay(savesInFlight: number, resolves: boolean) {
    const record = vi.fn<(order: PosOrder) => Promise<void>>();
    await arrange(savesInFlight, resolves ? record.mockResolvedValue(undefined) : record.mockImplementation(() => new Promise(() => {})));
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
  }

  it('shows only the plain note for an earlier save in flight, not deferred', async () => {
    await arrange(1, vi.fn<(order: PosOrder) => Promise<void>>());
    expect(visible(EARLIER_SALE_SAVING)).toBeTruthy();
  });
  it('adds "once it\'s saved" for an earlier save in flight, deferred, off the receipt', async () => {
    await arrange(1, vi.fn<(order: PosOrder) => Promise<void>>());
    act(() => context.setSavesHold(true));
    act(() => context.signOut());
    expect(visible(`${EARLIER_SALE_SAVING} You'll be signed out once it's saved.`)).toBeTruthy();
  });
  it('adds "and you start a new sale" for an earlier save in flight, deferred, on the receipt', async () => {
    await pay(1, true);
    expect(screen.getByRole('button', { name: 'Print receipt' })).toBeTruthy();
    act(() => context.reportUnauthorized());
    expect(visible(`${EARLIER_SALE_SAVING} You'll be signed out once it's saved and you start a new sale.`)).toBeTruthy();
  });
  it('keeps "Signed out after this sale is saved" while this sale itself is saving, with no earlier save', async () => {
    await pay(0, false);
    act(() => context.reportUnauthorized());
    expect(visible('Signed out after this sale is saved')).toBeTruthy();
  });
  it('says the sign-out waits for a new sale on the receipt, with no earlier save', async () => {
    await pay(0, true);
    expect(screen.getByRole('button', { name: 'Print receipt' })).toBeTruthy();
    act(() => context.reportUnauthorized());
    expect(visible('You\'ll be signed out when you start a new sale.')).toBeTruthy();
  });
  it('shows no note with nothing pending', async () => {
    await arrange(0, vi.fn<(order: PosOrder) => Promise<void>>());
    expect(screen.queryByText(/signed out|being saved/i, { ignore: '[data-testid="user-sheet-locked"], script, style' })).toBeNull();
  });
});

// #86 review, item 3: the Reload hint, appended to the earlier-sale note once storage reports a stall.
describe('ProductsScreen earlier-sale reload hint', () => {
  const visible = (text: string) => screen.getByText(text, { ignore: '[data-testid="user-sheet-locked"], script, style' });
  function drive(status: 'ok' | 'stalled') {
    return watchStorageHealth(new BehaviorSubject<StorageHealthReading>({ status, stalledWrites: status === 'stalled' ? 1 : 0 }));
  }
  it('appends the reload hint once storage reports stalled', async () => {
    const unregister = drive('stalled');
    try {
      vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), savesInFlight: 1 });
      await mount();
      expect(visible(`${EARLIER_SALE_SAVING} That sale is already stored; reload if this doesn't clear.`)).toBeTruthy();
    } finally { unregister(); }
  });
  it('shows no hint while storage is ok', async () => {
    const unregister = drive('ok');
    try {
      vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), savesInFlight: 1 });
      await mount();
      expect(visible(EARLIER_SALE_SAVING)).toBeTruthy();
      expect(screen.queryByText(/That sale is already stored/)).toBeNull();
    } finally { unregister(); }
  });
});

// #86 review, item 5: paying waits for the order store to open.
describe('ProductsScreen tender gated on the order store opening', () => {
  beforeEach(() => { vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt',
    status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] }] })); });
  it('says it couldn\'t check the register, and logs why, when the check fails for another reason', async () => {
    const fixture = openRegisterFixture();
    vi.mocked(fixture.register.requireSaleSession).mockRejectedValue(new Error('storage went away'));
    vi.mocked(useRegister).mockReturnValue(fixture);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await mount();
      fireEvent.click(screen.getByTestId('product-tile-Shirt'));
      await checkout();
      expect(screen.getByRole('alert').textContent).toBe("Couldn't check the register. Try again.");
      expect(screen.queryByRole('button', { name: 'Complete sale' })).toBeNull();
      expect(warn).toHaveBeenCalledWith('Could not check the register at tender start:', expect.objectContaining({ message: 'storage went away' }));
    } finally { warn.mockRestore(); }
  });

  // While orders is null the register isn't enabled either (its collections are in the same store, ADR 0017).
  it('passes the order store and earlier cash actions to useSale while opening and with register sessions off', async () => {
    const outbox = useOutboxContext();
    const fixture = openRegisterFixture({ enabled: false });
    vi.mocked(useRegister).mockReturnValue({ ...fixture, registerPending: true });
    vi.mocked(useOutboxContext).mockReturnValue({ ...outbox, orders: null });
    const view = await mount();
    const options = () => vi.mocked(useSale).mock.lastCall?.[1];
    expect(options()?.orders).toBeNull();
    expect(options()?.earlierCash).toBe(fixture.register.actions);

    vi.mocked(useRegister).mockReturnValue(fixture);
    vi.mocked(useOutboxContext).mockReturnValue(outbox);
    await act(async () => { view.rerender(<SessionProvider><ProductsScreen /></SessionProvider>); });
    expect(options()?.orders).toBe(outbox.orders);
    expect(options()?.earlierCash).toBe(fixture.register.actions);
  });

  it('refuses to start a tender while orders is null, saying so, then tenders once it opens', async () => {
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), orders: null });
    vi.mocked(useRegister).mockReturnValue(openRegisterFixture({ enabled: false }));
    const view = await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await checkout();
    expect(screen.getByRole('alert').textContent).toBe('Getting ready to save sales…');
    expect(screen.queryByRole('button', { name: 'Complete sale' })).toBeNull();
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), orders: {} as never });
    vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
    await act(async () => { view.rerender(<SessionProvider><ProductsScreen /></SessionProvider>); });
    await checkout();
    expect(screen.getByRole('button', { name: 'Complete sale' })).toBeTruthy();
  });
});

async function mountWithHub() {
  const { ScanHubProvider, useScanHub } = await import('@tallyui/pos');
  const hub: { current?: ReturnType<typeof useScanHub> } = {};
  function HubProbe() { hub.current = useScanHub(); return null; }
  saveSession(localStorage, { baseUrl: 'https://store.test', email: 'admin@store.test',
    token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature` });
  const tree = () => <SessionProvider><ScanHubProvider profiles={{ read: async () => [], save: async () => {} }}
    settings={{ prefix: '', suffix: '', minChars: 3 }}><HubProbe /><ProductsScreen /></ScanHubProvider><PortalHost /></SessionProvider>;
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(tree()); });
  const scan = (code: string, symbology?: string) => act(() => { hub.current!.emit({ code, symbology, source: { kind: 'hid-pos' }, timestamp: Date.now() }); });
  return Object.assign(scan, { rerender: () => act(async () => { view.rerender(tree()); }) });
}

// Settings > Scanner's direct connection: a device scan reaches the sale through the app's ScanHubProvider, on the
// wide window too, with no search-box focus.
describe('ProductsScreen device scans', () => {
  beforeEach(() => { vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt',
    status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'AB123', prices: [{ amount: 12, currency_code: 'eur' }] }] }] })); });

  it('adds the product a device scan names, on the wide window', async () => {
    const scan = await mountWithHub();
    // The search box takes focus on mount; blurred, so the code can only arrive through the hub.
    act(() => { screen.getByRole('searchbox').blur(); });
    expect(document.activeElement).not.toBe(screen.getByRole('searchbox'));
    scan('AB123');
    expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
  });

  it('adds a product saved under its full UPC-A barcode for a labelled UPC-E device scan', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'mug', title: 'Mug', status: 'published',
      variants: [{ id: 'mug-one', barcode: '012345000065', prices: [{ amount: 12, currency_code: 'eur' }] }] }] }));
    const scan = await mountWithHub();
    scan('01234565', 'upc_e');
    expect(cartLineCells('Mug')).toEqual(['1', 'Mug', '€12.00', '€12.00']);
  });

  it('leaves the cart and Sale toast untouched while Products is open', async () => {
    vi.mocked(usePathname).mockReturnValue('/products');
    try {
      const scan = await mountWithHub();
      scan('AB123');
      expect(screen.queryByRole('button', { name: 'Edit quantity of Shirt' })).toBeNull();
      expect(screen.queryByTestId('scan-toast')).toBeNull();
    } finally { vi.mocked(usePathname).mockReturnValue('/'); }
  });

  it.each(['/orders', '/customers', '/reports', '/settings'])('leaves the cart and Sale toast untouched while %s is open', async (route) => {
    vi.mocked(usePathname).mockReturnValue(route);
    try {
      const scan = await mountWithHub();
      scan('AB123');
      expect(screen.queryByRole('button', { name: 'Edit quantity of Shirt' })).toBeNull();
      expect(screen.queryByTestId('scan-toast')).toBeNull();
    } finally { vi.mocked(usePathname).mockReturnValue('/'); }
  });

  it('hears device scans again after returning to the Sale from an area', async () => {
    vi.mocked(usePathname).mockReturnValue('/orders');
    try {
      const scan = await mountWithHub();
      scan('AB123');
      expect(screen.queryByRole('button', { name: 'Edit quantity of Shirt' })).toBeNull();
      vi.mocked(usePathname).mockReturnValue('/');
      await scan.rerender();
      scan('AB123');
      expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
    } finally { vi.mocked(usePathname).mockReturnValue('/'); }
  });

  it('shows the Barcode not found toast for an unknown code, on the wide window', async () => {
    const scan = await mountWithHub();
    scan('NOPE1');
    expect(screen.getByTestId('scan-toast').textContent).toContain('Barcode not found');
    expect(screen.getByTestId('scan-toast').textContent).toContain('NOPE1 — not in this store');
    expect(screen.queryByText('No product matches "NOPE1"')).toBeNull();
  });

  it('a device scan shows the Added to cart toast naming the product, gone after SCAN_ADDED_TOAST_MS', async () => {
    const scan = await mountWithHub();
    vi.useFakeTimers();
    try {
      scan('AB123');
      expect(screen.getByTestId('scan-toast').textContent).toContain('Added to cart');
      expect(screen.getByTestId('scan-toast').textContent).toContain('Shirt');
      act(() => { vi.advanceTimersByTime(SCAN_ADDED_TOAST_MS); });
      expect(screen.queryByTestId('scan-toast')).toBeNull();
      cleanup();
    } finally { vi.useRealTimers(); }
  });
});

describe('ProductsScreen sold-out scans', () => {
  beforeEach(() => {
    localStorage.removeItem('medusapos.sale-in-stock.https://store.test');
    const prices = [{ amount: 12, currency_code: 'eur' }];
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [
      { id: 'zebra', title: 'Zebra', status: 'published', variants: [{ id: 'zebra-one', sku: 'ZEB-1',
        manage_inventory: true, inventory_quantity: 0, prices }] },
      { id: 'apple', title: 'Apple', status: 'published', variants: [{ id: 'apple-one', sku: 'APP-1',
        manage_inventory: true, inventory_quantity: 4, prices }] },
      { id: 'pear', title: 'Pear', status: 'published', variants: [{ id: 'pear-one', sku: 'PEA-1',
        manage_inventory: true, inventory_quantity: 0, allow_backorder: true, prices }] },
    ] }));
  });

  it('refuses a sold-out scan while In Stock is lit', async () => {
    const scan = await mountWithHub();
    expect(screen.getByRole('button', { name: 'In Stock', pressed: true })).toBeTruthy();
    scan('ZEB-1');
    expect(screen.queryByRole('button', { name: /^Edit quantity of / })).toBeNull();
    const toast = within(screen.getByTestId('scan-toast'));
    expect(toast.getByText('Zebra out of stock')).toBeTruthy();
    expect(toast.getByText('ZEB-1')).toBeTruthy();
  });

  it('names the sold-out variation when another one is in stock', async () => {
    const prices = [{ amount: 12, currency_code: 'eur' }];
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [
      { id: 'keyboard', title: 'Keyboard', status: 'published', options: [{ id: 'colour', title: 'Colour' }], variants: [
        { id: 'black', title: 'Black', sku: 'KEY-B', options: [{ option_id: 'colour', value: 'Black' }],
          manage_inventory: true, inventory_quantity: 0, prices },
        { id: 'white', title: 'White', sku: 'KEY-W', options: [{ option_id: 'colour', value: 'White' }],
          manage_inventory: true, inventory_quantity: 4, prices }] },
    ] }));
    const scan = await mountWithHub();
    scan('KEY-B');
    const toast = within(screen.getByTestId('scan-toast'));
    expect(toast.getByText('Keyboard · Black out of stock')).toBeTruthy();
    expect(toast.getByText('KEY-B')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Edit quantity of / })).toBeNull();
  });

  it('A1d preserves the typed search when a device scan is out of stock', async () => {
    const scan = await mountWithHub();
    const search = screen.getByRole('searchbox') as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'Ap' } });
    scan('ZEB-1');
    expect(within(screen.getByTestId('scan-toast')).getByText('Zebra out of stock')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Edit quantity of / })).toBeNull();
    expect(search.value).toBe('Ap');
  });

  it.each([['backorder', 'PEA-1', 'Pear'], ['in-stock', 'APP-1', 'Apple']])(
    'adds a %s variant while In Stock is lit', async (_status, code, name) => {
      const scan = await mountWithHub();
      expect(screen.getByRole('button', { name: 'In Stock', pressed: true })).toBeTruthy();
      scan(code);
      expect(cartLineCells(name)).toEqual(['1', name, '€12.00', '€12.00']);
      expect(screen.getByTestId('scan-toast').textContent).toContain('Added to cart');
    });

  it('adds the sold-out variant after In Stock is turned off', async () => {
    const scan = await mountWithHub();
    fireEvent.click(screen.getByRole('button', { name: 'In Stock', pressed: true }));
    scan('ZEB-1');
    expect(cartLineCells('Zebra')).toEqual(['1', 'Zebra', '€12.00', '€12.00']);
  });
});

// v2 scans anywhere in the POS: on a non-phone window the wedge listener takes a scan wherever focus is, except an
// editable field (the search box handles its own), and stays off with an area over the Sale or in the tender stage.
function enterSearchCode(code: string, gapMs = 5) {
  const box = screen.getByRole('searchbox') as HTMLInputElement;
  act(() => box.focus());
  for (const key of code) {
    fireEvent.keyDown(box, { key });
    fireEvent.change(box, { target: { value: box.value + key } });
    act(() => { vi.advanceTimersByTime(gapMs); });
  }
  fireEvent.keyDown(box, { key: 'Enter' });
}

const currentSale = (): ReturnType<typeof useSale> => vi.mocked(useSale).mock.results.at(-1)!.value;
function takePartPayment() {
  act(() => { expect(currentSale().addTender({ method: 'cash', amountMinor: 100 })).toBeTruthy(); });
}
const heldPaymentReason = 'A payment was taken on this sale. Cancel the payment before changing the sale.';

describe('ProductsScreen wedge scan anywhere (wide)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  beforeEach(() => { vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt',
    status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'AB123', prices: [{ amount: 12, currency_code: 'eur' }] }] }] })); });
  afterEach(() => { vi.mocked(usePathname).mockReturnValue('/'); });

  // A keyboard-wedge scan: one keyDown per character, then Enter, on whatever has focus.
  function wedgeScan(code: string) {
    const target = document.activeElement ?? document.body;
    for (const key of code) fireEvent.keyDown(target, { key });
    fireEvent.keyDown(target, { key: 'Enter' });
    act(() => { vi.advanceTimersByTime(150); });
  }
  const blurSearch = () => act(() => { screen.getByRole('searchbox').blur(); });
  const noShirtLine = () => expect(screen.queryByRole('button', { name: 'Edit quantity of Shirt' })).toBeNull();

  it('plays one success for a search scan and stays silent for the following tap', async () => {
    await mount();
    const feedback = vi.spyOn(scanFeedback, 'playScanFeedback');
    try {
      enterSearchCode('AB123');
      expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
      expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('');
      expect(screen.getByTestId('scan-toast').textContent).toContain('Added to cart');
      expect(feedback).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'success');
      fireEvent.click(screen.getByTestId('product-tile-Shirt'));
      expect(cartLineCells('Shirt')).toEqual(['2', 'Shirt', '€12.00', '€24.00']);
      expect(feedback).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'success');
    } finally { feedback.mockRestore(); }
  });

  it('plays failure for a search scan with no match', async () => {
    await mount();
    const feedback = vi.spyOn(scanFeedback, 'playScanFeedback');
    try {
      enterSearchCode('NOPE1');
      expect(feedback).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'failure');
      expect(screen.getByTestId('scan-toast').textContent).toContain('Barcode not found');
    } finally { feedback.mockRestore(); }
  });

  it('adds a slowly typed code silently', async () => {
    await mount();
    const feedback = vi.spyOn(scanFeedback, 'playScanFeedback');
    try {
      enterSearchCode('AB123', 50);
      expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
      expect(feedback).not.toHaveBeenCalled();
    } finally { feedback.mockRestore(); }
  });

  it.each(['Sh', 'Sh '])('keeps the short search scan "%s" and a subsequent tile tap silent', async (code) => {
    await mount();
    const feedback = vi.spyOn(scanFeedback, 'playScanFeedback');
    try {
      enterSearchCode(code);
      noShirtLine();
      fireEvent.click(screen.getByTestId('product-tile-Shirt'));
      expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
      expect(feedback).not.toHaveBeenCalled();
    } finally { feedback.mockRestore(); }
  });

  it.each(['search', 'listener'])('reports a payment refusal from the %s in the visible Cart', async (source) => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    takePartPayment();
    const feedback = vi.spyOn(scanFeedback, 'playScanFeedback');
    try {
      if (source === 'search') enterSearchCode('AB123');
      else { blurSearch(); wedgeScan('AB123'); }
      expect(feedback).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'failure');
      expect(screen.getByRole('alert').textContent).toBe(heldPaymentReason);
      expect(screen.queryByTestId('scan-toast')).toBeNull();
      expect(currentSale().order.lineItems.map(line => line.quantity)).toEqual([1]);
    } finally { feedback.mockRestore(); }
  });

  it('shows no toast for a refused tap beside the visible Cart', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    takePartPayment();
    act(() => { vi.advanceTimersByTime(ADDED_TO_CART_TOAST_MS); });
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    expect(screen.getByRole('alert').textContent).toBe(heldPaymentReason);
    expect(screen.queryByTestId('scan-toast')).toBeNull();
    expect(currentSale().order.lineItems.map(line => line.quantity)).toEqual([1]);
  });

  it('offers Void from the shortcut, Order details and the menu after the payment was voided', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    takePartPayment();
    act(() => { expect(currentSale().voidTender(currentSale().order.payments[0].id)).toBe(true); });
    expect(currentSale().order.payments.map(leg => leg.status)).toEqual(['voided']);
    await act(async () => { expect(runShortcut('sale.void')).toBe(true); });
    fireEvent.click(screen.getByTestId('cart-void-keep'));
    const more = within(screen.getByTestId('cart-footer')).getByRole('button', { name: 'More actions' });
    fireEvent.click(more);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Order details' }));
    fireEvent.click(screen.getByTestId('cart-note-void'));
    fireEvent.click(screen.getByTestId('cart-void-keep'));
    fireEvent.click(more);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Void' }));
    await act(async () => { fireEvent.click(screen.getByTestId('cart-void-confirm')); });
    expect(screen.getByTestId('cart-empty')).toBeTruthy();
  });

  it.each([false, true])('hides Void for a taken payment alongside a voided payment=%s', async (withVoided) => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    if (withVoided) {
      takePartPayment();
      act(() => { expect(currentSale().voidTender(currentSale().order.payments[0].id)).toBe(true); });
    }
    takePartPayment();
    fireEvent.click(within(screen.getByTestId('cart-footer')).getByRole('button', { name: 'More actions' }));
    expect(within(screen.getByTestId('cart-foot-menu')).queryByRole('menuitem', { name: 'Void' })).toBeNull();
  });

  it('adds the barcode twin with the search box blurred', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
      variants: [{ id: 'blue', title: 'Blue', barcode: '036000291452', prices: [{ amount: 12, currency_code: 'eur' }] }] }] }));
    await mount();
    blurSearch();
    wedgeScan('0036000291452');
    expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
    expect(screen.queryByText('Barcode not found')).toBeNull();
  });

  it.each(['AB123', 'NOPE1'])('refuses %s on the paid screen without pressing the focused New sale, then clears the toast on New sale', async (code) => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await checkout();
    pickMethod('external');
    await act(async () => { take(); });
    const newSale = screen.getByRole('button', { name: 'New sale' });
    act(() => { newSale.focus(); });
    expect(document.activeElement).toBe(newSale);
    const feedback = vi.spyOn(scanFeedback, 'playScanFeedback');
    try {
      wedgeScan(code);
      expect(screen.getByTestId('scan-toast').textContent).toBe(SCAN_PAID_REFUSED);
      expect(screen.getByRole('button', { name: 'Print receipt' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'New sale' })).toBe(newSale);
      expect(feedback).toHaveBeenCalledWith(expect.anything(), 'failure');
      expect(feedback).not.toHaveBeenCalledWith(expect.anything(), 'success');
      await act(async () => { fireEvent.click(newSale); });
      expect(screen.getByTestId('cart-empty')).toBeTruthy();
      expect(screen.queryByTestId('scan-toast')).toBeNull();
    } finally { feedback.mockRestore(); }
  });

  it('a short scan on the paid screen shows the paid notice', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await checkout();
    pickMethod('external');
    await act(async () => { take(); });
    wedgeScan('AB');
    expect(screen.getByTestId('scan-toast').textContent).toBe(SCAN_PAID_REFUSED);
  });

  it('adds the scanned product with nothing focused, at 1024 × 768', async () => {
    setWindowWidth(1024, 768);
    await mount();
    blurSearch();
    expect(document.activeElement).toBe(document.body);
    wedgeScan('AB123');
    expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
  });

  it('adds to the line with its quantity button focused, and the Enter does not open the quantity popover', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    const quantity = screen.getByRole('button', { name: 'Edit quantity of Shirt' });
    act(() => { quantity.focus(); });
    expect(document.activeElement).toBe(quantity);
    wedgeScan('AB123');
    expect(cartLineCells('Shirt')).toEqual(['2', 'Shirt', '€12.00', '€24.00']);
    expect(screen.queryByTestId('quantity-popover')).toBeNull();
  });

  it('shows the Barcode not found toast for an unknown code, and the cart stays empty', async () => {
    await mount();
    blurSearch();
    wedgeScan('NOPE1');
    expect(screen.getByTestId('scan-toast').textContent).toContain('Barcode not found');
    expect(screen.getByTestId('scan-toast').textContent).toContain('NOPE1 — not in this store');
    expect(screen.queryByText('No product matches "NOPE1"')).toBeNull();
    noShirtLine();
  });

  it('warns and leaves the barcode in search with an empty cart when two published products match', async () => {
    const barcode = '4006381333931';
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [
      { id: 'cap', title: 'Cap', status: 'published',
        variants: [{ id: 'red', title: 'Red', barcode, prices: [{ amount: 9, currency_code: 'eur' }] }] },
      { id: 'shirt', title: 'Shirt', status: 'published',
        variants: [{ id: 'blue', title: 'Blue', barcode, prices: [{ amount: 12, currency_code: 'eur' }] }] },
    ] }));
    await mount();
    blurSearch();
    wedgeScan(barcode);
    expect(screen.getByText('Tap a product to start a sale')).toBeTruthy();
    const toast = screen.getByTestId('scan-toast');
    expect(toast.getAttribute('role')).toBe('alert');
    expect(within(toast).getByText('Several matches')).toBeTruthy();
    expect(within(toast).getByText(`2 products match — ${barcode}`)).toBeTruthy();
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe(barcode);
  });

  it('adds the barcode match once when another product has the same code as its SKU', async () => {
    const barcode = '4006381333931';
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [
      { id: 'cap', title: 'Cap', status: 'published',
        variants: [{ id: 'red', title: 'Red', sku: barcode, prices: [{ amount: 9, currency_code: 'eur' }] }] },
      { id: 'shirt', title: 'Shirt', status: 'published',
        variants: [{ id: 'blue', title: 'Blue', barcode, prices: [{ amount: 12, currency_code: 'eur' }] }] },
    ] }));
    await mount();
    blurSearch();
    wedgeScan(barcode);
    expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
    expect(screen.queryByRole('button', { name: 'Edit quantity of Cap' })).toBeNull();
    expect(screen.getByTestId('scan-toast').textContent).toContain('Added to cart');
  });

  it('adds the published product when a draft shares its barcode', async () => {
    const barcode = '4006381333931';
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [
      { id: 'cap', title: 'Cap', status: 'draft',
        variants: [{ id: 'red', title: 'Red', barcode, prices: [{ amount: 9, currency_code: 'eur' }] }] },
      { id: 'shirt', title: 'Shirt', status: 'published',
        variants: [{ id: 'blue', title: 'Blue', barcode, prices: [{ amount: 12, currency_code: 'eur' }] }] },
    ] }));
    await mount();
    blurSearch();
    wedgeScan(barcode);
    expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
  });

  describe('while offline', () => {
    beforeEach(async () => {
      vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ state: 'offline', products: [{ id: 'shirt', title: 'Shirt',
        status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'AB123', prices: [{ amount: 12, currency_code: 'eur' }] }] }] }));
      await mount();
      blurSearch();
    });

    it('keeps an unknown wedge code in search and offers database status', () => {
      wedgeScan('NOPE1');
      const toast = screen.getByTestId('scan-toast');
      expect(toast.textContent).toContain('Scanning unavailable');
      expect(toast.textContent).toContain('NOPE1 — Not on this device, and the store can’t be searched while offline');
      expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('NOPE1');
      fireEvent.click(screen.getByTestId('scan-toast-view-status'));
      expect(router.push).toHaveBeenCalledExactlyOnceWith({ pathname: '/health', params: { section: 'database' } });
      expect(screen.queryByTestId('scan-toast')).toBeNull();
    });

    it('still adds a known wedge code to the cart', () => {
      wedgeScan('AB123');
      expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
      expect(screen.getByTestId('scan-toast').textContent).toContain('Added to cart');
    });
  });

  describe.each([
    ['connecting', 'Products are still loadingNOPE1 — not on this device yet. Scan it again in a moment'],
    ['syncing', 'Products are still loadingNOPE1 — not on this device yet. Scan it again in a moment'],
    ['error', 'Scanning unavailableNOPE1 — Not on this device, and the last product update failedView status'],
  ] as const)('while the product pull is %s', (state, text) => {
    beforeEach(async () => {
      vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ state, products: [{ id: 'shirt', title: 'Shirt',
        status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'AB123', prices: [{ amount: 12, currency_code: 'eur' }] }] }] }));
      await mount();
      blurSearch();
    });

    it('says what it knows about an unknown code, keeps it in search and leaves the cart empty', () => {
      const feedback = vi.spyOn(scanFeedback, 'playScanFeedback');
      try {
        wedgeScan('NOPE1');
        expect(feedback.mock.calls.map(([, outcome]) => outcome)).toEqual(['failure']);
      } finally { feedback.mockRestore(); }
      expect(screen.getByTestId('scan-toast').textContent).toBe(text);
      expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('NOPE1');
      noShirtLine();
    });

    it('still adds a known code to the cart', () => {
      wedgeScan('AB123');
      expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
      expect(screen.getByTestId('scan-toast').textContent).toContain('Added to cart');
    });
  });

  it('A1a shows the unknown wedge code in the blurred sale search', async () => {
    await mount();
    blurSearch();
    wedgeScan('NOPE1');
    expect(screen.getByTestId('scan-toast').textContent).toContain('Barcode not found');
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('NOPE1');
  });

  it('A1c clears the typed search when a wedge scan adds a Shirt', async () => {
    await mount();
    const search = screen.getByRole('searchbox') as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'Sh' } });
    blurSearch();
    wedgeScan('AB123');
    expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
    expect(search.value).toBe('');
  });

  it('a scan with nothing focused shows the Added to cart toast naming the product', async () => {
    await mount();
    blurSearch();
    wedgeScan('AB123');
    expect(screen.getByTestId('scan-toast').textContent).toContain('Added to cart');
    expect(screen.getByTestId('scan-toast').textContent).toContain('Shirt');
  });

  it('a hit after a miss replaces the Barcode not found toast with Added to cart', async () => {
    await mount();
    blurSearch();
    wedgeScan('NOPE1');
    expect(screen.getByTestId('scan-toast').textContent).toContain('Barcode not found');
    wedgeScan('AB123');
    expect(screen.getAllByTestId('scan-toast')).toHaveLength(1);
    expect(screen.getByTestId('scan-toast').textContent).toContain('Added to cart');
    expect(screen.getByTestId('scan-toast').textContent).not.toContain('Barcode not found');
  });

  // TallyUI's sale.add refuses a product with no price in the sale's currency: `Not for sale at this till`.
  it('a refused add clears the Added to cart toast and shows none of its own', async () => {
    const shown = vi.mocked(useReplicatedProducts).getMockImplementation()!;
    vi.mocked(useReplicatedProducts).mockImplementation((...args) => {
      const result = shown(...args);
      return { ...result, products: [...result.products, { id: 'cap', title: 'Cap', status: 'published',
        variants: [{ id: 'cap-1', title: 'One', sku: 'CAP12', prices: [{ amount: 9, currency_code: 'usd' }] }] }] };
    });
    await mount();
    blurSearch();
    wedgeScan('AB123');
    expect(screen.getByTestId('scan-toast').textContent).toContain('Added to cart');
    wedgeScan('CAP12');
    expect(screen.getByRole('alert').textContent).toBe('Not for sale at this till');
    expect(screen.queryByTestId('scan-toast')).toBeNull();
  });

  describe('with a replicated draft', () => {
    beforeEach(() => {
      const shown = vi.mocked(useReplicatedProducts).getMockImplementation()!;
      vi.mocked(useReplicatedProducts).mockImplementation((...args) => {
        const result = shown(...args);
        return { ...result, products: [...result.products, { id: 'cap', title: 'Cap', status: 'draft', variants: [
          { id: 'cap-red', title: 'Red', sku: 'CAP12', prices: [{ amount: 9, currency_code: 'eur' }] },
          { id: 'cap-blue', title: 'Blue', sku: 'AB123', prices: [{ amount: 9, currency_code: 'eur' }] },
        ] }] };
      });
    });

    it('S1d refuses a wedge scan of a draft-only SKU without a scan toast or cart line', async () => {
      await mount();
      blurSearch();
      wedgeScan('CAP12');
      expect(screen.getByRole('alert').textContent).toBe('Not for sale at this till');
      expect(screen.queryByTestId('scan-toast')).toBeNull();
      expect(screen.getByText('Tap a product to start a sale')).toBeTruthy();
    });

    it('A1b shows the draft-only wedge code in the sale search', async () => {
      await mount();
      blurSearch();
      wedgeScan('CAP12');
      expect(screen.getByRole('alert').textContent).toBe('Not for sale at this till');
      expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('CAP12');
    });

    it('S1e refuses a draft-only SKU on Enter instead of reporting a barcode miss', async () => {
      await mount();
      const search = screen.getByRole('searchbox');
      fireEvent.change(search, { target: { value: 'CAP12' } });
      fireEvent.keyDown(search, { key: 'Enter' });
      expect(screen.getByRole('alert').textContent).toBe('Not for sale at this till');
      expect(screen.queryByText('Barcode not found')).toBeNull();
      expect(screen.getByText('Tap a product to start a sale')).toBeTruthy();
    });

    it('S1f adds the published product on both wedge scan and Enter for a shared SKU', async () => {
      await mount();
      blurSearch();
      wedgeScan('AB123');
      expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
      expect(screen.queryByRole('alert')).toBeNull();
      const search = screen.getByRole('searchbox');
      fireEvent.change(search, { target: { value: 'AB123' } });
      fireEvent.keyDown(search, { key: 'Enter' });
      expect(cartLineCells('Shirt')).toEqual(['2', 'Shirt', '€12.00', '€24.00']);
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('S1g neither lists nor counts the replicated draft', async () => {
      await mount();
      expect(screen.queryByTestId('product-tile-Cap')).toBeNull();
      expect(screen.getByTestId('catalogue-status-row').textContent).toBe('Up to date · 1 product');
    });
  });

  it('leaving the cart for the tender hides the Added to cart toast before SCAN_ADDED_TOAST_MS', async () => {
    await mount();
    blurSearch();
    wedgeScan('AB123');
    expect(screen.getByTestId('scan-toast').textContent).toContain('Added to cart');
    await checkout();
    expect(screen.getByRole('button', { name: 'Complete sale' })).toBeTruthy();
    expect(screen.queryByTestId('scan-toast')).toBeNull();
  });

  it('ignores a scan typed into the search box (no double add)', async () => {
    saveScannerSettings(localStorage, 'https://store.test', { ...DEFAULT_SCANNER_SETTINGS });
    await mount();
    const search = screen.getByRole('searchbox');
    act(() => { search.focus(); });
    expect(document.activeElement).toBe(search);
    wedgeScan('AB123');
    noShirtLine();
  });

  it('adds nothing while an area is over the Sale', async () => {
    vi.mocked(usePathname).mockReturnValue('/orders');
    await mount();
    blurSearch();
    wedgeScan('AB123');
    noShirtLine();
    expect(screen.queryByTestId('scan-toast')).toBeNull();
  });

  // A scan here would change the amount due under the cashier, so the line, its total and the balance all stay put.
  it('adds nothing in the tender stage', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await checkout();
    act(() => { (document.activeElement as HTMLElement | null)?.blur(); });
    // The tender's summary line has no quantity button: quantity, name, unit price, total.
    const tenderLine = () => screen.getByText('Shirt').parentElement!.parentElement!.textContent;
    expect([tenderLine(), tenderBalance(), tenderEntry()]).toEqual(['1Shirt€12.00€12.00', '€15.00', '€15.00']);
    wedgeScan('AB123');
    expect([tenderLine(), tenderBalance(), tenderEntry()]).toEqual(['1Shirt€12.00€12.00', '€15.00', '€15.00']);
    expect(screen.getAllByText('Shirt')).toHaveLength(1);
    expect(screen.getByTestId('scan-toast').textContent).toBe(SCAN_PAYING_REFUSED);
    expect(screen.getByRole('button', { name: 'Complete sale' })).toBeTruthy();
  });
});

// Row 02f.4: on a phone the Products view takes a wedge scan as the Cart view does, and stays on Products; the search
// box keeps its own input, and an area over the Sale takes none.
vi.mock('../lib/scan-beep', () => ({ playScanTone: vi.fn(), vibrateScanFailure: vi.fn() }));
describe('ProductsScreen wedge scan anywhere (phone Products view)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  beforeEach(() => { vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt',
    status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'AB123', prices: [{ amount: 12, currency_code: 'eur' }] }] }] })); });
  afterEach(() => { vi.mocked(usePathname).mockReturnValue('/'); });

  // A keyboard-wedge scan: one keyDown per character, then Enter, on whatever has focus.
  function wedgeScan(code: string) {
    const target = document.activeElement ?? document.body;
    for (const key of code) fireEvent.keyDown(target, { key });
    fireEvent.keyDown(target, { key: 'Enter' });
    act(() => { vi.advanceTimersByTime(150); });
  }
  const blurSearch = () => act(() => { screen.getByRole('searchbox').blur(); });
  const productsTab = () => screen.getByRole('tab', { name: 'Products' });
  async function mountPhone() {
    setWindowWidth(390, 844);
    await mount();
    expect(productsTab().getAttribute('aria-selected')).toBe('true');
  }

  it.each(['Products listener', 'Products search', 'Cart listener'])('reports a payment refusal on the phone via %s', async (source) => {
    await mountPhone();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    takePartPayment();
    const feedback = vi.spyOn(scanFeedback, 'playScanFeedback');
    try {
      if (source === 'Products search') enterSearchCode('AB123');
      else {
        blurSearch();
        if (source === 'Cart listener') fireEvent.click(screen.getByTestId('phone-tab-cart'));
        wedgeScan('AB123');
      }
      expect(feedback).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'failure');
      if (source === 'Cart listener') {
        expect(screen.queryByTestId('scan-toast')).toBeNull();
        expect(screen.getByRole('alert').textContent).toBe(heldPaymentReason);
      } else {
        const toast = screen.getByTestId('scan-toast');
        expect(toast.getAttribute('role')).toBe('alert');
        expect(within(toast).getByText("Couldn't add to cart")).toBeTruthy();
        expect(within(toast).getByText(`Shirt — ${heldPaymentReason}`)).toBeTruthy();
      }
    } finally { feedback.mockRestore(); }
  });

  it.each(['tile', 'typed code'])('says why the sale refused a %s on the phone Products tab, without a sound', async (source) => {
    await mountPhone();
    const feedback = vi.spyOn(scanFeedback, 'playScanFeedback');
    try {
      fireEvent.click(screen.getByTestId('product-tile-Shirt'));
      expect(screen.getByTestId('scan-toast').textContent).toBe('Shirt added to cart');
      takePartPayment();
      if (source === 'tile') fireEvent.click(screen.getByTestId('product-tile-Shirt'));
      else enterSearchCode('AB123', 50);
      expect(screen.getByTestId('scan-toast').textContent).toBe(`Couldn't add to cartShirt — ${heldPaymentReason}`);
      expect(currentSale().order.lineItems.map(line => line.quantity)).toEqual([1]);
      expect(feedback).not.toHaveBeenCalled();
    } finally { feedback.mockRestore(); }
  });

  it('names the unlisted product and the refusal on the phone Products tab', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'cap', title: 'Cap', status: 'draft',
      variants: [{ id: 'red', sku: 'CAP12', prices: [{ amount: 9, currency_code: 'eur' }] }] }] }));
    await mountPhone();
    blurSearch();
    const feedback = vi.spyOn(scanFeedback, 'playScanFeedback');
    try {
      wedgeScan('CAP12');
      expect(feedback).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'failure');
      const toast = screen.getByTestId('scan-toast');
      expect(toast.getAttribute('role')).toBe('alert');
      expect(within(toast).getByText("Couldn't add to cart")).toBeTruthy();
      expect(within(toast).getByText('Cap — Not for sale at this till')).toBeTruthy();
      expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('CAP12');
    } finally { feedback.mockRestore(); }
  });

  it('adds the scanned product with nothing focused, stays on Products and shows the Added to cart toast', async () => {
    saveScannerSettings(localStorage, 'https://store.test', { ...DEFAULT_SCANNER_SETTINGS, playSound: true, soundTheme: 'soft', soundVolume: 0.25 });
    await mountPhone();
    blurSearch();
    expect(document.activeElement).toBe(document.body);
    wedgeScan('AB123');
    expect(vi.mocked(playScanTone).mock.calls).toEqual([['soft', 'success', 0.25]]);
    expect(screen.getByRole('tab', { name: 'Cart, 1 item' })).toBeTruthy();
    expect(productsTab().getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('scan-toast').textContent).toContain('Added to cart');
    expect(screen.getByTestId('scan-toast').textContent).toContain('Shirt');
  });

  it('adds once with the tapped product tile focused, and the Enter does not press the tile again', async () => {
    await mountPhone();
    const tile = screen.getByTestId('product-tile-Shirt');
    fireEvent.click(tile);
    expect(screen.getByRole('tab', { name: 'Cart, 1 item' })).toBeTruthy();
    act(() => { tile.focus(); });
    expect(document.activeElement).toBe(tile);
    wedgeScan('AB123');
    expect(screen.getByRole('tab', { name: 'Cart, 2 items' })).toBeTruthy();
    expect(productsTab().getAttribute('aria-selected')).toBe('true');
  });

  it('adds with the Cart tab focused, and the Enter does not open the Cart view', async () => {
    await mountPhone();
    const cartTab = screen.getByRole('tab', { name: /^Cart, / });
    act(() => { cartTab.focus(); });
    expect(document.activeElement).toBe(cartTab);
    wedgeScan('AB123');
    expect(screen.getByRole('tab', { name: 'Cart, 1 item' })).toBeTruthy();
    expect(productsTab().getAttribute('aria-selected')).toBe('true');
  });

  it('shows the Barcode not found toast for an unknown code, and the cart stays new', async () => {
    saveScannerSettings(localStorage, 'https://store.test', { ...DEFAULT_SCANNER_SETTINGS, playSound: true, soundTheme: 'checkout', soundVolume: 0.3 });
    await mountPhone();
    blurSearch();
    wedgeScan('NOPE1');
    expect(vi.mocked(playScanTone).mock.calls).toEqual([['checkout', 'failure', 0.3]]);
    expect(screen.getByTestId('scan-toast').textContent).toContain('Barcode not found');
    expect(screen.getByTestId('scan-toast').textContent).toContain('NOPE1 — not in this store');
    expect(screen.getByRole('tab', { name: 'Cart, New' })).toBeTruthy();
  });

  it('ignores a scan typed into the search box (no double add)', async () => {
    await mountPhone();
    const search = screen.getByRole('searchbox');
    act(() => { search.focus(); });
    expect(document.activeElement).toBe(search);
    wedgeScan('AB123');
    expect(screen.getByRole('tab', { name: 'Cart, New' })).toBeTruthy();
    expect(screen.queryByTestId('scan-toast')).toBeNull();
  });

  it('adds nothing while an area is over the Sale', async () => {
    vi.mocked(usePathname).mockReturnValue('/orders');
    await mountPhone();
    blurSearch();
    wedgeScan('AB123');
    expect(screen.getByRole('tab', { name: 'Cart, New' })).toBeTruthy();
    expect(screen.queryByTestId('scan-toast')).toBeNull();
  });

  it('keeps the offline label before the phone search count', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ state: 'offline', error: 'Failed to fetch',
      products: [{ id: 'apple', title: 'Apple', status: 'published',
        variants: [{ id: 'apple-one', title: 'One size', prices: [{ amount: 1, currency_code: 'eur' }] }] }] }));
    await mountPhone();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Zebra' } });
    expect(screen.getByTestId('catalogue-status-row').textContent).toBe('Offline · cached catalogue · 0 products');
  });

  it.each([
    [{ state: 'offline' as const }, 'Offline · cached catalogue · 0 products'],
    [{ state: 'synced' as const }, '0 products'],
    [{ state: 'synced' as const, error: 'Failed to fetch' }, "Couldn't update · 0 products"],
  ])('keeps the status beside the phone search count for %o', async (state, text) => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ ...state, products: [] }));
    await mountPhone();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Zebra' } });
    expect(screen.getByTestId('catalogue-status-row').textContent).toBe(text);
  });

  it('restores the phone catalogue count on clearing the search or returning from the Cart', async () => {
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: ['Apple', 'Zebra'].map((title) => ({
      id: title, title, status: 'published', variants: [{ id: `${title}-one`, title: 'One size', prices: [{ amount: 1, currency_code: 'eur' }] }],
    })) }));
    await mountPhone();
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'a' } });
    expect(screen.getByTestId('catalogue-status-row').textContent).toBe('2 products');
    fireEvent.change(search, { target: { value: '' } });
    expect(screen.getByTestId('catalogue-status-row').textContent).toBe('Up to date · 2 products');
    fireEvent.change(search, { target: { value: 'Apple' } });
    expect(screen.getByTestId('catalogue-status-row').textContent).toBe('1 product');
    fireEvent.click(screen.getByTestId('phone-tab-cart'));
    fireEvent.click(screen.getByTestId('phone-tab-products'));
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('catalogue-status-row').textContent).toBe('Up to date · 2 products');
  });
});

// Row 14a (#443): an area's avatar opens the Sale's user sheet through the frame's account. The probe stands in for an
// area's avatar (AreaAccountButton), pressing the account's open() under the real AppFrame.
describe('ProductsScreen user sheet opened from an area', () => {
  beforeEach(() => { vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt',
    status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] }] })); });
  const tab = (name: RegExp) => screen.getByRole('tab', { name });
  const switchRegister = () => act(async () => { fireEvent.click(screen.getByTestId('cashier-sheet-register-switch')); });

  async function mountWithAreaAvatar() {
    const { useFrameAccount } = await import('../components/app-frame');
    function AreaAvatarProbe() {
      const account = useFrameAccount();
      return <button type="button" data-testid="area-avatar-probe" onClick={() => account?.open()} />;
    }
    saveSession(localStorage, { baseUrl: 'https://store.test', email: 'admin@store.test',
      token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature` });
    await act(async () => {
      render(<SessionProvider><AppFrame signedIn><ProductsScreen /><AreaAvatarProbe /></AppFrame><PortalHost /></SessionProvider>);
    });
    return () => act(() => { fireEvent.click(screen.getByTestId('area-avatar-probe')); });
  }

  it('shows the sheet over the sale\'s receipt when an area opens it', async () => {
    const openFromArea = await mountWithAreaAvatar();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
    expect(screen.getByRole('button', { name: 'Print receipt' })).toBeTruthy();
    expect(screen.queryByTestId('cashier-sheet')).toBeNull();
    openFromArea();
    expect(screen.getByTestId('cashier-sheet')).toBeTruthy();
  });

  // Switch register is disabled while a session exists, so the till is bound with no session (a finished close).
  // At 360 wide the gate opening is visible: openGate selects the Cart tab.
  it('from an area, Switch register goes back to the sale before the gate; from the sale\'s avatar it does not', async () => {
    const fixture = openRegisterFixture();
    vi.mocked(useRegister).mockReturnValue({ ...fixture, register: { ...fixture.register, session: null },
      registers: [{ id: 'register-1', name: 'Register 1' }, { id: 'register-2', name: 'Register 2' }] });
    setWindowWidth(360);
    const openFromArea = await mountWithAreaAvatar();
    fireEvent.click(tab(/^Products/));
    expect(tab(/^Cart/).getAttribute('aria-selected')).toBe('false');
    openFromArea();
    await switchRegister();
    expect(fixture.unbind).toHaveBeenCalledTimes(1);
    expect(router.dismissTo).toHaveBeenCalledExactlyOnceWith('/');
    expect(tab(/^Cart/).getAttribute('aria-selected')).toBe('true');

    vi.mocked(router.dismissTo).mockClear();
    fireEvent.click(tab(/^Products/));
    fireEvent.click(screen.getByTestId('user-menu'));
    await switchRegister();
    expect(fixture.unbind).toHaveBeenCalledTimes(2);
    expect(router.dismissTo).not.toHaveBeenCalled();
    expect(tab(/^Cart/).getAttribute('aria-selected')).toBe('true');
  });
});

// v2's pills beside In Stock, Medusa's way (ready item 17, AUDIT 3): On Sale (sale price lists), Tag and Collection,
// kept per store on this device. Catalogue's filter bar (above the category chips) draws and applies them from `saleTerms` and the stored picks.
describe('ProductsScreen sale filter pills', () => {
  const key = 'medusapos.sale-filters.https://store.test';
  const organic = { id: 'ptag_organic', value: 'Organic' };
  const seasonal = { id: 'ptag_seasonal', value: 'Seasonal' };
  const fruit = { id: 'fruit', name: 'Fruit' };
  const variant = (id: string, sku: string, more: Record<string, unknown> = {}) => ({ id: `${id}-one`, title: 'One size', sku,
    manage_inventory: true, inventory_quantity: 5, prices: [{ amount: 10, currency_code: 'eur' }], ...more });
  const doc = (id: string, title: string, sku: string, more: Record<string, unknown> = {}, variantMore: Record<string, unknown> = {}) =>
    ({ id, title, status: 'published', variants: [variant(id, sku, variantMore)], ...more });
  // A Medusa sale price list's calculated price: €8 from €10.
  const onSale = { calculated_price: { currency_code: 'eur', original_amount: 10, calculated_amount: 8,
    calculated_price: { price_list_type: 'sale' } } };
  // Apple: Organic, Fruit, Featured, on sale. Banana: Organic, out of stock. Cherry: Seasonal, Fruit. Date: Organic.
  // Elder: Featured, no tag.
  const catalogue = [
    doc('apple', 'Apple', 'APL-1', { tags: [organic], categories: [fruit], collection_id: 'pcol_featured' }, onSale),
    doc('banana', 'Banana', 'BAN-1', { tags: [organic] }, { inventory_quantity: 0 }),
    doc('cherry', 'Cherry', 'CHR-1', { tags: [seasonal], categories: [fruit] }),
    doc('date', 'Date', 'DAT-1', { tags: [organic] }),
    doc('elder', 'Elder', 'ELD-1', { collection_id: 'pcol_featured' }),
  ];
  const tiles = () => productTiles().map((tile) => tile.dataset.testid!.slice('product-tile-'.length));
  const all = ['Apple', 'Banana', 'Cherry', 'Date', 'Elder'];
  const pills = () => Array.from(screen.getByTestId('catalogue-area').querySelectorAll('[data-testid^="filter-chip-"]'))
    .map((el) => (el as HTMLElement).dataset.testid).filter((id) => !/-(remove|menu|search)$/.test(id!));
  const pick = (chip: string, value: string) => {
    fireEvent.click(screen.getByTestId(chip));
    fireEvent.click(screen.getByTestId(`${chip}-${value}`));
  };
  const search = () => screen.getByRole('searchbox') as HTMLInputElement;
  const type = (text: string) => fireEvent.change(search(), { target: { value: text } });
  const stored = () => loadSaleFilters(localStorage, 'https://store.test');
  // The collection titles come from Medusa's store API, read with the cached publishable key.
  function stubCollections() {
    saveCachedPricing(localStorage, 'https://store.test', pricing);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => String(url).includes('/store/collections')
      ? { ok: true, status: 200, json: async () => ({ collections: [{ id: 'pcol_featured', title: 'Featured' }] }) }
      : Promise.reject(new TypeError('Failed to fetch'))));
  }
  const products = (list: unknown[]) => vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: list }));
  beforeEach(() => { products(catalogue); });

  it('draws In Stock once, then On Sale, Tag and Collection, under the header and above the grid', async () => {
    stubCollections();
    await mount();
    await screen.findByTestId('filter-chip-group-collection');
    expect(pills()).toEqual(['filter-chip-inStock', 'filter-chip-onSale', 'filter-chip-group-tag', 'filter-chip-group-collection']);
    expect(screen.getAllByRole('button', { name: 'In Stock' })).toHaveLength(1);
    expect(screen.getByTestId('filter-chip-group-tag').textContent).toBe('Tag');
    expect(screen.getByTestId('filter-chip-group-collection').textContent).toBe('Collection');
    // v2's folder before the Tag and Collection labels, the one the term chips draw (as4).
    for (const id of ['tag', 'collection']) expect(screen.getByTestId(`chip-icon-group-${id}`).querySelector('svg')).not.toBeNull();
    expect(filterGroupIcon().type).toBe(FolderIcon);
    expect(tiles()).toEqual(all);
  });

  it('draws an icon inside each stock and sale pill without changing the In Stock label', async () => {
    await mount();
    for (const chip of ['inStock', 'onSale']) {
      const pill = await screen.findByTestId(`filter-chip-${chip}`);
      expect(within(pill).getByTestId(`chip-icon-${chip}`).querySelector('svg')).not.toBeNull();
    }
    expect(screen.getByTestId('filter-chip-inStock').textContent).toBe('In Stock');
  });

  it('draws the In Stock pill before the All products category button', async () => {
    await mount();
    const area = within(screen.getByTestId('catalogue-area'));
    const inStock = area.getByRole('button', { name: 'In Stock' });
    const allProducts = area.getByTestId('category-nav-');
    expect(inStock.compareDocumentPosition(allProducts) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('draws only In Stock with no tag, no read collection and nothing on sale', async () => {
    products([doc('plain', 'Plain', 'PLN-1', { collection_id: 'pcol_featured' })]);
    await mount();
    expect(pills()).toEqual(['filter-chip-inStock']);
  });

  it('lights and clears the stored On Sale button even when no product is on sale', async () => {
    products([doc('plain', 'Plain', 'PLN-1')]);
    const filters = { onSale: true };
    localStorage.setItem(key, JSON.stringify(filters));
    localStorage.setItem('medusapos.saved-filter-buttons.https://store.test', JSON.stringify([{ id: 'one', name: 'On Sale', filters }]));
    await mount();
    const saved = screen.getByTestId('saved-filter-0');
    expect(saved.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(saved);
    expect(stored().onSale).toBe(false);
  });

  it('keeps a dead tag button unlit, hides the bookmark and drops the tag on tap', async () => {
    const filters = { tag: 'ptag_gone' };
    localStorage.setItem(key, JSON.stringify(filters));
    localStorage.setItem('medusapos.saved-filter-buttons.https://store.test', JSON.stringify([{ id: 'one', name: 'Gone tag', filters }]));
    await mount();
    const saved = screen.getByTestId('saved-filter-0');
    expect(saved.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('save-as-button')).toBeNull();
    fireEvent.click(saved);
    expect(stored().tag).toBeNull();
  });

  it('draws Tag but not On Sale or Collection when only tags are there', async () => {
    products([doc('date', 'Date', 'DAT-1', { tags: [organic] })]);
    await mount();
    expect(pills()).toEqual(['filter-chip-inStock', 'filter-chip-group-tag']);
  });

  it('On Sale narrows the grid to products on a sale price list, and a second press brings everything back', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('filter-chip-onSale'));
    expect(screen.getByTestId('filter-chip-onSale').getAttribute('aria-pressed')).toBe('true');
    expect(tiles()).toEqual(['Apple']);
    expect(stored()).toEqual({ onSale: true, tag: null, collection: null });
    fireEvent.click(screen.getByTestId('filter-chip-onSale'));
    expect(tiles()).toEqual(all);
    expect(stored().onSale).toBe(false);
  });

  it('a tag narrows the grid; its cross brings everything back', async () => {
    await mount();
    pick('filter-chip-group-tag', 'ptag_organic');
    expect(screen.getByTestId('filter-chip-group-tag').textContent).toBe('Organic');
    expect(tiles()).toEqual(['Apple', 'Banana', 'Date']);
    expect(stored().tag).toBe('ptag_organic');
    fireEvent.click(screen.getByTestId('filter-chip-group-tag-remove'));
    expect(tiles()).toEqual(all);
    expect(stored().tag).toBeNull();
    pick('filter-chip-group-tag', 'ptag_seasonal');
    expect(tiles()).toEqual(['Cherry']);
    fireEvent.click(screen.getByTestId('filter-chip-group-tag-remove'));
    expect(screen.getByTestId('filter-chip-group-tag').textContent).toBe('Tag');
    expect(tiles()).toEqual(all);
    expect(stored().tag).toBeNull();
  });

  it('a collection narrows the grid; its cross brings everything back; it ANDs with a tag', async () => {
    stubCollections();
    await mount();
    await screen.findByTestId('filter-chip-group-collection');
    pick('filter-chip-group-collection', 'pcol_featured');
    expect(screen.getByTestId('filter-chip-group-collection').textContent).toBe('Featured');
    expect(tiles()).toEqual(['Apple', 'Elder']);
    pick('filter-chip-group-tag', 'ptag_organic');
    expect(tiles()).toEqual(['Apple']);
    fireEvent.click(screen.getByTestId('filter-chip-group-tag-remove'));
    expect(tiles()).toEqual(['Apple', 'Elder']);
    fireEvent.click(screen.getByTestId('filter-chip-group-collection-remove'));
    expect(tiles()).toEqual(all);
    pick('filter-chip-group-collection', 'pcol_featured');
    fireEvent.click(screen.getByTestId('filter-chip-group-collection-remove'));
    expect(tiles()).toEqual(all);
    expect(stored()).toEqual({ onSale: false, tag: null, collection: null });
  });

  it('shows Clear all before Save as only once a second filter is on, and clears both picks', async () => {
    stubCollections();
    await mount();
    await screen.findByTestId('filter-chip-group-collection');
    pick('filter-chip-group-tag', 'ptag_organic');
    expect(screen.queryByTestId('sale-filter-clear-all')).toBeNull();
    pick('filter-chip-group-collection', 'pcol_featured');
    const clear = screen.getByTestId('sale-filter-clear-all');
    expect(clear.textContent).toBe('Clear all');
    expect(clear.compareDocumentPosition(screen.getByTestId('save-as-button')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(clear);
    expect(stored()).toEqual({ onSale: false, tag: null, collection: null });
    expect(tiles()).toEqual(all);
    expect(screen.queryByTestId('sale-filter-clear-all')).toBeNull();
  });

  it('does not count In Stock when it was on at mount', async () => {
    localStorage.setItem('medusapos.sale-in-stock.https://store.test', 'true');
    await mount();
    pick('filter-chip-group-tag', 'ptag_organic');
    expect(screen.getByRole('button', { name: 'In Stock', pressed: true })).toBeTruthy();
    expect(screen.queryByTestId('sale-filter-clear-all')).toBeNull();
  });

  it('counts In Stock when turned on after mount and restores it with Clear all', async () => {
    await mount();
    pick('filter-chip-group-tag', 'ptag_organic');
    fireEvent.click(screen.getByRole('button', { name: 'In Stock', pressed: false }));
    fireEvent.click(screen.getByTestId('sale-filter-clear-all'));
    expect(screen.getByRole('button', { name: 'In Stock', pressed: false })).toBeTruthy();
    expect(stored().tag).toBeNull();
    expect(screen.queryByTestId('sale-filter-clear-all')).toBeNull();
  });

  it('ANDs a tag with In Stock and with a category', async () => {
    await mount();
    pick('filter-chip-group-tag', 'ptag_organic');
    fireEvent.click(screen.getByRole('button', { name: 'In Stock', pressed: false }));
    expect(tiles()).toEqual(['Apple', 'Date']);
    fireEvent.click(screen.getByRole('button', { name: 'In Stock', pressed: true }));
    fireEvent.click(screen.getByTestId('category-nav-fruit'));
    expect(tiles()).toEqual(['Apple']);
    fireEvent.click(screen.getByTestId('filter-chip-group-tag-remove'));
    expect(tiles()).toEqual(['Apple', 'Cherry']);
  });

  it('keeps a search typed before a pick, and one typed after narrows further', async () => {
    await mount();
    type('e');
    expect(tiles()).toEqual(['Apple', 'Cherry', 'Date', 'Elder']);
    pick('filter-chip-group-tag', 'ptag_organic');
    expect(search().value).toBe('e');
    expect(tiles()).toEqual(['Apple', 'Date']);
    type('ap');
    expect(tiles()).toEqual(['Apple']);
    type('');
    expect(tiles()).toEqual(['Apple', 'Banana', 'Date']);
  });

  it('keeps the picks across a remount, per store', async () => {
    localStorage.setItem('medusapos.sale-filters.https://other.test', JSON.stringify({ onSale: true, tag: 'ptag_seasonal', collection: null }));
    await mount();
    expect(tiles()).toEqual(all);
    pick('filter-chip-group-tag', 'ptag_organic');
    cleanup();
    await mount();
    expect(screen.getByTestId('filter-chip-group-tag').textContent).toBe('Organic');
    expect(tiles()).toEqual(['Apple', 'Banana', 'Date']);
    expect(JSON.parse(localStorage.getItem('medusapos.sale-filters.https://other.test')!))
      .toEqual({ onSale: true, tag: 'ptag_seasonal', collection: null });
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ onSale: false, tag: 'ptag_organic', collection: null });
  });

  it('Clear and Refresh empties the search and keeps the picks', async () => {
    await mount();
    pick('filter-chip-group-tag', 'ptag_organic');
    fireEvent.click(screen.getByTestId('filter-chip-onSale'));
    type('zzz');
    expect(tiles()).toEqual([]);
    fireEvent.contextMenu(screen.getByTestId('catalogue-sync'));
    fireEvent.click(screen.getByTestId('catalogue-clear-refresh'));
    expect(screen.getByRole('button', { name: 'In Stock', pressed: true })).toBeTruthy();
    fireEvent.click(screen.getByTestId('filter-chip-inStock'));
    expect(search().value).toBe('');
    expect(tiles()).toEqual(['Apple']);
    expect(stored()).toEqual({ onSale: true, tag: 'ptag_organic', collection: null });
    fireEvent.click(screen.getByTestId('filter-chip-onSale'));
    expect(tiles()).toEqual(['Apple', 'Banana', 'Date']);
  });

  it('keeps a stored tag no product has without applying it, and applies it once a product with it arrives', async () => {
    localStorage.setItem(key, JSON.stringify({ onSale: true, tag: 'ptag_new', collection: 'pcol_gone' }));
    const list = [doc('cherry', 'Cherry', 'CHR-1', { tags: [seasonal] }), doc('elder', 'Elder', 'ELD-1')];
    products(list);
    const view = await mount();
    expect(tiles()).toEqual(['Cherry', 'Elder']);
    expect(screen.getByTestId('filter-chip-group-tag').textContent).toBe('Tag');
    expect(screen.queryByTestId('filter-chip-onSale')).toBeNull();
    expect(stored()).toEqual({ onSale: true, tag: 'ptag_new', collection: 'pcol_gone' });
    products([...list, doc('fig', 'Fig', 'FIG-1', { tags: [{ id: 'ptag_new', value: 'New' }] })]);
    await act(async () => { view.rerender(<SessionProvider><ProductsScreen /><PortalHost /></SessionProvider>); });
    expect(screen.getByTestId('filter-chip-group-tag').textContent).toBe('New');
    expect(tiles()).toEqual(['Fig']);
  });

  it('Enter on the code of a product the pick hides adds it once, and the grid goes back to the picked list', async () => {
    await mount();
    pick('filter-chip-group-tag', 'ptag_organic');
    type('CHR-1');
    expect(tiles()).toEqual([]);
    fireEvent.keyDown(search(), { key: 'Enter' });
    expect(cartLineCells('Cherry')).toEqual(['1', 'Cherry', '€10.00', '€10.00']);
    expect(screen.getAllByRole('button', { name: /^Edit quantity of / })).toHaveLength(1);
    expect(search().value).toBe('');
    expect(tiles()).toEqual(['Apple', 'Banana', 'Date']);
  });

  it('a code below the scanner\'s minimum length stays a search', async () => {
    saveScannerSettings(localStorage, 'https://store.test', { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 100, minChars: 6 });
    await mount();
    pick('filter-chip-group-tag', 'ptag_organic');
    type('APL-1');
    fireEvent.keyDown(search(), { key: 'Enter' });
    expect(screen.queryByRole('button', { name: /^Edit quantity of / })).toBeNull();
    expect(search().value).toBe('APL-1');
    expect(tiles()).toEqual(['Apple']);
  });

  it('a tile tapped mid-search (a text of the scanner\'s length that is no code) adds it once and keeps the search', async () => {
    await mount();
    pick('filter-chip-group-tag', 'ptag_organic');
    type('appl');
    expect(tiles()).toEqual(['Apple']);
    fireEvent.click(screen.getByTestId('product-tile-Apple'));
    expect(screen.getAllByRole('button', { name: /^Edit quantity of / })).toHaveLength(1);
    expect(search().value).toBe('appl');
    expect(tiles()).toEqual(['Apple']);
  });

  it('a tile tapped while its full code below the scanner\'s minimum length is searched keeps the search', async () => {
    saveScannerSettings(localStorage, 'https://store.test', { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 100, minChars: 6 });
    await mount();
    pick('filter-chip-group-tag', 'ptag_organic');
    type('APL-1');
    expect(tiles()).toEqual(['Apple']);
    fireEvent.click(screen.getByTestId('product-tile-Apple'));
    expect(screen.getAllByRole('button', { name: /^Edit quantity of / })).toHaveLength(1);
    expect(search().value).toBe('APL-1');
    expect(tiles()).toEqual(['Apple']);
  });

  it('the table view takes the picks', async () => {
    await mount();
    pick('filter-chip-group-tag', 'ptag_organic');
    fireEvent.click(screen.getByTestId('view-toggle-table'));
    expect(screen.queryAllByTestId(/^product-row-(?!add-|expand|variations-|in-cart-)/).map((row) => row.dataset.testid))
      .toEqual(['product-row-apple', 'product-row-banana', 'product-row-date']);
  });

  it('says no product matches the picked filters while the picks leave nothing and the search is empty', async () => {
    await mount();
    const note = 'None of the 5 products match On Sale, Seasonal';
    expect(screen.queryByText(note)).toBeNull();
    fireEvent.click(screen.getByTestId('filter-chip-onSale'));
    pick('filter-chip-group-tag', 'ptag_seasonal');
    expect(tiles()).toEqual([]);
    expect(screen.getByText(note, { ignore: 'script, style, [data-testid="catalogue-status"]' })).toBeTruthy();
    type('zzz');
    expect(screen.queryByText(note)).toBeNull();
    type('');
    fireEvent.click(screen.getByTestId('filter-chip-group-tag-remove'));
    expect(screen.queryByText(note)).toBeNull();
    expect(tiles()).toEqual(['Apple']);
  });

  // AUDIT 3: v2's sentence and its one Clear filters button.
  describe('a search or filter that finds nothing', () => {
    const inStockKey = 'medusapos.sale-in-stock.https://store.test';
    const viewKey = 'medusapos.catalogue.https://store.test';
    const title = () => screen.queryByTestId('catalogue-empty-title')?.textContent ?? null;
    const clear = () => fireEvent.click(screen.getByTestId('catalogue-clear-filters'));
    const inStock = () => screen.getByTestId('filter-chip-inStock').getAttribute('aria-pressed');

    it('names the search and the count, and Clear filters empties the focused search (N1, N2)', async () => {
      products(catalogue.slice(0, 3));
      await mount();
      type('missing');
      expect(title()).toBe('None of the 3 products match “missing”');
      expect(within(screen.getByTestId('catalogue-empty')).getAllByRole('button').map((el) => el.textContent)).toEqual(['Clear filters']);
      expect(screen.queryByTestId('catalogue-clear-search')).toBeNull();
      search().blur();
      clear();
      expect(search().value).toBe('');
      expect(document.activeElement).toBe(search());
      expect(tiles()).toEqual(['Apple', 'Banana', 'Cherry']);
      expect(title()).toBeNull();
    });

    it('names search, On Sale, tag and collection in order, and Clear filters takes all off (N3, N4)', async () => {
      stubCollections();
      await mount();
      await screen.findByTestId('filter-chip-group-collection');
      fireEvent.click(screen.getByTestId('filter-chip-onSale'));
      pick('filter-chip-group-tag', 'ptag_organic');
      type('zzz');
      expect(title()).toBe('None of the 5 products match “zzz”, On Sale, Organic');
      pick('filter-chip-group-collection', 'pcol_featured');
      expect(title()).toBe('None of the 5 products match “zzz”, On Sale, Organic, Featured');
      clear();
      expect(search().value).toBe('');
      expect(stored()).toEqual({ onSale: false, tag: null, collection: null });
      expect(tiles()).toEqual(all);
    });

    it('names a picked category chip, and Clear filters takes it off (N5)', async () => {
      await mount();
      fireEvent.click(screen.getByTestId('category-nav-fruit'));
      type('date');
      expect(title()).toBe('None of the 5 products match “date”, Fruit');
      clear();
      expect(search().value).toBe('');
      expect(tiles()).toEqual(all);
    });

    // Typing leaves an open category tile; a saved button that sets both keeps it open.
    it('counts an open category tile as the place, and Clear filters keeps it open (N6)', async () => {
      localStorage.setItem('medusapos.product-settings.https://store.test', '{"browse":"tiles"}');
      localStorage.setItem('medusapos.saved-filter-buttons.https://store.test', JSON.stringify([
        { id: 'one', name: 'Fruit zzz', filters: { categoryId: 'fruit' }, search: 'zzz' }]));
      await mount();
      fireEvent.click(screen.getByTestId('saved-filter-0'));
      expect(title()).toBe('None of the 2 products in Fruit match “zzz”');
      clear();
      expect(search().value).toBe('');
      expect(tiles()).toEqual(['Apple', 'Cherry']);
      expect(JSON.parse(localStorage.getItem(viewKey)!).categoryId).toBe('fruit');
    });

    it('names In Stock when the cashier switched it on, and Clear filters switches it off (N7)', async () => {
      await mount();
      fireEvent.click(screen.getByTestId('filter-chip-inStock'));
      type('banana');
      expect(title()).toBe('None of the 5 products match “banana”, In Stock');
      clear();
      expect(inStock()).toBe('false');
      expect(tiles()).toEqual(all);
    });

    it("leaves the setting's In Stock unnamed and on (N8)", async () => {
      localStorage.setItem(inStockKey, 'true');
      await mount();
      type('banana');
      expect(title()).toBe('None of the 5 products match “banana”');
      clear();
      expect(inStock()).toBe('true');
      expect(tiles()).toEqual(['Apple', 'Cherry', 'Date', 'Elder']);
    });

    it('uses the singular for one product (N9)', async () => {
      products(catalogue.slice(0, 1));
      await mount();
      type('zzz');
      expect(title()).toBe("The only product doesn't match “zzz”");
    });

    it.each(['synced', 'connecting'] as const)("keeps today's text for a search with no products while %s (N10)", async (state) => {
      vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ state, products: [] }));
      await mount();
      type('zzz');
      expect(title()).toBe('No products match "zzz".');
      expect(screen.getByTestId('catalogue-clear-search')).toBeTruthy();
    });

    it("keeps today's text when only the setting's In Stock hides everything (N11)", async () => {
      localStorage.setItem(inStockKey, 'true');
      products(catalogue.slice(1, 2));
      await mount();
      expect(title()).toMatch(/^No products in stock/);
    });

    it("does not name picks no product carries, and Clear filters leaves the setting's In Stock on (N12)", async () => {
      localStorage.setItem(inStockKey, 'true');
      localStorage.setItem(key, JSON.stringify({ onSale: true, tag: 'ptag_gone', collection: 'pcol_gone' }));
      localStorage.setItem(viewKey, JSON.stringify({ ...DEFAULT_CATALOGUE_VIEW_STATE, categoryId: 'gone' }));
      products(catalogue.slice(1, 2));
      await mount();
      expect(title()).toBe('Nothing here matches the filters');
      type('zzz');
      expect(title()).toBe("The only product doesn't match “zzz”");
      type('');
      clear();
      expect(inStock()).toBe('true');
      expect(title()).toMatch(/^No products in stock/);
    });

    it('keeps the scan notice for a code that finds nothing (N13)', async () => {
      await mount();
      type('NOPE1');
      fireEvent.keyDown(search(), { key: 'Enter' });
      expect(screen.getByTestId('scan-toast').textContent).toContain('NOPE1 — not in this store');
      expect(title()).toBe('None of the 5 products match “NOPE1”');
    });
  });

  // Catalogue's box goes with it when it unmounts; the picked list must not stay searched by a text no longer shown.
  const escape = () => act(() => { fireEvent.keyDown(document.body, { key: 'Escape' }); });
  const pickAndSearch = () => {
    pick('filter-chip-group-tag', 'ptag_organic');
    type('ap');
    expect(tiles()).toEqual(['Apple']);
  };
  const searchGone = () => {
    expect(search().value).toBe('');
    expect(screen.getByTestId('filter-chip-group-tag').textContent).toBe('Organic');
    expect(tiles()).toEqual(['Apple', 'Banana', 'Date']);
  };

  it('a tender opened and cancelled (wide) empties the search and keeps the pick', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Date'));
    pickAndSearch();
    await checkout();
    expect(screen.queryByRole('searchbox')).toBeNull();
    escape();
    searchGone();
  });

  it('a sale paid, then New sale from the receipt (wide), empties the search and keeps the pick', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Date'));
    pickAndSearch();
    await payByCard();
    fireEvent.click(screen.getByRole('button', { name: 'New sale' }));
    await waitFor(() => searchGone());
  });

  it('on the phone, Products, Cart and Products again empties the search and keeps the pick', async () => {
    setWindowWidth(360);
    await mount();
    pickAndSearch();
    fireEvent.click(screen.getByRole('tab', { name: /^Cart, / }));
    expect(screen.queryByRole('searchbox')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Products' }));
    searchGone();
  });

  it('a phone window widened empties the search and keeps the pick', async () => {
    setWindowWidth(360);
    await mount();
    pickAndSearch();
    act(() => setWindowWidth(1280));
    expect(screen.queryByRole('tab', { name: 'Products' })).toBeNull();
    searchGone();
  });

  it('a search typed with no pick, then a tender opened and cancelled, leaves a later pick unsearched', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Date'));
    type('ap');
    expect(tiles()).toEqual(['Apple']);
    await checkout();
    escape();
    expect(search().value).toBe('');
    expect(tiles()).toEqual(all);
    pick('filter-chip-group-tag', 'ptag_organic');
    expect(tiles()).toEqual(['Apple', 'Banana', 'Date']);
  });

  it('opens with no pick on a corrupt stored value', async () => {
    localStorage.setItem(key, '{"onSale": tru');
    await mount();
    expect(tiles()).toEqual(all);
    expect(screen.getByTestId('filter-chip-onSale').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('filter-chip-group-tag').textContent).toBe('Tag');
  });

  // v2's filter chip menu (AUDIT 3): a right-click on web, a long press on a device.
  describe('the filter chip menu', () => {
    const menu = (id: string) => fireEvent.contextMenu(screen.getByTestId(`filter-chip-${id}`));
    const choose = (id: string, item: string) => fireEvent.click(screen.getByTestId(`chip-menu-${id}-${item}`));
    const hidden = () => loadProductSettings(localStorage, 'https://store.test').filterBar.hidden;
    const inStockTiles = ['Apple', 'Cherry', 'Date', 'Elder'];

    it('offers exactly Hide from bar and Customise filter bar on On Sale', async () => {
      await mount();
      menu('onSale');
      expect(within(screen.getByTestId('chip-menu-onSale')).getAllByRole('menuitem').map((item) => item.textContent))
        .toEqual(['Hide from bar', 'Customise filter bar']);
    });

    it('Hide from bar takes On Sale off the bar on this device and turns its filter off', async () => {
      await mount();
      fireEvent.click(screen.getByTestId('filter-chip-onSale'));
      expect(tiles()).toEqual(['Apple']);
      menu('onSale');
      choose('onSale', 'hide');
      expect(screen.queryByTestId('filter-chip-onSale')).toBeNull();
      expect(tiles()).toEqual(all);
      expect(stored().onSale).toBe(false);
      expect(hidden()).toEqual(['onSale']);
      cleanup();
      await mount();
      expect(screen.queryByTestId('filter-chip-onSale')).toBeNull();
      expect(pills()).toEqual(['filter-chip-inStock', 'filter-chip-group-tag']);
    });

    it('Customise filter bar opens the Filter bar sheet, where switching On Sale back on returns it to the bar', async () => {
      await mount();
      menu('onSale');
      choose('onSale', 'hide');
      menu('inStock');
      choose('inStock', 'customise');
      expect(screen.queryByTestId('product-settings-sheet')).toBeNull();
      const sheet = within(screen.getByTestId('filter-bar-sheet'));
      const onSaleSwitch = sheet.getByTestId('product-settings-filter-bar-onSale');
      expect(onSaleSwitch.getAttribute('aria-checked')).toBe('false');
      expect(sheet.getByTestId('product-settings-filter-bar-inStock').getAttribute('aria-checked')).toBe('true');
      fireEvent.click(onSaleSwitch);
      expect(hidden()).toEqual([]);
      fireEvent.click(screen.getByTestId('filter-bar-close'));
      expect(screen.queryByTestId('filter-bar-sheet')).toBeNull();
      expect(screen.getByTestId('filter-chip-onSale').getAttribute('aria-pressed')).toBe('false');
    });

    it('Hide from bar on the Tag group takes the pill off and clears its pick', async () => {
      await mount();
      pick('filter-chip-group-tag', 'ptag_organic');
      expect(tiles()).toEqual(['Apple', 'Banana', 'Date']);
      menu('group-tag');
      choose('group-tag', 'hide');
      expect(screen.queryByTestId('filter-chip-group-tag')).toBeNull();
      expect(tiles()).toEqual(all);
      expect(stored().tag).toBeNull();
      expect(hidden()).toEqual(['tag']);
    });

    it('switching On Sale off in the Filter bar sheet turns its filter off too', async () => {
      await mount();
      fireEvent.click(screen.getByTestId('filter-chip-onSale'));
      expect(tiles()).toEqual(['Apple']);
      menu('inStock');
      choose('inStock', 'customise');
      fireEvent.click(screen.getByTestId('product-settings-filter-bar-onSale'));
      expect(hidden()).toEqual(['onSale']);
      expect(stored().onSale).toBe(false);
      expect(tiles()).toEqual(all);
    });

    it('Hide from bar on In Stock takes the pill off and keeps out-of-stock products hidden', async () => {
      await mount();
      fireEvent.click(screen.getByTestId('filter-chip-inStock'));
      expect(tiles()).toEqual(inStockTiles);
      menu('inStock');
      choose('inStock', 'hide');
      expect(screen.queryByTestId('filter-chip-inStock')).toBeNull();
      expect(tiles()).toEqual(inStockTiles);
      expect(hidden()).toEqual(['inStock']);
    });
  });

  // v2's Filter bar drag handles (AUDIT 3) set one order for all pills, kept per store on this device.
  describe('the filter bar order', () => {
    const orderKey = 'medusapos.filter-bar-order.https://store.test';
    const handles = () => within(screen.getByTestId('filter-bar-sheet')).getAllByTestId(/^product-settings-filter-bar-drag-/)
      .map((handle) => handle.dataset.testid!.slice('product-settings-filter-bar-drag-'.length));
    const openSheet = () => {
      fireEvent.click(screen.getByTestId('product-settings-button'));
      fireEvent.click(screen.getByTestId('product-settings-customise-filter-bar'));
    };

    it('opens the four switches in bar order in a separate Filter bar sheet from Product settings', async () => {
      await mount();
      fireEvent.click(screen.getByTestId('product-settings-button'));
      const settings = within(screen.getByTestId('product-settings-sheet'));
      expect(settings.queryByTestId('product-settings-filter-bar-onSale')).toBeNull();
      const block = within(settings.getByTestId('product-settings-filter-bar'));
      fireEvent.click(block.getByTestId('product-settings-customise-filter-bar'));
      expect(screen.queryByTestId('product-settings-sheet')).toBeNull();
      const sheet = within(screen.getByTestId('filter-bar-sheet'));
      expect(handles()).toEqual(DEFAULT_FILTER_BAR_ORDER);
      expect(sheet.getAllByRole('switch').map((control) => control.dataset.testid))
        .toEqual(DEFAULT_FILTER_BAR_ORDER.map((id) => `product-settings-filter-bar-${id}`));
      fireEvent.click(sheet.getByTestId('filter-bar-close'));
      expect(screen.queryByTestId('filter-bar-sheet')).toBeNull();
    });

    it('lists the quick filters, and Remove from bar in one\'s Edit sheet takes it off the bar and the sheet', async () => {
      const storageKey = 'medusapos.saved-filter-buttons.https://store.test';
      localStorage.setItem(storageKey, JSON.stringify([{ id: 'one', name: 'Organic deals', filters: { onSale: true, tag: 'ptag_organic' } },
        { id: 'two', name: 'Apples', filters: {}, search: 'apple' }]));
      await mount();
      const press = async (id: string, shows: string) => {
        fireEvent.click(screen.getByTestId(id));
        await waitFor(() => expect(screen.getByTestId(shows)).toBeTruthy());
      };
      await press('product-settings-button', 'product-settings-customise-filter-bar');
      await press('product-settings-customise-filter-bar', 'filter-bar-quick-1');
      expect(screen.getByTestId('filter-bar-quick-0').getAttribute('aria-label')).toBe('Organic deals, On Sale · Organic');
      await press('filter-bar-quick-0', 'edit-quick-filter-remove');
      await press('edit-quick-filter-remove', 'delete-quick-filter-confirm');
      fireEvent.click(screen.getByTestId('delete-quick-filter-confirm'));
      await waitFor(() => expect(screen.queryByTestId('filter-bar-quick-1')).toBeNull());
      expect(screen.queryByTestId('edit-quick-filter-sheet')).toBeNull();
      expect(screen.getByTestId('filter-bar-quick-0').getAttribute('aria-label')).toBe('Apples, “apple”');
      expect(screen.getByTestId('saved-filter-0').textContent).toBe('Apples');
      expect(screen.queryByTestId('saved-filter-1')).toBeNull();
      expect(JSON.parse(localStorage.getItem(storageKey)!).map(({ id }: { id: string }) => id)).toEqual(['two']);
    });

    it('draws the bar and the sheet rows in the stored order', async () => {
      localStorage.setItem(orderKey, JSON.stringify(['collection', 'onSale', 'tag', 'inStock']));
      stubCollections();
      await mount();
      await screen.findByTestId('filter-chip-group-collection');
      expect(pills()).toEqual(['filter-chip-group-collection', 'filter-chip-onSale', 'filter-chip-group-tag', 'filter-chip-inStock']);
      openSheet();
      expect(handles()).toEqual(['collection', 'onSale', 'tag', 'inStock']);
      expect(screen.getByTestId('product-settings-filter-bar-drag-onSale').getAttribute('aria-label')).toBe('Drag to move On Sale');
    });

    it("each Filter bar handle draws v2's six-dot grip", async () => {
      await mount();
      openSheet();
      expect(handles()).toEqual(DEFAULT_FILTER_BAR_ORDER);
      for (const id of DEFAULT_FILTER_BAR_ORDER) {
        const handle = screen.getByTestId(`product-settings-filter-bar-drag-${id}`);
        expect(handle.querySelectorAll('circle')).toHaveLength(6);
        expect(handle.querySelector('line')).toBeNull();
      }
    });

    it('the row being dragged lifts with a shadow; the others and the dropped row have none', async () => {
      await mount();
      openSheet();
      const onSaleHandle = screen.getByTestId('product-settings-filter-bar-drag-onSale');
      const onSaleRow = onSaleHandle.parentElement!;
      const tagRow = screen.getByTestId('product-settings-filter-bar-drag-tag').parentElement!;
      fireEvent.pointerDown(onSaleHandle, { clientY: 100 });
      fireEvent.pointerMove(window, { clientY: 130 });
      expect(onSaleRow.style.boxShadow).not.toBe('');
      expect(tagRow.style.boxShadow).toBe('');
      fireEvent.pointerUp(window);
      expect(onSaleRow.style.boxShadow).toBe('');
    });

    it('a hidden filter keeps its place: switched back on, On Sale leads the bar again', async () => {
      localStorage.setItem(orderKey, JSON.stringify(['onSale', 'inStock', 'tag', 'collection']));
      localStorage.setItem('medusapos.product-settings.https://store.test', JSON.stringify({ filterBar: { hidden: ['onSale'] } }));
      await mount();
      expect(screen.queryByTestId('filter-chip-onSale')).toBeNull();
      openSheet();
      expect(handles()).toEqual(['onSale', 'inStock', 'tag', 'collection']);
      fireEvent.click(screen.getByTestId('product-settings-filter-bar-onSale'));
      expect(pills()[0]).toBe('filter-chip-onSale');
    });

    it('keeps the mixed order when Tag is hidden and restores it between On Sale and In Stock', async () => {
      localStorage.setItem(orderKey, JSON.stringify(['collection', 'onSale', 'tag', 'inStock']));
      localStorage.setItem('medusapos.product-settings.https://store.test', JSON.stringify({ filterBar: { hidden: ['tag'] } }));
      stubCollections();
      await mount();
      await screen.findByTestId('filter-chip-group-collection');
      expect(pills()).toEqual(['filter-chip-group-collection', 'filter-chip-onSale', 'filter-chip-inStock']);
      openSheet();
      fireEvent.click(screen.getByTestId('product-settings-filter-bar-tag'));
      expect(pills()).toEqual(['filter-chip-group-collection', 'filter-chip-onSale', 'filter-chip-group-tag', 'filter-chip-inStock']);
    });

    it('Restore Default Settings brings back the default order on the bar and in storage', async () => {
      localStorage.setItem(orderKey, JSON.stringify(['tag', 'onSale', 'inStock', 'collection']));
      await mount();
      expect(pills()).toEqual(['filter-chip-group-tag', 'filter-chip-onSale', 'filter-chip-inStock']);
      fireEvent.click(screen.getByTestId('product-settings-button'));
      fireEvent.click(screen.getByTestId('product-settings-restore'));
      expect(pills()).toEqual(['filter-chip-inStock', 'filter-chip-onSale', 'filter-chip-group-tag']);
      expect(JSON.parse(localStorage.getItem(orderKey)!)).toEqual(DEFAULT_FILTER_BAR_ORDER);
      fireEvent.click(screen.getByTestId('product-settings-customise-filter-bar'));
      expect(handles()).toEqual(DEFAULT_FILTER_BAR_ORDER);
    });
  });
});

// v2's Alt+P / Alt+N (lib/shortcuts.ts): what the Sale offers the keyboard, read through the shortcut registry.
describe('ProductsScreen keyboard shortcuts', () => {
  // Read, not run: this harness's sale has no drafts, so a real switchSale would throw.
  const offered = (id: ShortcutId) => renderHook(() => useAvailableShortcuts()).result.current.has(id);
  beforeEach(() => { vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: [{ id: 'shirt', title: 'Shirt',
    status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] }] })); });

  it('checkout.open is unavailable with an empty cart', async () => {
    await mount();
    expect(runShortcut('checkout.open')).toBe(false);
    expect(screen.queryByRole('button', { name: 'Complete sale' })).toBeNull();
    // v2 greys New cart on an empty cart, reversing #610's live-on-empty choice (desk ruling Q4, 2026-12-16).
    expect(offered('sale.new')).toBe(false);
    expect(offered('search.focus')).toBe(true);
  });

  it('sale.new is available with one line', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    expect(offered('sale.new')).toBe(true);
  });

  it('on a phone Alt+F switches from Cart to Products, focuses search once and keeps the line', async () => {
    setWindowWidth(390, 844);
    try {
      await mount();
      fireEvent.click(screen.getByTestId('product-tile-Shirt'));
      fireEvent.click(screen.getByTestId('phone-tab-cart'));
      const line = cartLineCells('Shirt');
      expect(screen.queryByRole('searchbox')).toBeNull();
      await act(async () => { expect(runShortcut('search.focus')).toBe(true); });
      expect(screen.getByTestId('phone-tab-products').getAttribute('aria-selected')).toBe('true');
      expect(document.activeElement).toBe(screen.getByRole('searchbox'));
      fireEvent.click(screen.getByTestId('phone-tab-cart'));
      expect(cartLineCells('Shirt')).toEqual(line);
    } finally { act(() => setWindowWidth(1280)); }
  });

  it('on a phone Alt+F focuses search and stays on Products', async () => {
    setWindowWidth(390, 844);
    try {
      await mount();
      const search = screen.getByRole('searchbox');
      act(() => { search.blur(); });
      expect(document.activeElement).not.toBe(search);
      await act(async () => { expect(runShortcut('search.focus')).toBe(true); });
      expect(document.activeElement).toBe(search);
      expect(screen.getByTestId('phone-tab-products').getAttribute('aria-selected')).toBe('true');
    } finally { act(() => setWindowWidth(1280)); }
  });

  it('sale.void and discount.open are unavailable with an empty cart', async () => {
    await mount();
    expect(offered('sale.void')).toBe(false);
    expect(offered('discount.open')).toBe(false);
  });

  it('sale.void opens the Void confirm and keeps the line in the cart', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await act(async () => { expect(runShortcut('sale.void')).toBe(true); });
    expect(screen.getByTestId('cart-void-dialog')).toBeTruthy();
    expect(cartLine('Shirt')).toBeTruthy();
  });

  it("sale.void is unavailable on the phone layout's Products view and available in its Cart view", async () => {
    setWindowWidth(360);
    try {
      await mount();
      fireEvent.click(screen.getByTestId('product-tile-Shirt'));
      await act(async () => { expect(runShortcut('sale.void')).toBe(false); });
      expect(screen.queryByTestId('cart-void-dialog')).toBeNull();
      fireEvent.click(screen.getByTestId('phone-tab-cart'));
      expect(screen.queryByTestId('cart-void-dialog')).toBeNull();
      await act(async () => { expect(runShortcut('sale.void')).toBe(true); });
      expect(screen.getByTestId('cart-void-dialog')).toBeTruthy();
    } finally { act(() => setWindowWidth(1280)); }
  });

  it('discount.open opens the Add Discount sheet with one line', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await act(async () => { expect(runShortcut('discount.open')).toBe(true); });
    expect(screen.getByTestId('cart-add-discount-sheet')).toBeTruthy();
  });

  it('cart.previous and cart.next are unavailable with one sale', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    expect(offered('cart.previous')).toBe(false);
    expect(offered('cart.next')).toBe(false);
  });

  it('checkout.open is available with one line, and opens the tender as the cart\'s Checkout does', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await act(async () => { expect(runShortcut('checkout.open')).toBe(true); });
    expect(screen.getByRole('button', { name: 'Complete sale' })).toBeTruthy();
    // The tender is not the cart stage: neither Checkout nor New sale runs from there.
    expect(runShortcut('checkout.open')).toBe(false);
    expect(offered('sale.new')).toBe(false);
    expect(offered('search.focus')).toBe(false);
  });

  it('sale.new and checkout.open are unavailable while the sale is saving', async () => {
    let save!: () => void;
    const record = vi.fn(() => new Promise<void>((resolve) => { save = resolve; }));
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), record });
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
    expect(record).toHaveBeenCalledTimes(1);
    expect(offered('sale.new')).toBe(false);
    expect(runShortcut('checkout.open')).toBe(false);
    await act(async () => { save(); });
    expect(screen.getByRole('button', { name: 'Print receipt' })).toBeTruthy();
    expect(offered('sale.new')).toBe(false);
  });
});
