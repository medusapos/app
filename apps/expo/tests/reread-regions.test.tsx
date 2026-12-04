// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import type { PosOrder } from '@tallyui/pos';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProductsScreen from '../app/index';
import { openOrderStore } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { fetchStoreSettings, loadCachedSettings, StoreSettingsError, type StoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { sessionFixture } from './session-fixture';
import { pickMethod, take, takeLeg, tenderEntry } from './tender-pane';
import { setWindowWidth } from './window-width';

vi.mock('../lib/pos-connector', async (original) => (await import('./pos-connector-mock')).mockPosConnector(original));
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, Stack: { Screen: () => null } }));
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }] }));
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn() }));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
vi.mock('../lib/register-context', async (original) => ({
  ...await original<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
vi.mock('../lib/store-settings', async (original) => ({
  ...await original<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn(),
}));

const region = { id: 'reg_eu', name: 'Europe' };
const unrounded = { storeName: 'Test shop', currency: 'EUR', location: { id: 'loc', name: 'Main', countryCode: 'dk' }, regions: [region] };
const rounded = { ...unrounded, regions: [{ ...region, cashRoundingIncrement: '0.05' }] };
const baseCapabilities = { orderCreate: 4, taxRounding: { granularity: 'per_order' as const, mode: 'half_away_from_zero' as const } };
const read = vi.mocked(fetchStoreSettings);
const record = vi.fn(async (_order: PosOrder) => {});
let store: Awaited<ReturnType<typeof openOrderStore>>;

beforeEach(async () => {
  setWindowWidth(1280);
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  const session = { baseUrl: `https://regions-${crypto.randomUUID()}.test`, email: 'admin@store.test', token: 'jwt',
    capabilities: { ...baseCapabilities, cashRounding: true } };
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
  capabilities.mockResolvedValue(session.capabilities);
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  read.mockReset().mockResolvedValue(rounded);
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
    variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 1.98, currency_code: 'eur' }] }] }],
    state: 'synced', error: null, lastSyncedAt: null, stockOverlay: undefined, lastStockCheckAt: null,
    reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
  store = await openOrderStore(session.baseUrl);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, record, state: { pending: 0, sending: false },
    recent: [], savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), isStored: vi.fn(async () => true) });
});

afterEach(async () => {
  cleanup();
  await store.close();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function addShirt() {
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
  expect(read).toHaveBeenCalledTimes(1);
}

async function checkout() {
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
}

function expectDue(amount: string) {
  expect(tenderEntry()).toBe(amount);
  expect(screen.getByTestId('tender-quick-exact').textContent).toBe(`Exact ${amount}`);
}

async function complete() {
  await act(async () => { fireEvent.click(screen.getByTestId('tender-complete')); });
  await screen.findByRole('button', { name: 'New sale' });
  expect(record).toHaveBeenCalledOnce();
  return record.mock.calls[0][0];
}

it('an increment removed while the till runs is not used at the next checkout', async () => {
  await addShirt();
  let finish!: (settings: StoreSettings) => void;
  read.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  await checkout();
  expectDue('€2.50');
  await act(async () => { finish(unrounded); });
  expectDue('€2.48');
  take();
  expect(screen.queryByTestId(/^tender-rounding-/)).toBeNull();
  expect((await complete()).cashRoundings).toBeUndefined();
}, 15000);

it('a cash leg taken keeps the increment when the re-read removes it before the last leg', async () => {
  await addShirt();
  let finish!: (settings: StoreSettings) => void;
  read.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  await checkout();
  expectDue('€2.50');
  takeLeg('cash', '1.00');
  await act(async () => { finish(unrounded); });
  expect(tenderEntry()).toBe('€1.50');
  take();
  const order = await complete();
  expect(order.cashRoundings).toEqual([{ paymentId: order.payments[1].id, minor: 2 }]);
}, 15000);

it('a card leg taken keeps the increment for the cash leg after it', async () => {
  await addShirt();
  let finish!: (settings: StoreSettings) => void;
  read.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  await checkout();
  expectDue('€2.50');
  takeLeg('external', '1.00');
  await act(async () => { finish(unrounded); });
  pickMethod('cash');
  expect(tenderEntry()).toBe('€1.50');
  take();
  const order = await complete();
  expect(order.cashRoundings).toEqual([{ paymentId: order.payments[1].id, minor: 2 }]);
}, 15000);

it('the next sale after a pinned one uses the new increment', async () => {
  await addShirt();
  await checkout();
  expectDue('€2.50');
  take();
  await complete();
  fireEvent.click(screen.getByRole('button', { name: 'New sale' }));
  read.mockResolvedValue(unrounded);
  fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
  await checkout();
  expectDue('€2.48');
}, 15000);

it('an increment set while the till runs rounds the next checkout', async () => {
  read.mockResolvedValueOnce(unrounded);
  await addShirt();
  await checkout();
  expectDue('€2.50');
  take();
  const order = await complete();
  expect(order.cashRoundings).toEqual([{ paymentId: order.payments[0].id, minor: 2 }]);
}, 15000);

it('offline the till keeps its cached increment and does not re-read', async () => {
  await addShirt();
  read.mockResolvedValue(unrounded);
  act(() => { window.dispatchEvent(new Event('offline')); });
  await checkout();
  expectDue('€2.50');
  expect(read).toHaveBeenCalledTimes(1);
});

it('a failed re-read keeps the cached increment', async () => {
  await addShirt();
  read.mockRejectedValueOnce(new StoreSettingsError('unreachable', 'Store unreachable'));
  await checkout();
  expect(read).toHaveBeenCalledTimes(2);
  expectDue('€2.50');
  expect(screen.queryByText('Store unreachable')).toBeNull();
});

it('the re-read takes only the regions', async () => {
  await addShirt();
  const regions = [{ ...rounded.regions[0], name: 'Renamed region' }];
  read.mockResolvedValueOnce({ ...rounded, storeName: 'Renamed shop', regions });
  await checkout();
  expectDue('€2.50');
  expect(loadCachedSettings(localStorage, useSession().session!.baseUrl)).toEqual({ ...rounded, regions });
  fireEvent.click(screen.getByRole('button', { name: 'Back' }));
  expect(await screen.findByText('Up to date · 1 product')).toBeTruthy();
  expect(screen.queryByText(/Renamed shop/)).toBeNull();
});

it('no rounding when the store does not round cash, re-read or not', async () => {
  vi.mocked(useSession).mockReturnValue(sessionFixture({ ...useSession().session!, capabilities: baseCapabilities }));
  capabilities.mockResolvedValue(baseCapabilities);
  await addShirt();
  await checkout();
  expect(read).toHaveBeenCalledTimes(2);
  expectDue('€2.48');
  take();
  expect((await complete()).cashRoundings).toBeUndefined();
}, 15000);
