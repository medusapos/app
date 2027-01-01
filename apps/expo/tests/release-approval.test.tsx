// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { useSale } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
import { useReleaseApproval } from '../components/release-approval';
import { installLogSinks, recentLogs } from '../lib/logging';
import { openOrderStore } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { fetchStoreSettings } from '../lib/store-settings';
import { useNetworkOnline } from '../lib/use-network-online';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { sessionFixture } from './session-fixture';
import { rememberNoReader } from './store-terminal-answer';
import { setWindowWidth } from './window-width';

let sale: ReturnType<typeof useSale>;
vi.mock('@tallyui/pos', async (original) => {
  const actual = await original<typeof import('@tallyui/pos')>();
  return { ...actual, useSale: (...args: Parameters<typeof useSale>) => (sale = actual.useSale(...args)) };
});
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, router: { setParams: vi.fn() }, Stack: { Screen: () => null } }));
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }] }));
vi.mock('../lib/pos-connector', async (original) => (await import('./pos-connector-mock')).mockPosConnector(original));
vi.mock('../lib/register-context', async (original) => ({ ...await original<typeof import('../lib/register-context')>(), useRegister: vi.fn() }));
vi.mock('../lib/store-settings', async (original) => ({ ...await original<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn() }));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(), useOutboxOrders: () => null }));
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));
vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: vi.fn() }));

const { localStorage: storage, Storage } = (globalThis as unknown as { jsdom: { window: Window & typeof globalThis } }).jsdom.window;
const session = { baseUrl: 'https://store.test', token: 'cashier', email: 'cashier@store.test',
  capabilities: { pluginContract: 37, orderCreate: 4 } };
let store: Awaited<ReturnType<typeof openOrderStore>> | undefined;
beforeEach(() => {
  vi.stubGlobal('localStorage', storage);
  vi.mocked(useNetworkOnline).mockReturnValue(true);
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
});
afterEach(async () => {
  cleanup();
  await store?.close();
  store = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  storage.clear();
});

it.each(['old plugin', 'offline', 'missing storage'])('withholds approval for %s', (gate) => {
  if (gate === 'old plugin') vi.mocked(useSession).mockReturnValue(sessionFixture({ ...session, capabilities: { ...session.capabilities, pluginContract: 36 } }));
  if (gate === 'missing storage') vi.stubGlobal('localStorage', undefined);
  expect(renderHook(() => useReleaseApproval(gate !== 'offline')).result.current.approve).toBeUndefined();
});

it('offers approval when online and eligible', () => {
  expect(renderHook(() => useReleaseApproval(true)).result.current.approve).toBeTypeOf('function');
});

it.each([
  ['phone tender', 390, 37, false], ['cart payment list', 1280, 38, false],
  ['older plugin', 390, 36, false], ['storage full', 1280, 37, true],
] as const)('checks the manager before releasing an authorized card payment (%s)', async (_label, width, pluginContract, full) => {
  setWindowWidth(width);
  const caps = { ...session.capabilities, pluginContract };
  vi.mocked(useSession).mockReturnValue(sessionFixture({ ...session, capabilities: caps }));
  capabilities.mockResolvedValue(caps);
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 0 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  vi.mocked(fetchStoreSettings).mockResolvedValue({ storeName: 'Test shop', currency: 'EUR', location: { id: 'loc', name: 'Main', countryCode: 'dk' } });
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
    variants: [{ id: 'blue', title: 'Blue', prices: [{ amount: 12, currency_code: 'eur' }] }] }],
    state: 'synced', error: null, lastSyncedAt: null, stockOverlay: undefined, lastStockCheckAt: null, unlisted: undefined,
    reconcileStock: vi.fn(), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn() });
  rememberNoReader(session.baseUrl);
  store = await openOrderStore(session.baseUrl);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, record: vi.fn(), state: { pending: 0, sending: false },
    recent: [], savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(),
    cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn() });
  installLogSinks();
  const route = session.baseUrl + '/tally/v1/release-approvals';
  const manager = { approvedBy: 'mgr', approvedByName: 'Mia' };
  const fetchImpl = vi.fn<typeof fetch>(async url => String(url) === route ? Response.json(manager) : Response.json({}, { status: 404 }));
  vi.stubGlobal('fetch', fetchImpl);
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
  if (width === 390) fireEvent.click(screen.getByRole('tab', { name: /^Cart, / }));
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  act(() => {
    const id = sale.addTender({ method: 'external', captureMode: 'server', amountMinor: 600, status: 'authorized' })!;
    expect(sale.setTenderIntent(id, 'pi_card')).toBe(true);
  });
  const legId = sale.order.payments[0].id;
  const button = `tender-leg-${legId}-manager-release`;
  if (pluginContract < 37) {
    expect(await screen.findByTestId(`tender-leg-${legId}-release-needs-manager`)).toBeTruthy();
    expect(screen.queryByTestId(button)).toBeNull();
    return;
  }
  fireEvent.click(await screen.findByTestId(button));
  const reason = 'Provider confirmed no charge';
  fireEvent.change(await screen.findByTestId('payment-release-dialog-reason'), { target: { value: reason } });
  fireEvent.click(screen.getByTestId('payment-release-dialog-confirm'));
  fireEvent.change(await screen.findByTestId('approval-email'), { target: { value: 'mia@store.test' } });
  fireEvent.change(screen.getByTestId('approval-password'), { target: { value: 'secret' } });
  if (full) vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage full'); });
  fireEvent.click(screen.getByTestId('approval-approve'));
  expect(fetchImpl).toHaveBeenCalledWith(route, expect.objectContaining({ method: 'POST' }));
  if (full) {
    expect((await screen.findByTestId('payment-release-dialog-error')).textContent).toContain("release couldn't be recorded");
    expect(sale.order.payments[0].status).toBe('authorized');
    expect(recentLogs().some(entry => entry.message.includes('released by a manager'))).toBe(false);
  } else {
    await waitFor(() => expect(sale.order.payments[0].status).toBe('voided'));
    const key = Object.keys(storage).find(key => key.startsWith('medusapos-release.'))!;
    expect(JSON.parse(storage.getItem(key)!)).toMatchObject({ timestamp: expect.any(Number), actor: { id: 'mgr', name: 'Mia' },
      data: { context: { type: 'register.payment-released', orderId: sale.order.id, legId, amountMinor: 600, currency: 'EUR', reason, paymentIntentId: 'pi_card' } } });
  }
});
