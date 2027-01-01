// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { BackHandler, Platform } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
import { openOrderStore } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import * as paidHaptic from '../lib/paid-haptic';
import * as printing from '../lib/printing-settings';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { fetchStoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { sessionFixture } from './session-fixture';
import { cartLineCells, take } from './tender-pane';
import { setWindowWidth } from './window-width';

vi.mock('../lib/pos-connector', async (original) => (await import('./pos-connector-mock')).mockPosConnector(original));
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, Stack: { Screen: () => null } }));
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

const platform = Platform.OS;
let back: Parameters<typeof BackHandler.addEventListener>[1] | undefined;
let store: Awaited<ReturnType<typeof openOrderStore>>;

beforeEach(async () => {
  Platform.OS = 'android';
  vi.spyOn(BackHandler, 'addEventListener').mockImplementation((_, listener) => {
    back = listener;
    return { remove: () => { back = undefined; } };
  });
  setWindowWidth(1280);
  sessionStorage.clear();
  vi.stubGlobal('localStorage', sessionStorage);
  const session = { baseUrl: `https://back-${crypto.randomUUID()}.test`, email: 'admin@store.test', token: 'jwt',
    capabilities: { orderCreate: 4, taxRounding: { granularity: 'per_order' as const, mode: 'half_away_from_zero' as const } } };
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
  capabilities.mockResolvedValue(session.capabilities);
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  vi.mocked(fetchStoreSettings).mockResolvedValue({ storeName: 'Test shop', currency: 'EUR',
    location: { id: 'loc', name: 'Main', countryCode: 'dk' } });
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
    variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] }],
    state: 'synced', error: null, lastSyncedAt: null, stockOverlay: undefined, lastStockCheckAt: null,
    reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
  store = await openOrderStore(session.baseUrl);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, record: vi.fn(async () => {}), state: { pending: 0, sending: false },
    recent: [], savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(),
    cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn(async () => true) });
});

afterEach(async () => {
  cleanup();
  await store.close();
  Platform.OS = platform;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function openCart() {
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
}

async function openTender() {
  await openCart();
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  await screen.findByTestId('tender-pane');
}

async function pay() {
  await openTender();
  take();
  return screen.findByTestId('paid-close');
}

it('leaves Back to the system in the cart', async () => {
  await openCart();
  expect(BackHandler.addEventListener).not.toHaveBeenCalled();
});

it('returns from an unpaid wide tender with the line still in the cart', async () => {
  await openTender();
  await act(async () => { expect(back!()).toBe(true); });
  expect(screen.queryByTestId('tender-pane')).toBeNull();
  expect(screen.getByTestId('cart-checkout')).toBeTruthy();
  expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
  expect(back).toBeUndefined();
});

it('starts the next sale from the paid screen', async () => {
  await pay();
  await act(async () => { expect(back!()).toBe(true); });
  expect(screen.queryByTestId('paid-pane')).toBeNull();
  expect(screen.getByTestId('cart-empty')).toBeTruthy();
});

it('consumes Back without closing the paid screen while auto-print is pending', async () => {
  vi.spyOn(printing, 'useAutoPrintReceipt').mockReturnValue({ job: null, pending: true });
  const close = await pay();
  expect(close.getAttribute('aria-disabled')).toBe('true');
  await act(async () => { expect(back!()).toBe(true); });
  expect(screen.getByTestId('paid-pane')).toBeTruthy();
});

it('vibrates once when the sale is paid', async () => {
  const vibrate = vi.spyOn(paidHaptic, 'vibratePaid');
  await openTender();
  expect(vibrate).not.toHaveBeenCalled();
  take();
  await screen.findByTestId('paid-close');
  // The effect that vibrates can run a moment after the paid screen is drawn.
  await waitFor(() => expect(vibrate).toHaveBeenCalledTimes(1));
});
