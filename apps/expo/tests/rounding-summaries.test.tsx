// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
import { openOrderStore } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { fetchStoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { sessionFixture } from './session-fixture';
import { pickMethod, take, takeLeg, tenderBalance } from './tender-pane';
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
let baseUrl: string;
beforeEach(async () => {
  setWindowWidth(1280);
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  baseUrl = `https://rounding-${crypto.randomUUID()}.test`;
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  vi.mocked(fetchStoreSettings).mockResolvedValue({ storeName: 'Test shop', currency: 'EUR',
    regions: [{ id: 'reg_eu', name: 'Europe', cashRoundingIncrement: '0.05' }],
    location: { id: 'loc', name: 'Main', countryCode: 'dk' } });
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
    variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 1.98, currency_code: 'eur' }] }] }],
    state: 'synced', error: null, lastSyncedAt: null, stockOverlay: undefined, lastStockCheckAt: null,
    reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
  store = await openOrderStore(baseUrl);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, record: vi.fn(async () => {}), state: { pending: 0, sending: false },
    recent: [], savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn(async () => true) });
});
afterEach(async () => {
  cleanup();
  await store.close();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function startTender(roundsCash = true, twoShirts = false) {
  const session = { baseUrl, email: 'admin@store.test', token: 'jwt', capabilities: { orderCreate: 4,
    taxRounding: { granularity: 'per_order' as const, mode: 'half_away_from_zero' as const }, ...(roundsCash && { cashRounding: true }) } };
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
  capabilities.mockResolvedValue(session.capabilities);
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
  if (twoShirts) fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  expect(tenderBalance()).toBe(twoShirts ? '€4.95' : '€2.48');
}

function takeCash() {
  pickMethod('cash');
  fireEvent.click(screen.getByTestId('tender-quick-exact'));
  take();
}

async function complete() {
  await screen.findByTestId('paid-summary');
}

function expectRounding(summaryId: 'paid-summary' | 'tender-order-summary', amount: string, total: string) {
  const summary = within(screen.getByTestId(summaryId));
  const paid = summaryId === 'paid-summary';
  const row = summary.getByTestId(paid ? 'paid-summary-rounding' : /^tender-rounding-/);
  if (!paid) expect(within(summary.getByTestId(row.dataset.testid!.replace('tender-rounding-', 'tender-leg-'))).getByText('Cash')).toBeTruthy();
  expect(summary.getByText('Rounding')).toBe(within(row).getByText('Rounding'));
  expect(within(row).getByText(amount)).toBeTruthy();
  const totals = summary.getByTestId(paid ? 'summary-total' : 'tender-ledger-totals');
  expect(within(totals).getByText('Total').parentElement!.textContent).toBe(`Total${total}`);
  expect(row.compareDocumentPosition(totals) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

it('the paid summary lists the cash rounding before Total', async () => {
  await startTender();
  takeCash();
  await complete();
  expectRounding('paid-summary', '€0.02', '€2.50');
}, 15000);

it("the tender summary lists a taken leg's cash rounding before Total", async () => {
  await startTender();
  takeCash();
  expectRounding('tender-order-summary', '€0.02', '€2.50');
}, 15000);

it('a card leg then a rounded cash leg shows one Rounding row', async () => {
  await startTender();
  takeLeg('external', '1.01');
  expect(screen.queryByTestId(/^tender-rounding-/)).toBeNull();
  takeCash();
  expectRounding('tender-order-summary', '-€0.02', '€2.46');
  await complete();
  expectRounding('paid-summary', '-€0.02', '€2.46');
}, 15000);

it('cancelling the rounded cash leg removes the Rounding row', async () => {
  // Pay for just one shirt so the rounded leg can still be voided.
  await startTender(true, true);
  pickMethod('cash');
  fireEvent.click(screen.getByTestId('tender-split-chip'));
  fireEvent.click(screen.getByRole('button', { name: 'One more Shirt' }));
  take();
  expectRounding('tender-order-summary', '-€0.02', '€4.93');
  fireEvent.click(screen.getByTestId(/^tender-leg-.*-void$/));
  fireEvent.click(screen.getByTestId('tender-leg-void-dialog-confirm'));
  expect(tenderBalance()).toBe('€4.95');
  expect(screen.queryByTestId(/^tender-rounding-/)).toBeNull();
}, 15000);

it('no Rounding row when the store does not round cash', async () => {
  await startTender(false);
  takeCash();
  expect(within(screen.getByTestId('tender-ledger-totals')).getByText('Total').parentElement!.textContent).toBe('Total€2.48');
  expect(screen.queryByTestId(/^tender-rounding-/)).toBeNull();
  await complete();
  expect(within(screen.getByTestId('paid-summary')).getByTestId('summary-total').textContent).toContain('€2.48');
  expect(screen.queryByTestId('paid-summary-rounding')).toBeNull();
}, 15000);
