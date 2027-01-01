// @vitest-environment jsdom
// While the drawer is being counted, the sale screen's register controls lead to the count in the cart (AUDIT 15, 33).
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import type { RegisterSession } from '@tallyui/pos';
import { router } from 'expo-router';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppFrame, useFrameAccount } from '../components/app-frame';
import ProductsScreen from '../components/sale-screen';
import { openOrderStore } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { fetchStoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import { OPEN_SESSION, openRegisterFixture } from './register-fixture';
import { sessionFixture } from './session-fixture';
import { takeLeg } from './tender-pane';
import { setWindowWidth } from './window-width';

vi.mock('../lib/pos-connector', async (original) => (await import('./pos-connector-mock')).mockPosConnector(original));
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, router: { setParams: vi.fn(), dismissTo: vi.fn() },
  Stack: { Screen: ({ options }: { options: { headerShown: boolean; headerRight: () => ReactNode } }) => options.headerShown && options.headerRight() },
}));
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(), useOutboxOrders: () => null }));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
vi.mock('../lib/register-context', async (original) => ({ ...await original<typeof import('../lib/register-context')>(), useRegister: vi.fn() }));
vi.mock('../lib/store-settings', async (original) => ({ ...await original<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn() }));

let store: Awaited<ReturnType<typeof openOrderStore>>;
let fixture: ReturnType<typeof openRegisterFixture>;
const setStatus = (status: RegisterSession['status']) => vi.mocked(useRegister).mockReturnValue({ ...fixture,
  register: { ...fixture.register, session: { ...OPEN_SESSION, status } } });
beforeEach(async () => {
  localStorage.clear();
  const session = { baseUrl: `https://count-${crypto.randomUUID()}.test`, email: 'admin@store.test', token: 'jwt', capabilities: { orderCreate: 4 } };
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
  capabilities.mockResolvedValue(session.capabilities);
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  vi.mocked(fetchStoreSettings).mockResolvedValue({ storeName: 'Test shop', currency: 'EUR', location: { id: 'loc', name: 'Main', countryCode: 'dk' } });
  fixture = openRegisterFixture();
  setStatus('open');
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
    variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 19.2, currency_code: 'eur' }] }] }],
    state: 'synced', error: null, lastSyncedAt: null, stockOverlay: undefined, lastStockCheckAt: null,
    reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
  store = await openOrderStore(session.baseUrl);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, record: vi.fn(async () => {}), state: { pending: 0, sending: false },
    recent: [], savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(),
    cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn(async () => true) });
});
afterEach(async () => { cleanup(); await store.close(); vi.clearAllMocks(); });

// An area's avatar opens the sale's account sheet through the frame, as AreaAccountButton does.
function AreaAvatar() {
  const account = useFrameAccount();
  return <button type="button" data-testid="area-avatar" onClick={() => account?.open()} />;
}
const till = () => <AppFrame signedIn><ProductsScreen /><AreaAvatar /><PortalHost /></AppFrame>;
async function mount(status: RegisterSession['status'], width = 1280) {
  setWindowWidth(width, 800); setStatus(status);
  const view = render(till()); await act(async () => {});
  return view;
}
// The pressed control holds the focus first, as in a browser; then a closing sheet's own focus return has run too.
const click = (id: string) => act(async () => {
  const control = screen.getByTestId(id);
  control.focus();
  fireEvent.click(control);
  await new Promise((done) => setTimeout(done, 20));
});
const focusInCount = () => screen.getByTestId('register-count').contains(document.activeElement);

it('"Register ›" goes to the count while counting, and opens no panel', async () => {
  await mount('counting');
  expect(focusInCount()).toBe(false);
  await click('register-bar-open-panel');
  expect(screen.queryByTestId('register-panel')).toBeNull();
  expect(focusInCount()).toBe(true);
  expect(router.dismissTo).not.toHaveBeenCalled();
});

it.each([
  ['the till', 'user-menu', 1280, 0], ['another area', 'area-avatar', 1280, 1],
  ['the till on a phone', 'user-menu', 360, 0], ['another area on a phone', 'area-avatar', 360, 1],
])('the account sheet\'s drawer row, opened from %s, goes to the count', async (_from, avatar, width, steps) => {
  await mount('counting', width);
  // The phone's cart view opened by itself: leave it, so the row has to bring it back.
  if (width === 360) await click('phone-tab-products');
  await click(avatar);
  await click('cashier-sheet-drawer');
  expect(screen.queryByTestId('cashier-sheet')).toBeNull();
  expect(screen.queryByTestId('register-panel')).toBeNull();
  expect(vi.mocked(router.dismissTo).mock.calls).toEqual(Array(steps).fill(['/']));
  expect(focusInCount()).toBe(true);
});

it.each([
  ['the till', 'user-menu', 0], ['another area', 'area-avatar', 1],
])('Close register in the panel opened from %s goes to the till only from an area', async (_from, avatar, steps) => {
  await mount('open');
  await click(avatar);
  await click('cashier-sheet-drawer');
  vi.mocked(fixture.register.actions.startCounting).mockRejectedValueOnce(new Error('refused'));
  await click('register-panel-close');
  expect(router.dismissTo).not.toHaveBeenCalled();
  await click('register-panel-close');
  expect(vi.mocked(router.dismissTo).mock.calls).toEqual(Array(steps).fill(['/']));
});

it('keeps opening the panel on the paid screen, which has no count', async () => {
  const view = await mount('open');
  await click('product-tile-Shirt');
  await click('cart-checkout');
  await act(async () => { takeLeg('cash', '24.00'); });
  await screen.findByTestId('paid-footer');
  setStatus('counting');
  await act(async () => { view.rerender(till()); });
  await click('register-bar-open-panel');
  expect(screen.getByTestId('register-panel')).toBeTruthy();
  await click('register-panel-dismiss');
  expect(screen.queryByTestId('register-panel')).toBeNull();
  await click('user-menu');
  await click('cashier-sheet-drawer');
  expect(screen.getByTestId('register-panel')).toBeTruthy();
  expect(router.dismissTo).not.toHaveBeenCalled();
});
