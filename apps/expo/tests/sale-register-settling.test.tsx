// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
import { useOutboxContext } from '../lib/outbox-context';
import { isRegisterPending, RegisterProvider, useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { clearOrderStoreOpenFailure, reportOrderStoreOpenFailure } from '../lib/storage-health';
import { fetchStoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { sessionFixture } from './session-fixture';
import { setWindowWidth } from './window-width';

vi.mock('../lib/pos-connector', async (original) => (await import('./pos-connector-mock')).mockPosConnector(original));
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, Stack: { Screen: () => null } }));
vi.mock('expo-linking', () => ({ openURL: vi.fn() }));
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

afterEach(() => { cleanup(); clearOrderStoreOpenFailure(); vi.resetAllMocks(); });

it('isRegisterPending: pending until the binding is read', () => {
  expect(isRegisterPending({ bindingRead: false, sessionLoading: false, storeOpenFailed: false })).toBe(true);
});

it("isRegisterPending: pending while the bound register's session loads", () => {
  expect(isRegisterPending({ bindingRead: true, sessionLoading: true, storeOpenFailed: false })).toBe(true);
});

it('isRegisterPending: settled once both are read', () => {
  expect(isRegisterPending({ bindingRead: true, sessionLoading: false, storeOpenFailed: false })).toBe(false);
});

it('isRegisterPending: never pending when the order store failed to open', () => {
  expect(isRegisterPending({ bindingRead: false, sessionLoading: false, storeOpenFailed: true })).toBe(false);
});

const session = { baseUrl: 'https://settling.test', email: 'admin@store.test', token: 'jwt',
  capabilities: { orderCreate: 7, taxRounding: { granularity: 'per_order' as const, mode: 'half_away_from_zero' as const } } };

function renderSale(registerPending: boolean) {
  setWindowWidth(1280);
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
  capabilities.mockResolvedValue(session.capabilities);
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  vi.mocked(fetchStoreSettings).mockResolvedValue({ storeName: 'Test shop', currency: 'EUR',
    location: { id: 'loc', name: 'Main', countryCode: 'dk' } });
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [], state: 'synced', error: null, lastSyncedAt: null,
    stockOverlay: undefined, lastStockCheckAt: null, reconcileStock: vi.fn(), pullNotice: undefined,
    resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
  vi.mocked(useOutboxContext).mockReturnValue({ orders: null, record: vi.fn(), state: { pending: 0, sending: false },
    recent: [], savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(),
    cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn() });
  vi.mocked(useRegister).mockReturnValue({ ...openRegisterFixture(), registerPending });
  render(<ProductsScreen />);
}

it('the Sale screen draws neither catalogue nor cart controls while the register is pending', async () => {
  renderSale(true);
  expect(await screen.findByTestId('catalogue-settling')).toBeTruthy();
  expect(screen.getByTestId('cart-settling')).toBeTruthy();
  expect(screen.queryByTestId('product-settings-button')).toBeNull();
  expect(screen.queryByTestId('price-check-banner')).toBeNull();
});

it('the Sale screen draws its controls once the register is settled', async () => {
  renderSale(false);
  expect(await screen.findByTestId('product-settings-button')).toBeTruthy();
  expect(screen.queryByTestId('catalogue-settling')).toBeNull();
  expect(screen.queryByTestId('cart-settling')).toBeNull();
});

it('RegisterProvider is pending while the order store opens and not after it failed', async () => {
  const { useRegister: useRealRegister } = await vi.importActual<typeof import('../lib/register-context')>('../lib/register-context');
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
  function Consumer() {
    return <span data-testid="pending">{String(useRealRegister().registerPending)}</span>;
  }
  render(<RegisterProvider orders={null} deviceId="test-device"><Consumer /></RegisterProvider>);
  expect(screen.getByTestId('pending').textContent).toBe('true');
  act(() => reportOrderStoreOpenFailure(new Error('x')));
  expect(screen.getByTestId('pending').textContent).toBe('false');
});
