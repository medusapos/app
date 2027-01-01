// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import type { Tender } from '@tallyui/components';
import type { PosOrder } from '@tallyui/pos';
import type { ComponentProps, ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
import { TenderBackStep } from '../components/tender-back-step';
import { openOrderStore } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { fetchStoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { sessionFixture } from './session-fixture';
import { takeLeg, tenderLegs } from './tender-pane';
import { setWindowWidth } from './window-width';

const till = vi.hoisted(() => ({ path: '/', backRequest: undefined as number | undefined }));
vi.mock('@tallyui/components', async (original) => {
  const actual = await original<typeof import('@tallyui/components')>();
  return { ...actual, Tender: (props: ComponentProps<typeof Tender>) => { till.backRequest = props.backRequest; return <actual.Tender {...props} />; } };
});
vi.mock('../lib/pos-connector', async (original) => (await import('./pos-connector-mock')).mockPosConnector(original));
vi.mock('expo-router', () => ({ usePathname: () => till.path, Redirect: () => null, router: { setParams: vi.fn() },
  Stack: { Screen: ({ options }: { options: { headerRight?: () => ReactNode } }) => options.headerRight?.() ?? null } }));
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
// The router's own listener: it hears only a Back that the till leaves to it.
const router = vi.fn();
let arrived = () => {};
const onArrive = () => arrived();
const back = () => act(() => new Promise<void>((resolve) => { arrived = resolve; window.history.back(); }));
// The helper takes a closed step back in a timer.
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });

beforeEach(async () => {
  till.path = '/';
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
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
    variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 19.2, currency_code: 'eur' }] }] }],
    state: 'synced', error: null, lastSyncedAt: null, stockOverlay: undefined, lastStockCheckAt: null,
    reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
  store = await openOrderStore(session.baseUrl);
  record.mockReset().mockResolvedValue(undefined);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, record, state: { pending: 0, sending: false },
    recent: [], savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn(async () => true) });
  window.history.pushState({ id: 'before' }, '', '/orders');
  window.history.pushState({ id: 'till' }, '', '/');
  window.addEventListener('popstate', onArrive, true);
  window.addEventListener('popstate', router);
});
afterEach(async () => {
  cleanup();
  await settle();
  window.removeEventListener('popstate', router);
  window.removeEventListener('popstate', onArrive, true);
  await store.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const screenAt = () => <><ProductsScreen /><PortalHost /></>;
async function openTender(width = 390) {
  setWindowWidth(width, 844);
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(screenAt()); });
  fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
  if (width === 390) fireEvent.click(screen.getByRole('tab', { name: /^Cart, / }));
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  return view;
}
const question = () => screen.queryByTestId('tender-cancel-view');

it('asks on Back when a payment was entered, and a second Back neither answers nor leaves', async () => {
  await openTender();
  takeLeg('cash', '1.00');
  for (let press = 0; press < 2; press++) {
    await back();
    expect(question()).toBeTruthy();
    expect(question()!.textContent).toContain('€1.00');
  }
  expect(router).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('tender-cancel-keep'));
  expect(tenderLegs()).toEqual(['Cash €1.00']);
}, 15000);

it('leaves an open dialog and the payment alone on Back', async () => {
  await openTender();
  takeLeg('cash', '1.00');
  fireEvent.click(screen.getByTestId(/^tender-leg-.*-void$/));
  await back();
  expect(screen.getByTestId('tender-leg-void-dialog-confirm')).toBeTruthy();
  expect(question()).toBeNull();
  expect(router).not.toHaveBeenCalled();
}, 15000);

it('keeps Checkout on Back while the sale is saved, and has no step on the paid screen', async () => {
  let save!: () => void;
  record.mockImplementation(() => new Promise<void>((resolve) => { save = resolve; }));
  await openTender();
  const before = till.backRequest;
  await act(async () => { takeLeg('cash', '24.00'); });
  expect(record).toHaveBeenCalledOnce();
  await back();
  expect(screen.getByTestId('tender-pane')).toBeTruthy();
  expect(till.backRequest).toBe(before);
  expect(router).not.toHaveBeenCalled();
  await act(async () => { save(); });
  expect(screen.getByTestId('paid-pane')).toBeTruthy();
  await settle();
  await back();
  expect(router).toHaveBeenCalledOnce();
  expect(window.location.pathname).toBe('/orders');
}, 15000);

it('adds no step in a wide window', async () => {
  const push = vi.spyOn(window.history, 'pushState');
  await openTender(1280);
  expect(screen.getByTestId('tender-pane')).toBeTruthy();
  expect(push).not.toHaveBeenCalled();
}, 15000);

// The POS button changes the router's path first, and the browser goes back after it.
it.each(['Back', 'the POS button'])('shows Checkout again on %s from an area over it, and the next Back closes it', async (way) => {
  const { rerender } = await openTender();
  const at = (path: string) => { till.path = path; act(() => { rerender(screenAt()); }); };
  // As the router: the path changes, and the new address is written right after the step's component has gone.
  at('/orders');
  window.history.pushState({ id: 'orders' }, '', '/orders');
  await settle();
  if (way !== 'Back') at('/');
  await back();
  expect(router).toHaveBeenCalledOnce();
  expect(window.location.pathname).toBe('/');
  at('/');
  expect(screen.getByTestId('tender-pane')).toBeTruthy();
  await back();
  expect(router).toHaveBeenCalledOnce();
  expect(screen.queryByTestId('tender-pane')).toBeNull();
}, 15000);

it('calls onBack once for each Back', async () => {
  const onBack = vi.fn();
  render(<TenderBackStep onBack={onBack} />);
  await back();
  expect(onBack).toHaveBeenCalledTimes(1);
  await back();
  expect(onBack).toHaveBeenCalledTimes(2);
});
