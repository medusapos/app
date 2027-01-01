// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { type PosOrder } from '@tallyui/pos';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
import { openOrderStore } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { sessionFixture } from './session-fixture';
import { fetchStoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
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

let store: Awaited<ReturnType<typeof openOrderStore>>;
const record = vi.fn(async (_order: PosOrder) => {});
// TallyUI 6.52.0 names a line's total button with its amount: "Shirt, €12.00, actions".
const actionsOf = (name: string) => new RegExp(`^${name}, .*actions$`);
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
function openMenu(name?: string) {
  fireEvent.click(screen.getByTestId('cart-add-menu'));
  if (name) fireEvent.click(screen.getByRole('menuitem', { name }));
}
beforeEach(async () => {
  setWindowWidth(1280);
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  const session = { baseUrl: `https://removed-${crypto.randomUUID()}.test`, email: 'admin@store.test', token: 'jwt',
    capabilities: { orderCreate: 5, taxRounding: { granularity: 'per_order' as const, mode: 'half_away_from_zero' as const },
      lineTax: { none: false, classes: false } } };
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
  capabilities.mockResolvedValue(session.capabilities);
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: true, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  vi.mocked(fetchStoreSettings).mockResolvedValue({ storeName: 'Test shop', currency: 'EUR',
    location: { id: 'loc', name: 'Main', countryCode: 'dk' } });
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
    variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 19.2, currency_code: 'eur' }] }] }],
    state: 'synced', error: null, lastSyncedAt: null, stockOverlay: undefined, lastStockCheckAt: null,
    reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
  store = await openOrderStore(session.baseUrl);
  record.mockReset().mockResolvedValue(undefined);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, record, state: { pending: 0, sending: false },
    recent: [], savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn(async () => true) });
});
afterEach(async () => {
  cleanup();
  await store.close();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
async function start() {
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  await screen.findByTestId('product-tile-Shirt');
}

function removeShirt() {
  click(actionsOf('Shirt'));
  click('Remove Shirt');
}

it('puts the removed Shirt back on Undo', async () => {
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  removeShirt();
  expect(screen.getByTestId('removed-toast').textContent).toContain('Shirt removed from cart');
  expect(screen.queryByRole('button', { name: actionsOf('Shirt') })).toBeNull();
  fireEvent.click(screen.getByTestId('removed-toast-undo'));
  expect(screen.getByRole('button', { name: actionsOf('Shirt') })).toBeTruthy();
  expect(screen.queryByTestId('removed-toast')).toBeNull();
});

it.each([
  ['Add Fee', 'Fee Name', 'Gift wrap', 'cart-fee-0'],
  ['Add Shipping', 'Shipping Method Title', 'Postage', 'cart-shipping-0'],
])('restores a charge from %s', async (menuItem, nameLabel, name, row) => {
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  openMenu(menuItem);
  const form = within(screen.getByTestId('charge-form'));
  fireEvent.change(form.getByLabelText(nameLabel), { target: { value: name } });
  fireEvent.change(form.getByLabelText('Amount'), { target: { value: '2.00' } });
  fireEvent.click(form.getByRole('button', { name: 'Add to Cart' }));
  click(actionsOf(name));
  click(`Remove ${name}`);
  expect(screen.getByTestId('removed-toast').textContent).toContain(`${name} removed from cart`);
  expect(screen.queryByTestId(row)).toBeNull();
  fireEvent.click(screen.getByTestId('removed-toast-undo'));
  expect(screen.getByTestId(row).textContent).toContain(name);
  expect(screen.queryByTestId('removed-toast')).toBeNull();
});

it('dismisses the toast without putting Shirt back', async () => {
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  removeShirt();
  fireEvent.click(screen.getByTestId('removed-toast-close'));
  expect(screen.queryByTestId('removed-toast')).toBeNull();
  expect(screen.queryByRole('button', { name: actionsOf('Shirt') })).toBeNull();
});
