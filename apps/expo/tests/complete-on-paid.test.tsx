// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
import { DEFAULT_CART_SETTINGS, saveCartSettings } from '../lib/cart-settings';
import { openOrderStore } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { sessionFixture } from './session-fixture';
import { fetchStoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { confirmOfflineTake, keyIn, pickMethod, take, tenderBalance, tenderLegs } from './tender-pane';
import { setWindowWidth } from './window-width';

vi.mock('../lib/pos-connector', async (original) => (await import('./pos-connector-mock')).mockPosConnector(original));
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, Stack: { Screen: () => null } }));
vi.mock('expo-linking', () => ({ openURL: vi.fn().mockResolvedValue(true) }));
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }] }));
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(), useOutboxOrders: () => null }));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
vi.mock('../lib/register-context', async (original) => ({
  ...await original<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
vi.mock('../lib/store-settings', async (original) => ({
  ...await original<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn(),
}));

let store: Awaited<ReturnType<typeof openOrderStore>>;

function products(state: 'offline' | 'synced') {
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
    variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] }],
    state, error: null, lastSyncedAt: null, stockOverlay: undefined, lastStockCheckAt: null,
    reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
}

beforeEach(async () => {
  setWindowWidth(1280);
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } });
  const session = { baseUrl: `https://complete-${crypto.randomUUID()}.test`, email: 'admin@store.test', token: 'jwt',
    capabilities: { orderCreate: 4, taxRounding: { granularity: 'per_order' as const, mode: 'half_away_from_zero' as const } } };
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
  capabilities.mockResolvedValue(session.capabilities);
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  vi.mocked(fetchStoreSettings).mockResolvedValue({ storeName: 'Test shop', currency: 'EUR',
    location: { id: 'loc', name: 'Main', countryCode: 'dk' } });
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
  store = await openOrderStore(session.baseUrl);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, record: vi.fn(async (order) => { await store.orders.insert(order); }), state: { pending: 0, sending: false },
    recent: [], savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn(async () => false) });
});
afterEach(async () => {
  cleanup(); await store.close(); vi.unstubAllGlobals(); vi.resetAllMocks();
});

/** Shirt €12.00 + 25% tax: €15.00 to pay, at the tender with Cash picked. */
async function checkout(state: 'offline' | 'synced' = 'synced') {
  products(state);
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  expect(tenderBalance()).toBe('€15.00');
  pickMethod('cash');
}

it('C1: a full cash take opens the paid screen with change and records one payment', async () => {
  await checkout();
  keyIn('20.00');
  take();
  await screen.findByRole('button', { name: 'New sale' });
  expect(screen.getByTestId('paid-change-figure').textContent).toBe('Change €5.00');
  const orders = await store.orders.find().exec();
  expect(orders).toHaveLength(1);
  expect(orders[0].payments).toEqual([expect.objectContaining({ method: 'cash', amountMinor: 1500, tenderedMinor: 2000, changeMinor: 500 })]);
}, 15000);

it('C2: only the leg that pays the balance completes a split sale', async () => {
  await checkout();
  keyIn('5.00');
  await act(async () => { take(); });
  expect(screen.getByTestId('tender-pane')).toBeTruthy();
  expect(tenderBalance()).toBe('€10.00');
  expect(screen.getByTestId('tender-complete')).toHaveProperty('disabled', true);
  expect(useOutboxContext().record).not.toHaveBeenCalled();
  expect(await store.orders.find().exec()).toHaveLength(0);
  pickMethod('external');
  take();
  await screen.findByRole('button', { name: 'New sale' });
  const orders = await store.orders.find().exec();
  expect(orders).toHaveLength(1);
  expect(orders[0].payments.map(({ amountMinor }) => amountMinor)).toEqual([500, 1000]);
}, 15000);

it('C3: Retry saves the original payment once after a failed completion', async () => {
  await checkout();
  const record = vi.mocked(useOutboxContext().record);
  record.mockRejectedValueOnce(new Error('Storage full'));
  take();
  const retry = await screen.findByRole('button', { name: 'Retry' });
  expect(screen.getByRole('alert').textContent).toBe('The sale could not be saved: Storage full');
  expect(tenderLegs()).toEqual(['Cash €15.00']);
  expect(record).toHaveBeenCalledOnce();
  const [original] = record.mock.calls[0];
  expect(original.payments).toHaveLength(1);
  expect(await store.orders.find().exec()).toHaveLength(0);
  fireEvent.click(retry);
  await screen.findByRole('button', { name: 'New sale' });
  expect(record).toHaveBeenCalledTimes(2);
  const orders = await store.orders.find().exec();
  expect(orders).toHaveLength(1);
  expect(orders[0].payments).toHaveLength(1);
  expect(orders[0].payments[0]).toMatchObject({ id: original.payments[0].id, method: 'cash', amountMinor: 1500 });
}, 15000);

it('C4: an offline final take asks first and queues the sale once on confirmation', async () => {
  await checkout('offline');
  take();
  await screen.findByTestId('tender-offline-confirm');
  expect(tenderLegs()).toEqual([]);
  expect(useOutboxContext().record).not.toHaveBeenCalled();
  expect(await store.orders.find().exec()).toHaveLength(0);
  await confirmOfflineTake();
  await screen.findByRole('button', { name: 'New sale' });
  expect(useOutboxContext().record).toHaveBeenCalledOnce();
  const orders = await store.orders.find().exec();
  expect(orders).toHaveLength(1);
  expect(orders[0].syncStatus).toBe('pending');
  expect(orders[0].payments).toHaveLength(1);
}, 15000);

it('C5: with completeOnPaid off, a full cash take waits for Complete sale', async () => {
  saveCartSettings(localStorage, useSession().session!.baseUrl, { ...DEFAULT_CART_SETTINGS, completeOnPaid: false });
  await checkout();
  await act(async () => { take(); });
  expect(screen.queryByTestId('paid-new-sale')).toBeNull();
  expect(tenderLegs()).toEqual(['Cash €15.00']);
  expect(useOutboxContext().record).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Complete sale' }));
  await screen.findByRole('button', { name: 'New sale' });
  const orders = await store.orders.find().exec();
  expect(orders).toHaveLength(1);
  expect(orders[0].payments).toEqual([expect.objectContaining({ method: 'cash', amountMinor: 1500 })]);
}, 15000);

it('C6: with completeOnPaid off, voiding a full card take before Complete sale restores the balance', async () => {
  saveCartSettings(localStorage, useSession().session!.baseUrl, { ...DEFAULT_CART_SETTINGS, completeOnPaid: false });
  await checkout();
  pickMethod('external');
  await act(async () => { take(); });
  expect(tenderLegs()).toEqual(['Card terminal €15.00']);
  fireEvent.click(screen.getByTestId(/^tender-leg-.*-void$/));
  fireEvent.click(screen.getByTestId('tender-leg-void-dialog-confirm'));
  expect(tenderBalance()).toBe('€15.00');
  expect(useOutboxContext().record).not.toHaveBeenCalled();
  expect(await store.orders.find().exec()).toHaveLength(0);
}, 15000);
