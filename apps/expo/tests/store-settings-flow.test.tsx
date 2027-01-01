// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { useEffect, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { SignInError, StoreSettingsError, type StoreSettings as PricingSettings, type StoreSettingsChoices, type TallyConnector } from '@tallyui/core';
import { useCatalogueSnapshot } from '../lib/catalogue-snapshot';
import ProductsScreen from '../components/sale-screen';
import { FrameMenuButton } from '../components/app-frame';
import { StoreSettingsGate, type TillCatalogueLeafProps } from '../components/till-catalogue-gate';
import { storeConfig } from '../lib/config';
import { DEMO_ACCOUNTS } from '../lib/demo';
import { READ_LIMIT_MS } from '../lib/limited-fetch';
import { PortalHost } from '@tallyui/primitives';
import { setWindowWidth } from './window-width';
import { confirmOfflineTake, pickMethod, take, takeLeg, tenderBalance, tenderLegs } from './tender-pane';
import { DEFAULT_CART_SETTINGS, saveCartSettings } from '../lib/cart-settings';
import { useOutboxContext } from '../lib/outbox-context';
import { draftsCollection, openOrderStore } from '../lib/order-store';
import { capabilities, storeSettings } from './pos-connector-mock';
import * as posConnector from '../lib/pos-connector';
import { POS_CONNECTOR_ID } from '../lib/pos-connector';
import { useSession } from '../lib/session-context';
import { sessionFixture } from './session-fixture';
import {
  fetchStoreSettings, fetchTaxRates, loadCachedPricing, loadCachedSettings, loadSettingsChoice, saveCachedPricing, saveCachedSettings, saveSettingsChoice, type StoreSettings,
  StoreSettingsError as AppStoreSettingsError,
} from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { useRegister } from '../lib/register-context';
import { openRegisterFixture } from './register-fixture';

vi.mock('../lib/pos-connector', async (importOriginal) => (await import('./pos-connector-mock')).mockPosConnector(importOriginal));
// Stack.Screen renders nothing but records its options, so a test can read the header title.
const { stackScreen } = vi.hoisted(() => ({ stackScreen: vi.fn((_props: { options?: { title?: string; headerLeft?: () => ReactElement | null } }) => null) }));
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, router: { replace: vi.fn(), push: vi.fn() }, Stack: { Screen: stackScreen } }));
// jsdom drops class names; the text's own is echoed so a test can read the colour of a message.
vi.mock('../components/app-text', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../components/app-text')>();
  const { forwardRef } = await import('react');
  return { ...actual, AppText: forwardRef<never, Parameters<typeof actual.AppText>[0]>((props, ref) =>
    <actual.AppText ref={ref} {...props} {...{ dataSet: { class: props.className } }} />) };
});
// expo-localization's native module isn't available under vitest.
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }] }));
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(), useOutboxOrders: () => null }));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
// The register (ADR 0017): bound and open (register-fixture.ts); register-screen.test.tsx covers the gate itself.
vi.mock('../lib/register-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
vi.mock('../lib/store-settings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn(), fetchTaxRates: vi.fn(),
}));

const session = { baseUrl: 'https://store.test', email: 'cashier@store.test', token: 'jwt' };
const lineTaxRounding = { granularity: 'per_line_items', mode: 'half_up' } as const;
const settings: StoreSettings = {
  storeName: 'Test shop', currency: 'EUR', location: { id: 'loc', name: 'Copenhagen', countryCode: 'dk' },
};
const pricing: PricingSettings = {
  currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
  pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' },
};
const regions = [{ id: 'reg_eu', name: 'Europe' }, { id: 'reg_de', name: 'Germany' }];
const reducedPricing: PricingSettings = { ...pricing, taxRatesPpm: { default: 250000, 'override:txr_red': 100000 },
  allTaxRates: [{ id: 'txr_red', name: 'Reduced', rate: '10', location: { country: 'dk' },
    rules: [{ reference: 'product', referenceId: 'shirt' }, { reference: 'product', referenceId: 'cap' }] }] };
const channels = [{ id: 'pk_1', name: 'Shop' }, { id: 'pk_2', name: 'Web' }];
const shirt = { id: 'shirt', title: 'Shirt', status: 'published',
  variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] };
const choiceRequired = (choices: StoreSettingsChoices) => new StoreSettingsError('choice_required', 'Choose', choices);
const NO_CURRENCY = 'The store has no default currency. Set one in Medusa Admin under Settings, Store.';
const signedIn = () => sessionFixture(session);
const button = (name: string) => screen.getByRole('button', { name });
// TallyUI 3.19.0's popover editor: a line's Remove is in its quantity popover.
const removeLine = (name: string) => { fireEvent.click(button(`Edit quantity of ${name}`)); fireEvent.click(screen.getByTestId('quantity-popover-remove')); };
// Keep a balance due while the settings read settles or the cashier voids the leg.
async function payByCard() { await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); }); takeLeg('external', '5.00'); }
const pos = () => screen.findByRole('searchbox');

beforeEach(() => {
  setWindowWidth(1280);
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  // Each test states the calls it expects; any other call fails instead of reaching the network.
  storeSettings.mockReset().mockRejectedValue(new Error('Unexpected storeSettings call'));
  capabilities.mockReset().mockResolvedValue({ orderCreate: 3, register: 1,
    taxRounding: { granularity: 'per_order', mode: 'half_away_from_zero' } });
  vi.mocked(fetchStoreSettings).mockResolvedValue(settings);
  vi.mocked(fetchTaxRates).mockReset().mockResolvedValue(undefined);
  vi.mocked(useSession).mockReturnValue(signedIn());
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
  // Not null: this file's tender tests aren't about the order store opening (#86 review, item 5; see products-screen.test.tsx).
  vi.mocked(useOutboxContext).mockReturnValue({ orders: {} as never, state: { pending: 0, sending: false }, recent: [], savesInFlight: 0, stuckCommandIds: [],
    record: vi.fn().mockResolvedValue(undefined), flush: vi.fn().mockResolvedValue(undefined), requeue: vi.fn().mockResolvedValue(0), discard: vi.fn(), markAttentionHandled: vi.fn().mockResolvedValue(true), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn().mockResolvedValue(false) });
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [shirt], state: 'synced', error: null, lastSyncedAt: null,
    stockOverlay: undefined, lastStockCheckAt: null, reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('Till stock location (TU#2343)', () => {
  const doc = { variants: [{ manage_inventory: true, inventory_items: [{ required_quantity: 1, inventory: { location_levels: [
    { location_id: 'loc', stocked_quantity: 5, reserved_quantity: 1 },
    { location_id: 'loc2', stocked_quantity: 7, reserved_quantity: 0 },
  ] } }] }] };
  const record = vi.fn((props: TillCatalogueLeafProps) => props.connector.traits.product.getStock(doc).quantity);
  function Leaf(props: TillCatalogueLeafProps) {
    useEffect(() => { record(props); });
    return null;
  }
  const renderGate = () => render(<StoreSettingsGate session={session} Leaf={Leaf} signOut={vi.fn()}
    onUnauthorized={vi.fn()} onNoPosAccess={vi.fn()} onCapabilities={vi.fn()} />);

  beforeEach(() => {
    saveCachedSettings(localStorage, session.baseUrl, settings);
    saveCachedPricing(localStorage, session.baseUrl, pricing);
    storeSettings.mockResolvedValue(pricing);
  });

  it('G1 counts only the till location when the fetch confirms it', async () => {
    renderGate();
    await waitFor(() => expect(record.mock.lastCall?.[0].settings).toBe(settings));
    expect(record).toHaveLastReturnedWith(4);
  });

  it('G2 counts only the new location after the fetch changes it', async () => {
    const next = { ...settings, location: { ...settings.location, id: 'loc2' } };
    vi.mocked(fetchStoreSettings).mockResolvedValueOnce(next);
    renderGate();
    await waitFor(() => expect(record.mock.lastCall?.[0].settings).toBe(next));
    expect(record).toHaveLastReturnedWith(7);
  });

  it('G3 keeps the cached connector when the fetch confirms the location', async () => {
    let resolveRead!: (value: StoreSettings) => void;
    vi.mocked(fetchStoreSettings).mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve; }));
    renderGate();
    await waitFor(() => expect(record).toHaveBeenCalled());
    const before = record.mock.lastCall![0].connector;
    await act(async () => { resolveRead(settings); });
    expect(record.mock.lastCall![0].settings).toBe(settings);
    expect(record.mock.lastCall![0].connector).toBe(before);
  });
});

describe('store settings flow', () => {
  it('re-reads failed pricing settings when the store comes back while the device stays online', async () => {
    saveCachedPricing(localStorage, session.baseUrl, pricing);
    storeSettings.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue(pricing);
    const view = render(<ProductsScreen />);
    await pos();
    const pull = vi.mocked(useReplicatedProducts);
    const synced = pull.mock.results[0].value;
    await act(async () => { view.rerender(<ProductsScreen />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(storeSettings).toHaveBeenCalledOnce();
    pull.mockReturnValue({ ...synced, state: 'offline' });
    await act(async () => { view.rerender(<ProductsScreen />); });
    expect(storeSettings).toHaveBeenCalledOnce();
    pull.mockReturnValue(synced);
    await act(async () => { view.rerender(<ProductsScreen />); });
    expect(storeSettings).toHaveBeenCalledTimes(2);
  });

  it('re-reads the outer store settings when the store comes back while the device stays online', async () => {
    saveCachedSettings(localStorage, session.baseUrl, settings);
    saveCachedPricing(localStorage, session.baseUrl, pricing);
    storeSettings.mockResolvedValue(pricing);
    vi.mocked(fetchStoreSettings).mockRejectedValueOnce(new AppStoreSettingsError('unreachable', 'Could not reach the backend.')).mockResolvedValue(settings);
    const view = render(<ProductsScreen />);
    await pos();
    expect(fetchStoreSettings).toHaveBeenCalledOnce();
    const pull = vi.mocked(useReplicatedProducts);
    const synced = pull.mock.results[0].value;
    pull.mockReturnValue({ ...synced, state: 'offline' });
    await act(async () => { view.rerender(<ProductsScreen />); });
    expect(fetchStoreSettings).toHaveBeenCalledTimes(1);
    pull.mockReturnValue(synced);
    await act(async () => { view.rerender(<ProductsScreen />); });
    expect(fetchStoreSettings).toHaveBeenCalledTimes(2);
  });

  it('does not re-read settings when the store comes back and they are fine', async () => {
    storeSettings.mockResolvedValue(pricing);
    const view = render(<ProductsScreen />);
    await pos();
    const pull = vi.mocked(useReplicatedProducts);
    const synced = pull.mock.results[0].value;
    pull.mockReturnValue({ ...synced, state: 'offline' });
    await act(async () => { view.rerender(<ProductsScreen />); });
    pull.mockReturnValue(synced);
    await act(async () => { view.rerender(<ProductsScreen />); });
    expect(storeSettings).toHaveBeenCalledOnce();
    expect(fetchStoreSettings).toHaveBeenCalledOnce();
  });

  it('re-reads failed pricing settings when the store answers errors and then syncs again while the device stays online', async () => {
    saveCachedPricing(localStorage, session.baseUrl, pricing);
    storeSettings.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue(pricing);
    const view = render(<ProductsScreen />);
    await pos();
    expect(storeSettings).toHaveBeenCalledOnce();
    const pull = vi.mocked(useReplicatedProducts);
    const synced = pull.mock.results[0].value;
    pull.mockReturnValue({ ...synced, state: 'error' });
    await act(async () => { view.rerender(<ProductsScreen />); });
    expect(storeSettings).toHaveBeenCalledOnce();
    pull.mockReturnValue(synced);
    await act(async () => { view.rerender(<ProductsScreen />); });
    expect(storeSettings).toHaveBeenCalledTimes(2);
  });

  it('re-reads the store settings when the network comes back', async () => {
    saveCachedPricing(localStorage, session.baseUrl, pricing);
    storeSettings.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(pricing);
    render(<ProductsScreen />);
    await pos();
    expect(screen.queryByText('Offline')).toBeNull();
    act(() => { window.dispatchEvent(new Event('offline')); });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(storeSettings).toHaveBeenCalledTimes(2);
  });

  it('re-reads the outer store settings on reconnect when the first read failed with nothing cached', async () => {
    vi.mocked(fetchStoreSettings).mockRejectedValueOnce(new AppStoreSettingsError('unreachable', 'Store unreachable')).mockResolvedValueOnce(settings);
    storeSettings.mockResolvedValue(pricing);
    render(<ProductsScreen />);
    expect(await screen.findByText('Store unreachable')).toBeTruthy();
    expect(screen.queryByRole('searchbox')).toBeNull();
    act(() => { window.dispatchEvent(new Event('offline')); });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(fetchStoreSettings).toHaveBeenCalledTimes(2);
    await pos();
  });

  it('does not re-read the outer store settings by itself while the network stays online and the store stays unreachable', async () => {
    vi.mocked(fetchStoreSettings).mockRejectedValue(new AppStoreSettingsError('unreachable', 'Store unreachable'));
    render(<ProductsScreen />);
    await screen.findByText('Store unreachable');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(fetchStoreSettings).toHaveBeenCalledTimes(1);

    act(() => { window.dispatchEvent(new Event('offline')); });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(fetchStoreSettings).toHaveBeenCalledTimes(2);
  });

  it('re-reads once when the connection returns to a till that opened online, and leaves the open sale alone', async () => {
    storeSettings.mockResolvedValueOnce(pricing).mockResolvedValue({ ...pricing, taxRatesPpm: { default: 100000 } });
    render(<ProductsScreen />);
    await pos();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    act(() => { window.dispatchEvent(new Event('offline')); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(storeSettings).toHaveBeenCalledOnce();
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(storeSettings).toHaveBeenCalledTimes(2);
    expect(fetchStoreSettings).toHaveBeenCalledOnce();
    expect(within(screen.getByTestId('cart-footer')).getByTestId('cart-checkout').textContent).toBe('Checkout €15.00');
  });

  describe('tax rates read again while the till is open', () => {
    const at = (ppm: number, more: Partial<PricingSettings> = {}): PricingSettings => ({ ...pricing, taxRatesPpm: { default: ppm }, ...more });
    const cap = { ...shirt, id: 'cap', title: 'Cap', variants: [{ ...shirt.variants[0], id: 'cap-blue' }] };
    const pull = vi.mocked(useReplicatedProducts);
    const foot = () => within(screen.getByTestId('cart-footer'));
    const due = () => foot().getByTestId('cart-checkout').textContent;
    const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    const drop = () => act(async () => { window.dispatchEvent(new Event('offline')); });
    const comeBack = () => act(async () => { window.dispatchEvent(new Event('online')); });
    const add = (name = 'Shirt') => fireEvent.click(screen.getByTestId(`product-tile-${name}`));
    const checkout = () => act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
    const newSale = async () => { await act(async () => { fireEvent.click(button('New sale')); }); await settle(); };
    const sold = () => vi.mocked(useOutboxContext().record).mock.calls.map(([order]) => [order.totalMinor, order.taxMinor]);
    async function open() {
      let view!: ReturnType<typeof render>;
      await act(async () => { view = render(<><ProductsScreen /><PortalHost /></>); });
      await pos();
      expect(storeSettings).toHaveBeenCalledTimes(1);
      return () => act(async () => { view.rerender(<><ProductsScreen /><PortalHost /></>); });
    }
    async function pay() {
      await checkout();
      pickMethod('external');
      await act(async () => { take(); });
      await screen.findByRole('button', { name: 'New sale' });
    }
    /** The next read answers only when the test says so. */
    function holdRead() {
      let answer!: (value: PricingSettings) => Promise<void>;
      storeSettings.mockImplementationOnce(() => new Promise((resolve) => {
        answer = async (value) => { await act(async () => { resolve(value); }); await settle(); };
      }));
      return (value: PricingSettings) => answer(value);
    }

    it.each<[string, PricingSettings, PricingSettings, number[], number[]]>([
      ['T1 lowered, tax on top', at(250000), at(100000), [1500, 300], [1320, 120]],
      ['T2 raised, tax on top', at(250000), at(300000), [1500, 300], [1560, 360]],
      ['T3 lowered, prices with tax inside', at(250000, { pricesIncludeTax: true }), at(100000, { pricesIncludeTax: true }), [1200, 240], [1200, 109]],
    ])('%s: the next sale charges the new rate, with nothing pressed', async (_name, before, after, first, second) => {
      storeSettings.mockResolvedValueOnce(before).mockResolvedValue(after);
      await open();
      add();
      expect(due()).toBe(`Checkout €${(first[0] / 100).toFixed(2)}`);
      await pay();
      await newSale();
      add();
      expect(due()).toBe(`Checkout €${(second[0] / 100).toFixed(2)}`);
      await pay();
      expect(sold()).toEqual([first, second]);
    }, 20000);

    it('T4 a product with its own rate changes, and the others keep theirs', async () => {
      const own = (rate: number): PricingSettings => ({ ...pricing, taxRatesPpm: { default: 250000, 'override:txr_own': rate * 10000 },
        allTaxRates: [{ id: 'txr_own', name: 'Own', rate: String(rate), location: { country: 'dk' }, rules: [{ reference: 'product', referenceId: 'shirt' }] }] });
      storeSettings.mockResolvedValueOnce(own(10)).mockResolvedValue(own(5));
      pull.mockReturnValue({ ...(pull as unknown as () => ReturnType<typeof useReplicatedProducts>)(), products: [cap, shirt] });
      await open();
      const sell = async () => { add('Shirt'); add('Cap'); await pay(); await newSale(); };
      await sell();
      await sell();
      const lineRates = vi.mocked(useOutboxContext().record).mock.calls.map(([order]) =>
        order.lines.map((line) => line.taxLines.map(({ ratePpm }) => ratePpm)));
      expect(lineRates).toEqual([[[100000], [250000]], [[50000], [250000]]]);
      expect(sold()).toEqual([[2820, 420], [2760, 360]]);
    }, 20000);

    it('T5 a discounted sale is taxed at the new rate on the discounted amount', async () => {
      storeSettings.mockResolvedValueOnce(at(250000)).mockResolvedValue(at(100000));
      // Discounts need a store that takes them (order.create 2 or later).
      vi.mocked(useSession).mockReturnValue({ ...signedIn(),
        session: { ...session, capabilities: { orderCreate: 3, taxRounding: lineTaxRounding } } });
      await open();
      add();
      await pay();
      await newSale();
      add();
      fireEvent.click(screen.getByTestId('cart-add-menu'));
      await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Add Discount' })); });
      const sheet = within(screen.getByTestId('cart-add-discount-sheet'));
      fireEvent.click(sheet.getByRole('button', { name: 'Percent' }));
      fireEvent.change(sheet.getByLabelText('Discount value'), { target: { value: '10' } });
      fireEvent.click(sheet.getByRole('button', { name: 'Add Discount' }));
      expect(due()).toBe('Checkout €11.88');
      await pay();
      expect(sold()).toEqual([[1500, 300], [1188, 108]]);
    }, 20000);

    it('T6 a failed read keeps the last rates and says nothing', async () => {
      storeSettings.mockResolvedValueOnce(at(250000)).mockRejectedValue(new TypeError('Failed to fetch'));
      await open();
      add();
      await pay();
      expect(storeSettings).toHaveBeenCalledTimes(2);
      await newSale();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByTestId('till-settings-notice')).toBeNull();
      expect(screen.queryByText(/Failed to fetch|Store unreachable/)).toBeNull();
      add();
      expect(due()).toBe('Checkout €15.00');
      await pay();
      expect(sold()).toEqual([[1500, 300], [1500, 300]]);
    }, 20000);

    it('T7 a sale completed offline reads nothing; the return reads once', async () => {
      storeSettings.mockResolvedValueOnce(at(250000)).mockResolvedValue(at(100000));
      await open();
      await drop();
      add();
      await checkout();
      pickMethod('external');
      take();
      await confirmOfflineTake();
      await screen.findByRole('button', { name: 'New sale' });
      await newSale();
      await act(async () => { fireEvent.click(screen.getByTestId('catalogue-sync')); });
      expect(storeSettings).toHaveBeenCalledTimes(1);
      await comeBack();
      await settle();
      expect(storeSettings).toHaveBeenCalledTimes(2);
      add();
      expect(due()).toBe('Checkout €13.20');
    }, 20000);

    it('T8 an answer during the next cart leaves that sale alone and applies to the one after', async () => {
      storeSettings.mockResolvedValueOnce(at(250000));
      const answer = holdRead();
      storeSettings.mockResolvedValue(at(100000));
      await open();
      add();
      await pay();
      await newSale();
      add();
      await answer(at(100000));
      expect(due()).toBe('Checkout €15.00');
      expect(screen.getByTestId('till-settings-notice')).toBeTruthy();
      add();
      expect(due()).toBe('Checkout €30.00');
      await pay();
      await newSale();
      add();
      expect(due()).toBe('Checkout €13.20');
      expect(sold()).toEqual([[1500, 300], [3000, 600]]);
    }, 20000);

    it('T9 an answer during a payment, and after the first of two, changes neither the total nor the taken payment', async () => {
      storeSettings.mockResolvedValueOnce(at(250000));
      const duringPayment = holdRead();
      const partPaid = holdRead();
      storeSettings.mockResolvedValue(at(50000));
      await open();
      add();
      await drop();
      await comeBack();
      await checkout();
      expect(tenderBalance()).toBe('€15.00');
      await duringPayment(at(100000));
      expect(tenderBalance()).toBe('€15.00');
      takeLeg('external', '5.00');
      await drop();
      await comeBack();
      await partPaid(at(50000));
      expect(storeSettings).toHaveBeenCalledTimes(3);
      expect(tenderLegs()).toEqual(['Card terminal €5.00']);
      expect(tenderBalance()).toBe('€10.00');
      pickMethod('external');
      await act(async () => { take(); });
      await screen.findByRole('button', { name: 'New sale' });
      expect(sold()).toEqual([[1500, 300]]);
      await newSale();
      add();
      expect(due()).toBe('Checkout €12.60');
    }, 20000);

    it('T10 a completed sale reads once at its receipt, and not again on a re-render or on closing it', async () => {
      storeSettings.mockResolvedValue(at(250000));
      const rerender = await open();
      add();
      await checkout();
      expect(storeSettings).toHaveBeenCalledTimes(1);
      pickMethod('external');
      await act(async () => { take(); });
      await screen.findByRole('button', { name: 'New sale' });
      expect(storeSettings).toHaveBeenCalledTimes(2);
      await rerender();
      await newSale();
      await rerender();
      expect(storeSettings).toHaveBeenCalledTimes(2);
    }, 20000);

    it('T10 a till that goes straight on without a receipt reads once too', async () => {
      saveCartSettings(localStorage, session.baseUrl, { ...DEFAULT_CART_SETTINGS, autoShowReceipt: false });
      storeSettings.mockResolvedValue(at(250000));
      await open();
      add();
      await checkout();
      pickMethod('external');
      await act(async () => { take(); });
      await screen.findByTestId('cart-empty');
      await settle();
      expect(screen.queryByRole('button', { name: 'New sale' })).toBeNull();
      expect(storeSettings).toHaveBeenCalledTimes(2);
    }, 20000);

    it('T10 a sale whose save failed reads nothing until Continue leaves it, stored, without a receipt', async () => {
      storeSettings.mockResolvedValue(at(250000));
      const outbox = useOutboxContext();
      vi.mocked(outbox.record).mockRejectedValue(new Error('Storage full'));
      vi.mocked(outbox.isStored).mockResolvedValue(true);
      await open();
      add();
      await checkout();
      pickMethod('external');
      await act(async () => { take(); });
      const leave = await screen.findByRole('button', { name: 'Continue' });
      expect(storeSettings).toHaveBeenCalledTimes(1);
      await act(async () => { fireEvent.click(leave); });
      await settle();
      expect(screen.getByTestId('cart-empty')).toBeTruthy();
      expect(storeSettings).toHaveBeenCalledTimes(2);
    }, 20000);

    it('T17 a sale emptied by hand reads nothing', async () => {
      storeSettings.mockResolvedValue(at(250000));
      await open();
      add();
      removeLine('Shirt');
      await settle();
      expect(screen.getByTestId('cart-empty')).toBeTruthy();
      expect(storeSettings).toHaveBeenCalledTimes(1);
    });

    it('the sync button reads the rates besides its sync: a new rate applies at once to an empty cart, the same rates change nothing', async () => {
      storeSettings.mockResolvedValueOnce(at(250000)).mockResolvedValueOnce(at(250000)).mockResolvedValue(at(100000));
      await open();
      const { syncNow } = pull.mock.results[0].value;
      const context = () => pull.mock.lastCall![1];
      const before = context();
      const press = async () => { await act(async () => { fireEvent.click(screen.getByTestId('catalogue-sync')); }); await settle(); };
      await press();
      expect([syncNow.mock.calls.length, storeSettings.mock.calls.length]).toEqual([1, 2]);
      // A new context would restart the catalogue's replication.
      expect(context()).toBe(before);
      await press();
      expect([syncNow.mock.calls.length, storeSettings.mock.calls.length]).toEqual([2, 3]);
      expect(context()).not.toBe(before);
      add();
      expect(due()).toBe('Checkout €13.20');
    });

    it('a read after a sale that asks for a choice waits for New sale, and a parked sale is still there after it', async () => {
      // Parking needs a real order store.
      const store = await openOrderStore(session.baseUrl);
      onTestFinished(async () => { cleanup(); await store.close(); });
      vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), orders: store.orders });
      const parked = async () => (await draftsCollection(store.orders)!.find().exec()).filter((draft) => !('live' in JSON.parse(draft.toJSON().data))).map((draft) => draft.id);
      pull.mockReturnValue({ ...(pull as unknown as () => ReturnType<typeof useReplicatedProducts>)(), products: [cap, shirt] });
      storeSettings.mockResolvedValueOnce(at(250000)).mockRejectedValue(choiceRequired({ regions }));
      await open();
      add('Cap');
      await act(async () => { fireEvent.click(screen.getByTestId('new-sale-tab')); });
      await vi.waitFor(async () => expect(await parked()).toHaveLength(1));
      const [capSale] = await parked();
      add();
      await pay();
      await vi.waitFor(() => expect(storeSettings).toHaveBeenCalledTimes(2));
      await settle();
      expect(button('New sale')).toBeTruthy();
      expect(screen.queryAllByTestId(/^choice-option-/)).toHaveLength(0);
      expect(sold()).toEqual([[1500, 300]]);
      await newSale();
      expect((await screen.findAllByTestId(/^choice-option-/)).length).toBeGreaterThan(0);
      storeSettings.mockReset().mockResolvedValue(at(250000));
      fireEvent.click(screen.getByTestId('choice-option-reg_eu'));
      await act(async () => { fireEvent.click(screen.getByText('Continue')); });
      await pos();
      expect(await parked()).toEqual([capSale]);
      const tab = await screen.findByTestId(`open-sale-tab-${capSale}`);
      await act(async () => { fireEvent.click(tab); });
      await vi.waitFor(() => expect(due()).toBe('Checkout €15.00'));
    });

    describe('and the list of them that Settings and Products show', () => {
      type Rates = StoreSettings['taxRates'];
      const list = (rate: number): Rates => [{ name: 'Moms', rate, isDefault: true }];
      const known: StoreSettings = { ...settings, regions, taxRates: list(25) };
      const readList = vi.mocked(fetchTaxRates);
      const stored = () => loadCachedSettings(localStorage, session.baseUrl);
      const sync = async () => { await act(async () => { fireEvent.click(screen.getByTestId('catalogue-sync')); }); await settle(); };
      /** The next read of the list answers only when the test says so. */
      function holdList() {
        let answer!: (rates: Rates) => void;
        readList.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
        return (rates: Rates) => act(async () => { answer(rates); });
      }
      beforeEach(() => {
        vi.mocked(fetchStoreSettings).mockResolvedValue(known);
        storeSettings.mockResolvedValue(at(250000));
      });

      it.each([['a new list', list(10)], ['an empty list', []]])('after a sale %s is stored, and nothing else changes', async (_, next) => {
        readList.mockResolvedValue(next);
        await open();
        expect(readList).not.toHaveBeenCalled();
        add();
        await pay();
        await settle();
        expect(readList.mock.calls).toEqual([[expect.objectContaining({ baseUrl: session.baseUrl, token: 'jwt' }), 'dk']]);
        expect(stored()).toEqual({ ...known, taxRates: next });
      }, 20000);

      it('is read again when the connection returns, and not while there is none', async () => {
        readList.mockResolvedValue(list(10));
        await open();
        await drop();
        await sync();
        expect(readList).not.toHaveBeenCalled();
        await comeBack();
        await settle();
        expect(readList).toHaveBeenCalledTimes(1);
        expect(stored()).toEqual({ ...known, taxRates: list(10) });
      });

      it('a failed read keeps the old list and says nothing', async () => {
        await open();
        await sync();
        expect(readList).toHaveBeenCalledTimes(1);
        expect(stored()).toEqual(known);
        expect(screen.queryByRole('alert')).toBeNull();
        expect(screen.queryByTestId('till-settings-notice')).toBeNull();
        expect(useSession().signOut).not.toHaveBeenCalled();
      });

      it('changes under an open sale without touching it', async () => {
        readList.mockResolvedValue(list(10));
        await open();
        add();
        await sync();
        expect(stored()?.taxRates).toEqual(list(10));
        expect(due()).toBe('Checkout €15.00');
        await pay();
        expect(sold()).toEqual([[1500, 300]]);
      }, 20000);

      it('stays stored when a checkout reads the regions again', async () => {
        readList.mockResolvedValue(list(10));
        await open();
        await sync();
        vi.mocked(fetchStoreSettings).mockResolvedValue({ ...known, regions: regions.slice(0, 1) });
        add();
        await checkout();
        await settle();
        expect(stored()).toEqual({ ...known, regions: regions.slice(0, 1), taxRates: list(10) });
      });

      it('of two reads answered in the wrong order the newer one stays', async () => {
        const older = holdList();
        const newer = holdList();
        await open();
        await sync();
        await sync();
        expect(readList).toHaveBeenCalledTimes(2);
        await newer(list(5));
        await older(list(10));
        expect(stored()?.taxRates).toEqual(list(5));
      });

      it('an unchanged list writes nothing', async () => {
        readList.mockResolvedValue(list(25));
        await open();
        const write = vi.spyOn(localStorage, 'setItem');
        await sync();
        expect(readList).toHaveBeenCalledTimes(1);
        expect(write.mock.calls.filter(([key]) => key === `medusapos.settings.${session.baseUrl}`)).toEqual([]);
      });

      it.each<[string, (view: { unmount: () => void }) => void]>([
        ['the stored settings name another country', () => saveCachedSettings(localStorage, session.baseUrl, { ...known, location: { ...known.location, countryCode: 'de' } })],
        ['the till is gone', ({ unmount }) => unmount()],
      ])('an answer that lands when %s changes nothing', async (_, meanwhile) => {
        const answer = holdList();
        let view!: ReturnType<typeof render>;
        await act(async () => { view = render(<><ProductsScreen /><PortalHost /></>); });
        await pos();
        await sync();
        await act(async () => { meanwhile(view); });
        const before = stored();
        await answer(list(10));
        expect(stored()).toEqual(before);
        expect(before?.taxRates).toEqual(list(25));
      });

      it("a read of the settings that lands after a newer read of the list keeps that list", async () => {
        saveCachedSettings(localStorage, session.baseUrl, known);
        let start!: (value: StoreSettings) => void;
        vi.mocked(fetchStoreSettings).mockImplementationOnce(() => new Promise((resolve) => { start = resolve; }));
        readList.mockResolvedValue(list(10));
        await open();
        await sync();
        await act(async () => { start({ ...known, storeName: 'New name' }); });
        expect(stored()).toEqual({ ...known, storeName: 'New name', taxRates: list(10) });
      });

      it('without storage a sale and its reads go on', async () => {
        const refuse = () => { throw new Error('Storage refused'); };
        vi.stubGlobal('localStorage', { getItem: refuse, setItem: refuse, removeItem: refuse });
        readList.mockResolvedValue(list(10));
        await open();
        await sync();
        expect(readList).toHaveBeenCalledTimes(1);
        add();
        expect(due()).toBe('Checkout €15.00');
      });
    });
  });

  it('keeps a sale in tender through a reconnect retry that fails and one that resolves to another region (a money rule)', async () => {
    saveCachedPricing(localStorage, session.baseUrl, pricing);
    let settle!: { resolve: (value: PricingSettings) => void; reject: (error: unknown) => void };
    storeSettings.mockImplementation(() => new Promise((resolve, reject) => { settle = { resolve, reject }; }));
    render(<ProductsScreen />);
    await vi.waitFor(() => expect(storeSettings).toHaveBeenCalledOnce());
    await act(async () => { settle.reject(new TypeError('Failed to fetch')); });
    await pos();
    expect(screen.queryByText('Offline')).toBeNull();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
    expect(tenderLegs()).toEqual(['Card terminal €5.00']);

    act(() => { window.dispatchEvent(new Event('offline')); });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(storeSettings).toHaveBeenCalledTimes(2);
    await act(async () => { settle.reject(new TypeError('Failed to fetch')); });
    expect(tenderLegs()).toEqual(['Card terminal €5.00']);
    expect(button('Complete sale')).toBeTruthy();
    expect(screen.queryByText('Offline')).toBeNull();

    const shirtDe = { ...shirt, variants: [{ ...shirt.variants[0], prices: [{ amount: 20, currency_code: 'eur' }] }] };
    vi.mocked(useReplicatedProducts).mockImplementation((_connector, context) => ({ products: [context.pricingContext?.region_id === 'reg_de' ? shirtDe : shirt],
      state: 'synced', error: null, lastSyncedAt: null, stockOverlay: undefined, lastStockCheckAt: null, reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined }));
    const region = () => vi.mocked(useReplicatedProducts).mock.lastCall![1].pricingContext?.region_id;
    act(() => { window.dispatchEvent(new Event('offline')); });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(storeSettings).toHaveBeenCalledTimes(3);
    await act(async () => { settle.resolve({ currency: 'EUR', pricesIncludeTax: true, taxRatesPpm: { default: 190000 },
      pricingContext: { region_id: 'reg_de', currency_code: 'eur', publishable_key: 'pk_1' } }); });
    expect(region()).toBe('reg_eu');
    expect(tenderLegs()).toEqual(['Card terminal €5.00']);
    pickMethod('external');
    await act(async () => { take(); });
    const record = vi.mocked(useOutboxContext().record);
    expect(record).toHaveBeenCalledOnce();
    expect(record.mock.calls[0][0]).toMatchObject({ pricesIncludeTax: false, totalMinor: 1500, taxMinor: 300 });
    expect(region()).toBe('reg_eu');
    await act(async () => { fireEvent.click(button('New sale')); });
    expect(region()).toBe('reg_de');
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    expect(within(screen.getByTestId('cart-footer')).getByTestId('cart-checkout').textContent).toBe('Checkout €20.00');
  }, 20000);

  it("shows the retry line while the store's tax rounding is unknown, and the POS once it is known", async () => {
    capabilities.mockResolvedValue(undefined);
    storeSettings.mockResolvedValue(pricing);
    render(<ProductsScreen />);
    expect(await screen.findByText("Can't reach the store's settings yet. Retrying…")).toBeTruthy();
    expect(screen.queryByText('Store capabilities unavailable')).toBeNull();
    expect(screen.queryByRole('searchbox')).toBeNull();
    capabilities.mockResolvedValue({ orderCreate: 3, register: 1,
      taxRounding: { granularity: 'per_order', mode: 'half_away_from_zero' } });
    await act(async () => { fireEvent.click(button('Retry')); });
    await pos();
    expect(screen.queryByText("Can't reach the store's settings yet. Retrying…")).toBeNull();
  });

  it('always resolves with the stock location\'s country, with or without a stored choice (D1)', async () => {
    storeSettings.mockResolvedValue(pricing);
    const first = render(<ProductsScreen />);
    await pos();
    expect(storeSettings).toHaveBeenLastCalledWith(expect.objectContaining({ baseUrl: session.baseUrl }), { country: 'dk' });
    first.unmount();
    localStorage.setItem(`medusapos.settings-choice.${session.baseUrl}`, JSON.stringify({ region: 'reg_eu', channel: 'pk_1', country: 'de' }));
    render(<ProductsScreen />);
    await pos();
    expect(storeSettings).toHaveBeenLastCalledWith(expect.anything(), { region: 'reg_eu', channel: 'pk_1', country: 'dk' });
  });

  it('replicates with the pricing context, and persists ready settings for an offline start (D3)', async () => {
    storeSettings.mockResolvedValue(pricing);
    render(<ProductsScreen />);
    await pos();
    const context = vi.mocked(useReplicatedProducts).mock.lastCall![1];
    expect(context).toMatchObject({ connectorId: POS_CONNECTOR_ID, baseUrl: session.baseUrl, pricingContext: pricing.pricingContext });
    expect({ ...context.headers }).toEqual({ Authorization: 'Bearer jwt' });
    await waitFor(() => expect(loadCachedPricing(localStorage, session.baseUrl)).toEqual({
      ...pricing, taxRounding: { granularity: 'per_order', mode: 'half_away_from_zero' },
    }));
  });

  it('shows the choice screen for regions, persists the pick with the location\'s country, and opens the POS', async () => {
    storeSettings.mockRejectedValueOnce(choiceRequired({ regions })).mockResolvedValueOnce(pricing);
    render(<ProductsScreen />);
    expect((await screen.findAllByTestId(/^choice-option-/)).length).toBeGreaterThan(0);
    expect(screen.queryByText('Country')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Europe' }));
    await act(async () => { fireEvent.click(screen.getByText('Continue')); });
    await pos();
    expect(storeSettings).toHaveBeenLastCalledWith(expect.anything(), { region: 'reg_eu', country: 'dk' });
    expect(loadSettingsChoice(localStorage, session.baseUrl)).toEqual({ region: 'reg_eu' });
  });

  it('does not show till setup, set the header title or save a choice when hidden', async () => {
    storeSettings.mockRejectedValueOnce(choiceRequired({ regions }));
    await act(async () => { render(<StoreSettingsGate hidden session={session} Leaf={() => null} signOut={vi.fn()}
      onUnauthorized={vi.fn()} onNoPosAccess={vi.fn()} onCapabilities={vi.fn()} />); });
    expect(storeSettings).toHaveBeenCalledWith(expect.anything(), { country: 'dk' });
    expect(screen.queryAllByTestId(/^choice-option-/)).toHaveLength(0);
    expect(screen.queryByRole('radio', { name: 'Europe' })).toBeNull();
    expect(stackScreen.mock.calls.map(([props]) => props.options?.title)).not.toContain('Set up this till');
    expect(loadSettingsChoice(localStorage, session.baseUrl)).toBeUndefined();
  });

  it.each([
    { hidden: false, choice: { region: 'reg_eu' } },
    { hidden: true, choice: undefined },
  ])('auto-chooses the demo region only for a visible gate (hidden: $hidden)', async ({ hidden, choice }) => {
    const originalDemoMode = storeConfig.demo;
    storeConfig.demo = true;
    try {
      const demoSession = { ...session, email: DEMO_ACCOUNTS[0].email };
      storeSettings.mockRejectedValueOnce(choiceRequired({ regions })).mockResolvedValueOnce(pricing);
      await act(async () => { render(<StoreSettingsGate hidden={hidden} session={demoSession} Leaf={() => null} signOut={vi.fn()}
        onUnauthorized={vi.fn()} onNoPosAccess={vi.fn()} onCapabilities={vi.fn()} />); });
      expect(storeSettings).toHaveBeenCalledWith(expect.anything(), { country: 'dk' });
      expect(loadSettingsChoice(localStorage, demoSession.baseUrl)).toEqual(choice);
    } finally {
      storeConfig.demo = originalDemoMode;
    }
  });

  it('titles the header "Set up this till" while the choice screen shows, and drops it once the POS opens', async () => {
    storeSettings.mockRejectedValueOnce(choiceRequired({ regions })).mockResolvedValueOnce(pricing);
    const headerTitle = () => stackScreen.mock.lastCall?.[0].options?.title;
    render(<ProductsScreen />);
    expect((await screen.findAllByTestId(/^choice-option-/)).length).toBeGreaterThan(0);
    expect(headerTitle()).toBe('Set up this till');
    // TallyUI 6.20.0 title={null}: the Stack header is the one heading, so the body draws none.
    expect(screen.queryByText('Set up this till')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Europe' }));
    await act(async () => { fireEvent.click(screen.getByText('Continue')); });
    await pos();
    expect(headerTitle()).not.toBe('Set up this till');
  });

  it('asks only for the channel when that is the only ambiguity, never for a country', async () => {
    storeSettings.mockRejectedValueOnce(choiceRequired({ countries: ['dk', 'de'], channels })).mockResolvedValueOnce(pricing);
    render(<ProductsScreen />);
    expect((await screen.findAllByTestId(/^choice-option-/)).length).toBeGreaterThan(0);
    expect(screen.queryByText('Country')).toBeNull();
    expect(screen.queryByRole('radio', { name: 'Denmark' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Web' }));
    await act(async () => { fireEvent.click(screen.getByText('Continue')); });
    await pos();
    expect(storeSettings).toHaveBeenLastCalledWith(expect.anything(), { channel: 'pk_2', country: 'dk' });
    expect(loadSettingsChoice(localStorage, session.baseUrl)).toEqual({ channel: 'pk_2' });
  });

  it('reports a region that does not cover the location\'s country, and "Choose another region" offers the regions again', async () => {
    storeSettings.mockRejectedValueOnce(choiceRequired({ regions }))
      .mockRejectedValueOnce(choiceRequired({ countries: ['de'], channels }))
      .mockRejectedValueOnce(choiceRequired({ regions }));
    saveSettingsChoice(localStorage, session.baseUrl, { channel: 'pk_1' });
    render(<ProductsScreen />);
    fireEvent.click(await screen.findByRole('radio', { name: 'Germany' }));
    await act(async () => { fireEvent.click(screen.getByText('Continue')); });
    expect(await screen.findByText('Stock location Copenhagen is in DK, which region Germany does not cover.')).toBeTruthy();
    expect(screen.queryAllByTestId(/^choice-option-/)).toHaveLength(0);
    expect(screen.queryByRole('radio')).toBeNull();
    await act(async () => { fireEvent.click(button('Choose another region')); });
    expect((await screen.findAllByTestId(/^choice-option-/)).length).toBeGreaterThan(0);
    expect(storeSettings).toHaveBeenLastCalledWith(expect.anything(), { channel: 'pk_1', country: 'dk' });
  });

  it('clears a stored region the location is outside of, named by its id when the app never saw its name', async () => {
    saveSettingsChoice(localStorage, session.baseUrl, { region: 'reg_de', channel: 'pk_1' });
    storeSettings.mockRejectedValueOnce(choiceRequired({ countries: ['de'], channels })).mockResolvedValueOnce(pricing);
    render(<ProductsScreen />);
    expect(await screen.findByText('Stock location Copenhagen is in DK, which region reg_de does not cover.')).toBeTruthy();
    await act(async () => { fireEvent.click(button('Choose another region')); });
    expect(loadSettingsChoice(localStorage, session.baseUrl)).toEqual({ channel: 'pk_1' });
    await pos();
  });

  it('offers only Retry when the store\'s default region does not cover the location\'s country', async () => {
    storeSettings.mockRejectedValueOnce(choiceRequired({ countries: ['de'], channels })).mockResolvedValueOnce(pricing);
    render(<ProductsScreen />);
    expect(await screen.findByText('Stock location Copenhagen is in DK, which the store\'s default region does not cover.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Choose another region' })).toBeNull();
    await act(async () => { fireEvent.click(button('Retry')); });
    await pos();
    expect(storeSettings).toHaveBeenCalledTimes(2);
  });

  it('shows the error with Retry when there is no cached pricing', async () => {
    storeSettings.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(pricing);
    render(<ProductsScreen />);
    expect(await screen.findByText('Failed to fetch')).toBeTruthy();
    expect(screen.queryByRole('searchbox')).toBeNull();
    await act(async () => { fireEvent.click(button('Retry')); });
    await pos();
  });

  it('opens the POS offline on cached pricing with no Offline line and no Retry link', async () => {
    saveCachedPricing(localStorage, session.baseUrl, pricing);
    storeSettings.mockRejectedValue(new TypeError('Failed to fetch'));
    render(<ProductsScreen />);
    await pos();
    expect(screen.queryByText('Offline')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(vi.mocked(useReplicatedProducts).mock.lastCall![1].pricingContext).toEqual(pricing.pricingContext);
  });

  it('an offline start on cached pricing taxes a product at its Medusa override rate', async () => {
    saveCachedPricing(localStorage, session.baseUrl, { ...pricing, taxRatesPpm: { default: 250000, 'override:txr_red': 100000 },
      allTaxRates: [{ id: 'txr_red', name: 'Reduced', rate: '10', location: { country: 'dk' },
        rules: [{ reference: 'product', referenceId: 'shirt' }] }] });
    storeSettings.mockRejectedValue(new TypeError('Failed to fetch'));
    render(<ProductsScreen />);
    await pos();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    const taxRow = within(screen.getByTestId('cart-footer')).getByTestId('cart-total-tax-0');
    expect(within(taxRow).getByText('€1.20')).toBeTruthy();
  });

  it('publishes the online override labels with the Sale catalogue', async () => {
    storeSettings.mockResolvedValue(reducedPricing);
    render(<ProductsScreen />);
    await pos();
    const { result } = renderHook(useCatalogueSnapshot);
    expect(result.current?.owner).toBe('sale');
    expect(result.current?.taxClasses).toContainEqual({ id: 'override:txr_red', label: 'Reduced' });
  });

  it('taxes a newly added Shirt at the held rate after a reconnect reads another country’s settings', async () => {
    saveCachedSettings(localStorage, session.baseUrl, settings);
    vi.mocked(fetchStoreSettings).mockRejectedValueOnce(new AppStoreSettingsError('unreachable', 'Could not reach the backend.'))
      .mockResolvedValue({ ...settings, location: { ...settings.location, countryCode: 'de' } });
    const otherPricing: PricingSettings = { ...pricing, taxRatesPpm: { default: 250000, 'override:txr_other': 190000 },
      allTaxRates: [{ id: 'txr_other', name: 'Other', rate: '19', location: { country: 'de' },
        rules: [{ reference: 'product', referenceId: 'shirt' }] }] };
    storeSettings.mockImplementation(async (_context, choice) => choice?.country === 'de' ? otherPricing : reducedPricing);
    const cap = { ...shirt, id: 'cap', title: 'Cap', variants: [{ ...shirt.variants[0], id: 'cap-blue' }] };
    const pull = vi.mocked(useReplicatedProducts);
    const view = render(<ProductsScreen />);
    await pos();
    pull.mockReturnValue({ ...pull.mock.results[0].value, products: [cap, shirt] });
    view.rerender(<ProductsScreen />);
    fireEvent.click(screen.getByTestId('product-tile-Cap'));
    act(() => { window.dispatchEvent(new Event('offline')); });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(storeSettings).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ country: 'de' })));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    const taxRow = within(screen.getByTestId('cart-footer')).getByTestId('cart-total-tax-0');
    expect(within(taxRow).getByText('€2.40')).toBeTruthy();
    expect(loadCachedPricing(localStorage, session.baseUrl)?.taxRatesPpm).toEqual(reducedPricing.taxRatesPpm);
  });

  it("a held sale's settings release when the sale ends: the newest are adopted once and the next sale is taxed at them", async () => {
    saveCachedSettings(localStorage, session.baseUrl, settings);
    vi.mocked(fetchStoreSettings).mockRejectedValueOnce(new AppStoreSettingsError('unreachable', 'Could not reach the backend.'))
      .mockResolvedValue({ ...settings, location: { ...settings.location, countryCode: 'de' } });
    const otherPricing: PricingSettings = { ...pricing, taxRatesPpm: { default: 250000, 'override:txr_other': 190000 },
      allTaxRates: [{ id: 'txr_other', name: 'Other', rate: '19', location: { country: 'de' },
        rules: [{ reference: 'product', referenceId: 'shirt' }] }] };
    const adopted: PricingSettings[] = [];
    storeSettings.mockImplementationOnce(async function (this: TallyConnector) {
      const adopt = this.adoptStoreSettings!;
      this.adoptStoreSettings = (value) => { adopted.push(value); adopt.call(this, value); };
      return reducedPricing;
    }).mockImplementation(async (_context, choice) => choice?.country === 'de' ? otherPricing : reducedPricing);
    const cap = { ...shirt, id: 'cap', title: 'Cap', variants: [{ ...shirt.variants[0], id: 'cap-blue' }] };
    const pull = vi.mocked(useReplicatedProducts);
    const view = render(<><ProductsScreen /><PortalHost /></>);
    await pos();
    pull.mockReturnValue({ ...pull.mock.results[0].value, products: [cap, shirt] });
    view.rerender(<><ProductsScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('product-tile-Cap'));
    act(() => { window.dispatchEvent(new Event('offline')); });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(storeSettings).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ country: 'de' })));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    const taxRow = () => within(screen.getByTestId('cart-footer')).getByTestId('cart-total-tax-0');
    const otherAdoptions = () => adopted.filter((value) => 'override:txr_other' in value.taxRatesPpm);
    expect(within(taxRow()).getByText('€2.40')).toBeTruthy();
    expect(otherAdoptions()).toHaveLength(0);
    removeLine('Cap');
    removeLine('Shirt');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(otherAdoptions()).toHaveLength(1);
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    expect(within(taxRow()).getByText('€2.28')).toBeTruthy();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(otherAdoptions()).toHaveLength(1);
    expect(loadCachedPricing(localStorage, session.baseUrl)?.taxRatesPpm).toEqual(otherPricing.taxRatesPpm);
  }, 20000);

  it('a sale held on live settings shows the settings-changed notice while newer settings wait, and clears it on release', async () => {
    saveCachedSettings(localStorage, session.baseUrl, settings);
    vi.mocked(fetchStoreSettings).mockRejectedValueOnce(new AppStoreSettingsError('unreachable', 'Could not reach the backend.'))
      .mockResolvedValue({ ...settings, location: { ...settings.location, countryCode: 'de' } });
    const otherPricing: PricingSettings = { ...pricing, taxRatesPpm: { default: 250000, 'override:txr_other': 190000 },
      allTaxRates: [{ id: 'txr_other', name: 'Other', rate: '19', location: { country: 'de' },
        rules: [{ reference: 'product', referenceId: 'shirt' }] }] };
    storeSettings.mockImplementation(async (_context, choice) => choice?.country === 'de' ? otherPricing : reducedPricing);
    const cap = { ...shirt, id: 'cap', title: 'Cap', variants: [{ ...shirt.variants[0], id: 'cap-blue' }] };
    const pull = vi.mocked(useReplicatedProducts);
    const view = render(<><ProductsScreen /><PortalHost /></>);
    await pos();
    pull.mockReturnValue({ ...pull.mock.results[0].value, products: [cap, shirt] });
    view.rerender(<><ProductsScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('product-tile-Cap'));
    expect(screen.queryByTestId('till-settings-notice')).toBeNull();
    act(() => { window.dispatchEvent(new Event('offline')); });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(storeSettings).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ country: 'de' })));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(within(screen.getByTestId('till-settings-notice')).getByText('Store settings changed; this applies after the current sale')).toBeTruthy();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    removeLine('Cap');
    removeLine('Shirt');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(screen.queryByTestId('till-settings-notice')).toBeNull();
  }, 20000);

  it('a sale started offline on cached pricing keeps its rates when the store comes back, and the next sale takes the new ones', async () => {
    saveCachedPricing(localStorage, session.baseUrl, reducedPricing);
    const otherPricing: PricingSettings = { ...pricing, taxRatesPpm: { default: 250000, 'override:txr_other': 190000 },
      allTaxRates: [{ id: 'txr_other', name: 'Other', rate: '19', location: { country: 'de' },
        rules: [{ reference: 'product', referenceId: 'shirt' }] }] };
    storeSettings.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue(otherPricing);
    const cap = { ...shirt, id: 'cap', title: 'Cap', variants: [{ ...shirt.variants[0], id: 'cap-blue' }] };
    const pull = vi.mocked(useReplicatedProducts);
    const view = render(<><ProductsScreen /><PortalHost /></>);
    await pos();
    pull.mockReturnValue({ ...pull.mock.results[0].value, products: [cap, shirt] });
    view.rerender(<><ProductsScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('product-tile-Cap'));
    act(() => { window.dispatchEvent(new Event('offline')); });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(storeSettings).toHaveBeenCalledTimes(2));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    const taxRow = () => within(screen.getByTestId('cart-footer')).getByTestId('cart-total-tax-0');
    expect(within(taxRow()).getByText('€2.40')).toBeTruthy();

    removeLine('Cap');
    removeLine('Shirt');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    expect(within(taxRow()).getByText('€2.28')).toBeTruthy();
  }, 20000);

  it('a sale started while a reconnect read is pending keeps the rates it started on', async () => {
    saveCachedPricing(localStorage, session.baseUrl, reducedPricing);
    const otherPricing: PricingSettings = { ...pricing, taxRatesPpm: { default: 250000, 'override:txr_other': 190000 },
      allTaxRates: [{ id: 'txr_other', name: 'Other', rate: '19', location: { country: 'de' },
        rules: [{ reference: 'product', referenceId: 'shirt' }] }] };
    let resolveRead!: (value: PricingSettings) => void;
    storeSettings.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve; }));
    const cap = { ...shirt, id: 'cap', title: 'Cap', variants: [{ ...shirt.variants[0], id: 'cap-blue' }] };
    const pull = vi.mocked(useReplicatedProducts);
    const view = render(<><ProductsScreen /><PortalHost /></>);
    await pos();
    pull.mockReturnValue({ ...pull.mock.results[0].value, products: [cap, shirt] });
    view.rerender(<><ProductsScreen /><PortalHost /></>);
    act(() => { window.dispatchEvent(new Event('offline')); });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(storeSettings).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByTestId('product-tile-Cap'));
    await act(async () => { resolveRead(otherPricing); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    const taxRow = within(screen.getByTestId('cart-footer')).getByTestId('cart-total-tax-0');
    expect(within(taxRow).getByText('€2.40')).toBeTruthy();
  }, 20000);

  it('the tax index ends every commit on the pricing a held offline sale shows, whatever re-renders the gate', async () => {
    saveCachedPricing(localStorage, session.baseUrl, reducedPricing);
    const otherPricing: PricingSettings = { ...pricing, taxRatesPpm: { default: 250000, 'override:txr_other': 190000 },
      allTaxRates: [{ id: 'txr_other', name: 'Other', rate: '19', location: { country: 'de' },
        rules: [{ reference: 'product', referenceId: 'shirt' }] }] };
    let resolveRead!: (value: PricingSettings) => void;
    storeSettings.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve; }));
    const taxClasses: (string | undefined)[] = [];
    let lastRates: PricingSettings['taxRatesPpm'] | undefined;
    function Leaf(props: TillCatalogueLeafProps) {
      useEffect(() => { props.onBusy(true); }, []);
      useEffect(() => {
        taxClasses.push(props.connector.traits.product.getTaxClass!({ id: 'shirt' } as never));
        lastRates = props.pricing.taxRatesPpm;
      });
      return null;
    }
    await act(async () => { render(<StoreSettingsGate session={session} Leaf={Leaf} signOut={vi.fn()}
      onUnauthorized={vi.fn()} onNoPosAccess={vi.fn()} onCapabilities={vi.fn()} />); });
    await waitFor(() => expect(taxClasses.length).toBeGreaterThan(0));
    act(() => { window.dispatchEvent(new Event('offline')); });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(storeSettings).toHaveBeenCalledTimes(2));
    const beforeResolve = taxClasses.length;
    await act(async () => { resolveRead(otherPricing); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(taxClasses.length).toBeGreaterThan(beforeResolve);
    expect(taxClasses).toEqual(Array(taxClasses.length).fill('override:txr_red'));
    expect(lastRates).toEqual(reducedPricing.taxRatesPpm);
  });

  it('shows a non-offline settings status as one amber notice and no Retry link', async () => {
    saveCachedSettings(localStorage, session.baseUrl, settings);
    saveCachedPricing(localStorage, session.baseUrl, pricing);
    storeSettings.mockResolvedValue(pricing);
    vi.mocked(fetchStoreSettings).mockRejectedValueOnce(new AppStoreSettingsError('misconfigured', NO_CURRENCY, 'store'));
    render(<ProductsScreen />);
    await pos();
    expect(within(screen.getByTestId('till-settings-notice')).getByText(NO_CURRENCY)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /in Medusa Admin$/ })).toBeNull();
    expect(screen.queryByText('Offline')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('keeps a sale in progress through a reconnect retry that fails and one that succeeds (a money rule)', async () => {
    saveCachedPricing(localStorage, session.baseUrl, pricing);
    let settle!: { resolve: (value: PricingSettings) => void; reject: (error: unknown) => void };
    storeSettings.mockImplementation(() => new Promise((resolve, reject) => { settle = { resolve, reject }; }));
    const requested = (times: number) => vi.waitFor(() => expect(storeSettings).toHaveBeenCalledTimes(times));
    render(<><ProductsScreen /><PortalHost /></>); // the line popover's portal
    await requested(1);
    await act(async () => { settle.reject(new TypeError('Failed to fetch')); });
    await pos();
    const startSale = async () => { fireEvent.click(screen.getByTestId('product-tile-Shirt')); await payByCard(); };
    // TallyUI 5.0.0: a taken leg is voided, not removed (use-sale.ts removeTender refuses PAYMENT_TAKEN), and stays listed.
    const inTender = (voided = 0) => {
      expect(tenderLegs()).toEqual(Array(voided + 1).fill('Card terminal €5.00'));
      expect(button('Complete sale')).toBeTruthy();
    };
    // TallyUI 5.0.0 tender-pane.tsx:328: Back with a taken leg opens the cancel view; Cancel and void voids it, back to the cart.
    const back = () => { fireEvent.click(button('Back')); fireEvent.click(button('Cancel and void')); };
    const toIdle = () => { back(); removeLine('Shirt'); };
    const replicationContext = vi.mocked(useReplicatedProducts).mock.lastCall![1];

    // Reconnect while idle, then start a sale while the settings read is pending.
    act(() => { window.dispatchEvent(new Event('offline')); });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await requested(2);
    await startSale();
    inTender(); // still mounted while the retry loads
    await act(async () => { settle.reject(new TypeError('Failed to fetch')); });
    inTender();
    expect(screen.queryByText('Offline')).toBeNull();

    toIdle();
    act(() => { window.dispatchEvent(new Event('offline')); });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await requested(3);
    await startSale();
    await act(async () => { settle.resolve({ ...pricing, taxRatesPpm: { ...pricing.taxRatesPpm } }); });
    inTender(1);
    expect(screen.queryByText('Offline')).toBeNull();
    expect(vi.mocked(useReplicatedProducts).mock.lastCall![1]).toBe(replicationContext);
    back();
    expect(button('Edit quantity of Shirt')).toBeTruthy();
    expect(within(screen.getByTestId('cart-footer')).getByTestId('cart-checkout').textContent).toBe('Checkout €15.00');
  }, 20000);

  it('new settings from a reconnect wait for the sale to end, and no Retry link shows at any stage (a money rule)', async () => {
    saveCachedPricing(localStorage, session.baseUrl, pricing);
    let settle!: { resolve: (value: PricingSettings) => void; reject: (error: unknown) => void };
    storeSettings.mockImplementation(() => new Promise((resolve, reject) => { settle = { resolve, reject }; }));
    render(<><ProductsScreen /><PortalHost /></>); // the line popover's portal
    await vi.waitFor(() => expect(storeSettings).toHaveBeenCalledOnce());
    await act(async () => { settle.reject(new TypeError('Failed to fetch')); });
    await pos();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    await payByCard();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    fireEvent.click(button('Back')); fireEvent.click(button('Cancel and void')); // TallyUI 5.0.0 tender-pane.tsx:328
    removeLine('Shirt');
    act(() => { window.dispatchEvent(new Event('offline')); });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await vi.waitFor(() => expect(storeSettings).toHaveBeenCalledTimes(2));
    // The catalogue follows the replication context's region: Germany's own Shirt price is €20.
    const shirtDe = { ...shirt, variants: [{ ...shirt.variants[0], prices: [{ amount: 20, currency_code: 'eur' }] }] };
    vi.mocked(useReplicatedProducts).mockImplementation((_connector, context) => ({ products: [context.pricingContext?.region_id === 'reg_de' ? shirtDe : shirt],
      state: 'synced', error: null, lastSyncedAt: null, stockOverlay: undefined, lastStockCheckAt: null, reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined }));
    const region = () => vi.mocked(useReplicatedProducts).mock.lastCall![1].pricingContext?.region_id;
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    // Germany's settings (19% inclusive, its own prices) arrive mid-sale: the sale, and the catalogue, stay on Europe's.
    await act(async () => { settle.resolve({ currency: 'EUR', pricesIncludeTax: true, taxRatesPpm: { default: 190000 },
      pricingContext: { region_id: 'reg_de', currency_code: 'eur', publishable_key: 'pk_1' } }); });
    expect(region()).toBe('reg_eu');
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    expect(within(screen.getByTestId('cart-footer')).getByTestId('cart-checkout').textContent).toBe('Checkout €30.00');
    await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
    pickMethod('external');
    take();
    // The voided €5.00 leg stays listed (TallyUI 5.0.0 removeTender refuses PAYMENT_TAKEN, so Back voided it).
    expect(tenderLegs()).toEqual(['Card terminal €5.00', 'Card terminal €30.00']);
    await screen.findByRole('button', { name: 'New sale' });
    const record = vi.mocked(useOutboxContext().record);
    expect(record).toHaveBeenCalledOnce();
    expect(record.mock.calls[0][0]).toMatchObject({ pricesIncludeTax: false, subtotalMinor: 2400, taxMinor: 600, totalMinor: 3000,
      lines: [expect.objectContaining({ quantity: 2, unitPriceMinor: 1200 })],
      payments: [expect.objectContaining({ method: 'external', amountMinor: 3000 })] });
    expect(region()).toBe('reg_eu');
    await act(async () => { fireEvent.click(button('New sale')); });
    expect(region()).toBe('reg_de');
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    expect(within(screen.getByTestId('cart-footer')).getByTestId('cart-checkout').textContent).toBe('Checkout €20.00');
  }, 20000);

  it('keeps the POS and its sale when a reconnect read resolves to the choice screen mid-sale, and shows the choice after it (a money rule)', async () => {
    saveCachedPricing(localStorage, session.baseUrl, pricing);
    let settle!: { resolve: (value: PricingSettings) => void; reject: (error: unknown) => void };
    storeSettings.mockImplementation(() => new Promise((resolve, reject) => { settle = { resolve, reject }; }));
    render(<ProductsScreen />);
    await vi.waitFor(() => expect(storeSettings).toHaveBeenCalledOnce());
    await act(async () => { settle.reject(new TypeError('Failed to fetch')); });
    await pos();
    act(() => { window.dispatchEvent(new Event('offline')); });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await vi.waitFor(() => expect(storeSettings).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
    await act(async () => { settle.reject(choiceRequired({ regions })); });
    expect(screen.queryAllByTestId(/^choice-option-/)).toHaveLength(0);
    expect(tenderLegs()).toEqual(['Card terminal €5.00']);
    // A held choose result is not an outage: the status says the change waits for the sale, never "Offline".
    expect(within(screen.getByTestId('till-settings-notice')).getByText('Store settings changed; this applies after the current sale')).toBeTruthy();
    expect(screen.queryByText('Offline')).toBeNull();
    pickMethod('external');
    await act(async () => { take(); });
    expect(vi.mocked(useOutboxContext().record).mock.calls[0][0]).toMatchObject({ totalMinor: 1500, taxMinor: 300 });
    expect(screen.queryAllByTestId(/^choice-option-/)).toHaveLength(0);
    await act(async () => { fireEvent.click(button('New sale')); });
    expect((await screen.findAllByTestId(/^choice-option-/)).length).toBeGreaterThan(0);
  }, 20000);

  it('resolves again when the stock location\'s country changes (D1)', async () => {
    saveCachedSettings(localStorage, session.baseUrl, settings);
    let fetched!: (value: StoreSettings) => void;
    vi.mocked(fetchStoreSettings).mockReturnValue(new Promise((resolve) => { fetched = resolve; }));
    storeSettings.mockResolvedValue(pricing);
    render(<ProductsScreen />);
    await pos();
    expect(storeSettings.mock.calls.map((call) => call[1])).toEqual([{ country: 'dk' }]);
    await act(async () => { fetched({ ...settings, location: { ...settings.location, countryCode: 'de' } }); });
    await vi.waitFor(() => expect(storeSettings.mock.calls.map((call) => call[1])).toEqual([{ country: 'dk' }, { country: 'de' }]));
    await pos();
  });

  it('carries the session tax rounding into the sync context and offline pricing cache (C1)', async () => {
    storeSettings.mockResolvedValue(pricing);
    const caps = { orderCreate: 3, taxRounding: lineTaxRounding };
    vi.mocked(useSession).mockReturnValue({ ...signedIn(), session: { ...session, capabilities: caps } });
    render(<ProductsScreen />);
    await pos();
    expect(vi.mocked(useReplicatedProducts).mock.lastCall![1].capabilities).toStrictEqual(caps);
    await waitFor(() => expect(loadCachedPricing(localStorage, session.baseUrl)?.taxRounding).toEqual(lineTaxRounding));
  });

  it('keeps the sync context without re-resolving when tax rounding is equal after token refresh (C2)', async () => {
    storeSettings.mockResolvedValue(pricing);
    const handlers = signedIn();
    const caps = { orderCreate: 3, taxRounding: lineTaxRounding };
    vi.mocked(useSession).mockReturnValue({ ...handlers, session: { ...session, capabilities: caps } });
    const view = render(<ProductsScreen />);
    await pos();
    const context = vi.mocked(useReplicatedProducts).mock.lastCall![1];
    vi.mocked(useSession).mockReturnValue({ ...handlers, session: { ...session, token: 'jwt-refreshed',
      capabilities: { ...caps, taxRounding: { ...lineTaxRounding } } } });
    await act(async () => { view.rerender(<ProductsScreen />); });
    await pos();
    expect(vi.mocked(useReplicatedProducts).mock.lastCall![1]).toBe(context);
    expect(storeSettings).toHaveBeenCalledOnce();
  });

  it('creates a new sync context carrying the changed tax rounding (C3)', async () => {
    storeSettings.mockResolvedValue(pricing);
    const handlers = signedIn();
    const caps = { orderCreate: 3, taxRounding: lineTaxRounding };
    vi.mocked(useSession).mockReturnValue({ ...handlers, session: { ...session, capabilities: caps } });
    const view = render(<ProductsScreen />);
    await pos();
    const context = vi.mocked(useReplicatedProducts).mock.lastCall![1];
    const changed = { ...caps, taxRounding: { granularity: 'per_order', mode: 'half_up' } as const };
    vi.mocked(useSession).mockReturnValue({ ...handlers, session: { ...session, capabilities: changed } });
    await act(async () => { view.rerender(<ProductsScreen />); });
    await pos();
    const next = vi.mocked(useReplicatedProducts).mock.lastCall![1];
    expect(next).not.toBe(context);
    expect(next.capabilities).toStrictEqual(changed);
  });

  it('keeps the sync context and its capabilities through a token refresh, without re-resolving, and sends the new token', async () => {
    storeSettings.mockResolvedValue(pricing);
    const handlers = signedIn();
    vi.mocked(useSession).mockReturnValue({ ...handlers, session: { ...session, capabilities: { orderCreate: 2 } } });
    const view = render(<ProductsScreen />);
    await pos();
    const context = vi.mocked(useReplicatedProducts).mock.lastCall![1];
    expect(context.capabilities).toEqual({ orderCreate: 2 });
    vi.mocked(useSession).mockReturnValue({ ...handlers, session: { ...session, token: 'jwt-refreshed', capabilities: { orderCreate: 2 } } });
    await act(async () => { view.rerender(<ProductsScreen />); });
    await pos();
    expect(storeSettings).toHaveBeenCalledOnce();
    expect(vi.mocked(useReplicatedProducts).mock.lastCall![1]).toBe(context);
    expect(context.headers.Authorization).toBe('Bearer jwt-refreshed');
    expect(storeSettings.mock.calls[0][0].headers.Authorization).toBe('Bearer jwt-refreshed');
    // The restored session's capability read ran once, with the token it opened with.
    expect(capabilities).toHaveBeenCalledOnce();
    expect(capabilities.mock.calls[0][0]).toMatchObject({ baseUrl: session.baseUrl, headers: { Authorization: 'Bearer jwt' } });
  });

  it.each([
    [{ orderCreate: 2 }, 'mergeCapabilities'], [undefined, 'mergeCapabilities'], [new SignInError('invalid_credentials', '401'), 'reportUnauthorized'],
  ] as const)('passes the restored session\'s capability read %s to %s', async (read, handler) => {
    if (read instanceof Error) capabilities.mockRejectedValueOnce(read);
    else capabilities.mockResolvedValueOnce(read);
    storeSettings.mockResolvedValue(pricing);
    render(<ProductsScreen />);
    await pos();
    const context = useSession();
    await vi.waitFor(() => expect(context[handler]).toHaveBeenCalledOnce());
    if (handler === 'mergeCapabilities') expect(context.mergeCapabilities).toHaveBeenCalledWith(read);
    else expect(context.mergeCapabilities).not.toHaveBeenCalled();
  });

  it.each([
    [new SignInError('server_error', 'Store unavailable'), 0],
    [new SignInError('invalid_credentials', '401'), 1],
    [undefined, 0],
  ] as const)('reports unauthorized only for invalid credentials from the capabilities read: %s', async (read, reports) => {
    if (read instanceof Error) capabilities.mockRejectedValueOnce(read);
    else capabilities.mockResolvedValueOnce(read);
    storeSettings.mockResolvedValue(pricing);
    render(<ProductsScreen />);
    await pos();
    expect(useSession().reportUnauthorized).toHaveBeenCalledTimes(reports);
  });
});

describe('Sign out while the till cannot open (AUDIT 28)', () => {
  const never = () => new Promise<never>(() => {});
  // The Medusa Admin link is one of the buttons by its look, so it is listed in its place among them.
  const buttons = () => [...screen.queryAllByRole('button'), ...screen.queryAllByRole('link')]
    .sort((a, b) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1).map((element) => element.textContent);
  const header = () => stackScreen.mock.lastCall?.[0].options;
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  async function openGate(props: Partial<Parameters<typeof StoreSettingsGate>[0]> = {}) {
    const signOut = vi.fn();
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(<StoreSettingsGate session={session} Leaf={() => <div data-testid="till" />} signOut={signOut}
      onUnauthorized={vi.fn()} onNoPosAccess={vi.fn()} onCapabilities={vi.fn()} {...props} />); });
    return { signOut, view };
  }
  const expectMenuButton = () => expect(header()?.headerLeft?.()?.type).toBe(FrameMenuButton);
  const failedRead = () => { vi.mocked(fetchStoreSettings).mockRejectedValue(new AppStoreSettingsError('unreachable', 'Store unreachable')); };
  const NO_LOCATION = 'The default sales channel has no stock location. Connect one in Medusa Admin under Settings, Locations & Shipping.';
  const notSetUp = (...[text, page]: [string, 'store' | 'locations']) => {
    vi.mocked(fetchStoreSettings).mockRejectedValue(new AppStoreSettingsError('misconfigured', text, page));
  };

  afterEach(() => { vi.useRealTimers(); });

  it('F1: opens the till with saved settings and pricing at 30 seconds when nothing answers', async () => {
    const actual = await vi.importActual<typeof import('../lib/store-settings')>('../lib/store-settings');
    const connector = await vi.importActual<typeof posConnector>('../lib/pos-connector');
    const create = vi.spyOn(posConnector, 'createPosConnector').mockImplementation(connector.createPosConnector);
    onTestFinished(() => { create.mockRestore(); });
    vi.mocked(fetchStoreSettings).mockImplementation(actual.fetchStoreSettings);
    saveCachedSettings(localStorage, session.baseUrl, settings);
    saveCachedPricing(localStorage, session.baseUrl, pricing);
    vi.useFakeTimers();
    vi.stubGlobal('fetch', never);
    await openGate();
    await wait(READ_LIMIT_MS - 1);
    expect(screen.queryByTestId('till')).toBeNull();
    await wait(1);
    expect(screen.getByTestId('till')).toBeTruthy();
  });

  it('F2: keeps the stored regions and cash rounding when only /admin/regions never answers', async () => {
    const actual = await vi.importActual<typeof import('../lib/store-settings')>('../lib/store-settings');
    vi.mocked(fetchStoreSettings).mockImplementation(actual.fetchStoreSettings);
    storeSettings.mockResolvedValue(pricing);
    const saved = { ...settings, regions: [{ ...regions[0], cashRoundingIncrement: '0.05' }, regions[1]] };
    saveCachedSettings(localStorage, session.baseUrl, saved);
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      const { pathname } = new URL(String(url));
      if (pathname === '/admin/regions') return never();
      if (pathname === '/admin/stores') return Response.json({ stores: [{ name: settings.storeName, default_sales_channel_id: 'sc_1',
        supported_currencies: [{ currency_code: 'eur', is_default: true }] }] });
      if (pathname === '/admin/sales-channels/sc_1') return Response.json({ sales_channel: { stock_locations: [
        { id: 'loc', name: 'Copenhagen', address: { country_code: 'dk' } },
      ] } });
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchImpl);
    await openGate();
    await wait(READ_LIMIT_MS);
    expect(fetchImpl).toHaveBeenCalledWith(expect.stringContaining('/admin/regions?'), expect.anything());
    expect(screen.getByTestId('till')).toBeTruthy();
    expect(loadCachedSettings(localStorage, session.baseUrl)).toEqual(saved);
  });

  it.each<[string, string[], () => void]>([
    ['Store unreachable', ['Retry'], failedRead],
    [NO_CURRENCY, ['Retry', 'Open Store in Medusa Admin'], () => notSetUp(NO_CURRENCY, 'store')],
    [NO_LOCATION, ['Retry', 'Open Locations in Medusa Admin'], () => notSetUp(NO_LOCATION, 'locations')],
    ["Stock location Copenhagen is in DK, which the store's default region does not cover.", ['Retry', 'Open Regions in Medusa Admin'],
      () => { storeSettings.mockRejectedValue(choiceRequired({ countries: ['de'], channels })); }],
    ['Stock location Copenhagen is in DK, which region reg_de does not cover.', ['Retry', 'Choose another region', 'Open Regions in Medusa Admin'], () => {
      saveSettingsChoice(localStorage, session.baseUrl, { region: 'reg_de', channel: 'pk_1' });
      storeSettings.mockRejectedValue(choiceRequired({ countries: ['de'], channels }));
    }],
    ["This store can't supply its settings to the till", ['Retry'], () => {
      const create = posConnector.createPosConnector;
      vi.spyOn(posConnector, 'createPosConnector').mockImplementation((...args) => ({ ...create(...args), storeSettings: undefined }));
    }],
    ['Failed to fetch', ['Retry'], () => { storeSettings.mockRejectedValue(new TypeError('Failed to fetch')); }],
    ["Can't reach the store's settings yet. Retrying…", ['Retry'], () => { capabilities.mockResolvedValue(undefined); storeSettings.mockResolvedValue(pricing); }],
  ])('"%s" offers Sign out after its other buttons, and a press only signs out', async (text, others, arrange) => {
    arrange();
    try {
      const { signOut } = await openGate();
      expect((await screen.findByText(text)).dataset.class).toBe('text-center text-destructive');
      // Read out on its own: the message is the whole alert, without the buttons.
      expect(screen.getAllByRole('alert').map((alert) => alert.textContent)).toEqual([text]);
      expect(buttons()).toEqual([...others, 'Sign out']);
      expect(screen.getByTestId('till-sign-out')).toBe(button('Sign out'));
      expectMenuButton();
      expect(header()).not.toHaveProperty('title');
      const reads = [vi.mocked(fetchStoreSettings).mock.calls.length, storeSettings.mock.calls.length];
      const choice = loadSettingsChoice(localStorage, session.baseUrl);
      await act(async () => { fireEvent.click(button('Sign out')); });
      expect(signOut).toHaveBeenCalledOnce();
      expect([vi.mocked(fetchStoreSettings).mock.calls.length, storeSettings.mock.calls.length]).toEqual(reads);
      expect(loadSettingsChoice(localStorage, session.baseUrl)).toEqual(choice);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('a store without a default currency opens its Store page in a new tab, and Retry leads into the till once it is set', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      notSetUp(NO_CURRENCY, 'store');
      storeSettings.mockResolvedValue(pricing);
      const { signOut } = await openGate();
      fireEvent.click(await screen.findByRole('link', { name: 'Open Store in Medusa Admin' }));
      expect(open.mock.calls).toEqual([[`${session.baseUrl}/app/settings/store`, '_blank', 'noopener,noreferrer']]);
      // The till stays where it is: no new read, no sign-out, the same page.
      expect(fetchStoreSettings).toHaveBeenCalledOnce();
      expect(signOut).not.toHaveBeenCalled();
      expect(screen.getByText(NO_CURRENCY)).toBeTruthy();
      vi.mocked(fetchStoreSettings).mockResolvedValue(settings);
      await act(async () => { fireEvent.click(button('Retry')); });
      expect(await screen.findByTestId('till')).toBeTruthy();
      expect(buttons()).toEqual([]);
    } finally {
      open.mockRestore();
    }
  });

  it('a region that does not cover the location opens the Regions page', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      storeSettings.mockRejectedValue(choiceRequired({ countries: ['de'], channels }));
      await openGate();
      fireEvent.click(await screen.findByRole('link', { name: 'Open Regions in Medusa Admin' }));
      expect(open.mock.calls).toEqual([[`${session.baseUrl}/app/settings/regions`, '_blank', 'noopener,noreferrer']]);
    } finally {
      open.mockRestore();
    }
  });

  it.each([
    ['store settings', () => { vi.mocked(fetchStoreSettings).mockImplementation(never); }],
    ['pricing', () => { storeSettings.mockImplementation(never); }],
  ])('loading the %s offers Sign out only after 5 seconds, and stays muted', async (_read, arrange) => {
    vi.useFakeTimers();
    arrange();
    const { signOut } = await openGate();
    await wait(4900);
    expect(screen.getByText('Loading store settings…').dataset.class).toBe('text-center text-muted-foreground');
    expect(buttons()).toEqual([]);
    expect(screen.queryByRole('alert')).toBeNull();
    expectMenuButton();
    await wait(200);
    expect(buttons()).toEqual(['Sign out']);
    expect(screen.getByText('Loading store settings…').dataset.class).toBe('text-center text-muted-foreground');
    fireEvent.click(button('Sign out'));
    expect(signOut).toHaveBeenCalledOnce();
  });

  it('a loading message that follows another starts its own 5 seconds', async () => {
    vi.useFakeTimers();
    vi.mocked(fetchStoreSettings).mockImplementation(() => new Promise((resolve) => { setTimeout(() => resolve(settings), 3000); }));
    storeSettings.mockImplementation(never);
    await openGate();
    expect(storeSettings).not.toHaveBeenCalled();
    await wait(3000);
    expect(storeSettings).toHaveBeenCalledOnce();
    await wait(4900);
    expect(buttons()).toEqual([]);
    await wait(200);
    expect(buttons()).toEqual(['Sign out']);
  });

  it('Retry after a failed read starts the 5 seconds again', async () => {
    vi.useFakeTimers();
    vi.mocked(fetchStoreSettings).mockRejectedValueOnce(new AppStoreSettingsError('unreachable', 'Store unreachable')).mockImplementation(never);
    await openGate();
    await wait(6000);
    await act(async () => { fireEvent.click(button('Retry')); });
    await wait(4900);
    expect(buttons()).toEqual([]);
    await wait(200);
    expect(buttons()).toEqual(['Sign out']);
  });

  it('the setup screen offers Sign out after Continue, saves no choice, and keeps its title beside the menu button', async () => {
    storeSettings.mockRejectedValue(choiceRequired({ regions }));
    const { signOut } = await openGate();
    fireEvent.click(await screen.findByRole('radio', { name: 'Germany' }));
    // TallyUI's Continue has no button role, so its place is read from its words.
    expect(buttons()).toEqual(['Sign out']);
    expect(screen.getByText('Continue').compareDocumentPosition(screen.getByTestId('till-sign-out')))
      .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(header()?.title).toBe('Set up this till');
    expectMenuButton();
    await act(async () => { fireEvent.click(screen.getByTestId('till-sign-out')); });
    expect(signOut).toHaveBeenCalledOnce();
    expect(loadSettingsChoice(localStorage, session.baseUrl)).toBeUndefined();
    expect(storeSettings).toHaveBeenCalledOnce();
  });

  it('the demo setup message has no button, and clears the menu button of the loading message before it', async () => {
    const originalDemoMode = storeConfig.demo;
    storeConfig.demo = true;
    // The till chooses in the message's own first effect, so the message is on screen exactly when that choice is read.
    const during = vi.fn();
    storeSettings.mockRejectedValueOnce(choiceRequired({ regions })).mockImplementationOnce(() => {
      during(document.body.textContent, buttons(), header()?.headerLeft?.());
      return never();
    });
    try {
      await openGate({ session: { ...session, email: DEMO_ACCOUNTS[0].email } });
      await waitFor(() => expect(during.mock.calls).toEqual([['Setting up the demo till…', [], null]]));
    } finally {
      storeConfig.demo = originalDemoMode;
    }
  });

  it.each<[string, () => void]>([
    ['a failed read', failedRead],
    ['a read that never answers', () => { vi.mocked(fetchStoreSettings).mockImplementation(never); }],
    ['a pricing read that never answers', () => { storeSettings.mockImplementation(never); }],
    ['a needed choice', () => { storeSettings.mockRejectedValue(choiceRequired({ regions })); }],
  ])('a hidden gate shows nothing and leaves the header alone for %s', async (_state, arrange) => {
    vi.useFakeTimers();
    arrange();
    const { view } = await openGate({ hidden: true });
    await wait(6000);
    expect(view.container.innerHTML).toBe('');
    expect(stackScreen).not.toHaveBeenCalled();
  });

  describe('a hidden gate that shows itself until it has settings (AUDIT 17)', () => {
    const open = async () => {
      const onSettings = vi.fn();
      return { onSettings, ...await openGate({ hidden: true, showUntilSettings: true, onSettings }) };
    };
    afterEach(() => { expect(stackScreen).not.toHaveBeenCalled(); });

    it.each<[string, string[], () => void]>([
      ['Store unreachable', ['Retry', 'Sign out'], failedRead],
      [NO_CURRENCY, ['Retry', 'Open Store in Medusa Admin', 'Sign out'], () => notSetUp(NO_CURRENCY, 'store')],
    ])('"%s" shows with its buttons, and Retry reads again', async (text, expected, arrange) => {
      arrange();
      storeSettings.mockResolvedValue(pricing);
      const { onSettings, signOut } = await open();
      expect(screen.getByRole('alert').textContent).toBe(text);
      expect(buttons()).toEqual(expected);
      fireEvent.click(button('Sign out'));
      expect(signOut).toHaveBeenCalledOnce();
      expect(onSettings).not.toHaveBeenCalled();
      vi.mocked(fetchStoreSettings).mockResolvedValue(settings);
      await act(async () => { fireEvent.click(button('Retry')); });
      expect(onSettings.mock.calls).toEqual([[settings]]);
      expect(await screen.findByTestId('till')).toBeTruthy();
      expect(screen.queryByText(text)).toBeNull();
      expect(buttons()).toEqual([]);
    });

    it('shows the loading message, then nothing, and hands the settings over when the device refuses to store them', async () => {
      let resolveRead!: (value: StoreSettings) => void;
      vi.mocked(fetchStoreSettings).mockImplementation(() => new Promise((resolve) => { resolveRead = resolve; }));
      storeSettings.mockImplementation(never);
      vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
      const { onSettings, view } = await open();
      expect(screen.getByText('Loading store settings…')).toBeTruthy();
      await act(async () => { resolveRead(settings); });
      expect(onSettings.mock.calls).toEqual([[settings]]);
      expect(view.container.innerHTML).toBe('');
    });

    it('a store that needs a region choice shows no choice and saves none', async () => {
      storeSettings.mockRejectedValue(choiceRequired({ regions }));
      const { onSettings, view } = await open();
      await waitFor(() => expect(storeSettings).toHaveBeenCalled());
      expect(onSettings).toHaveBeenCalledOnce();
      expect(view.container.innerHTML).toBe('');
      expect(loadSettingsChoice(localStorage, session.baseUrl)).toBeUndefined();
    });

    it.each([false, true])('a too-old plugin shows Update required only without settings (stored: %s)', async (stored) => {
      if (stored) saveCachedSettings(localStorage, session.baseUrl, settings);
      failedRead();
      storeSettings.mockImplementation(never);
      const info = vi.fn(async () => new Response(JSON.stringify({ contracts: {} })));
      vi.stubGlobal('fetch', info);
      const { view } = await open();
      await waitFor(() => expect(info).toHaveBeenCalled());
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      if (stored) expect(view.container.innerHTML).toBe('');
      else expect(screen.getByTestId('update-required-screen')).toBeTruthy();
    });

    it('hands over a later read of the regions too', async () => {
      storeSettings.mockResolvedValue(pricing);
      let refreshRegions!: () => void;
      const onSettings = vi.fn();
      await openGate({ hidden: true, onSettings, Leaf: (props) => { refreshRegions = props.refreshRegions; return null; } });
      const next = { ...settings, regions };
      vi.mocked(fetchStoreSettings).mockResolvedValue(next);
      await waitFor(() => refreshRegions());
      await waitFor(() => expect(onSettings.mock.calls).toEqual([[settings], [next]]));
    });
  });
});
