// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { buildReceiptDataFromPosOrder, type PosOrder, type ReceiptData } from '@tallyui/pos';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
import { ReceiptReprintView } from '../components/receipt-reprint-view';
import { openOrderStore } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { fetchStoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { sessionFixture } from './session-fixture';
import { takeLeg } from './tender-pane';
import { setWindowWidth } from './window-width';

// v2's standard receipt lists its lines under Item, Qty and Total (AUDIT 21), on the paid screen and from Orders.
vi.mock('../lib/pos-connector', async (original) => (await import('./pos-connector-mock')).mockPosConnector(original));
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, Stack: { Screen: () => null } }));
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));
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
const product = (id: string, title: string, amount: number) => ({ id, title, status: 'published',
  variants: [{ id: `${id}_1`, title: 'Default', sku: id.toUpperCase(), prices: [{ amount, currency_code: 'eur' }] }] });

beforeEach(async () => {
  setWindowWidth(1280);
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  const session = { baseUrl: `https://columns-${crypto.randomUUID()}.test`, email: 'admin@store.test', token: 'jwt',
    capabilities: { orderCreate: 4, taxRounding: { granularity: 'per_order' as const, mode: 'half_away_from_zero' as const } } };
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
  capabilities.mockResolvedValue(session.capabilities);
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  vi.mocked(fetchStoreSettings).mockResolvedValue({ storeName: 'Test shop', currency: 'EUR',
    location: { id: 'loc', name: 'Main', countryCode: 'dk' } });
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [product('shirt', 'Shirt', 13.05), product('mug', 'Mug', 4)],
    state: 'synced', error: null, lastSyncedAt: null, stockOverlay: undefined, lastStockCheckAt: null,
    reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
  store = await openOrderStore(session.baseUrl);
  record.mockClear();
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, record, state: { pending: 0, sending: false },
    recent: [], savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(),
    cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn(async () => true) });
});
afterEach(async () => {
  cleanup();
  await store.close();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const click = (id: string) => act(async () => { fireEvent.click(screen.getByTestId(id)); });
const press = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });

/** Sells 2 shirts at 13.05 and 1 mug at 4.00, with 10% off the shirts if asked, and returns the stored sale. */
async function sell(total: string, discounted = false): Promise<PosOrder> {
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  await screen.findByTestId('product-tile-Shirt');
  for (const name of ['Shirt', 'Shirt', 'Mug']) await click(`product-tile-${name}`);
  if (discounted) {
    // The till's cart has a line's discount in its price popover.
    await press('Edit price of Shirt');
    await click('price-popover-action-discount');
    await press('Percent');
    fireEvent.change(screen.getByRole('textbox', { name: 'Discount value' }), { target: { value: '10' } });
    await press('Apply');
  }
  await click('cart-checkout');
  await act(async () => { takeLeg('cash', total); });
  await screen.findByTestId('paid-receipt');
  return record.mock.calls[0][0];
}
/** The same sale opened from Orders, after the till's screen is gone. */
function reprint(order: PosOrder, change: (receipt: ReceiptData) => ReceiptData = (receipt) => receipt) {
  cleanup();
  render(<><ReceiptReprintView orders={null} receipt={change(buildReceiptDataFromPosOrder(order, { storeName: 'Test shop' }))}
    posOrder={order} onBack={vi.fn()} testID="reprint" /><PortalHost /></>);
  return within(screen.getByTestId('reprint-scroll'));
}
const paid = () => within(screen.getByTestId('paid-receipt'));
type Pane = ReturnType<typeof within>;
const cells = (row: Element) => Array.from(row.querySelectorAll('div')).filter((cell) => !cell.children.length).map((cell) => cell.textContent);
const line = (pane: Pane, index: number) => cells(pane.getByTestId(`receipt-item-${index}`));
const figure = (pane: Pane, index: number) => pane.getByTestId(`receipt-item-${index}`).querySelector('[aria-label]')?.getAttribute('aria-label');

function expectColumns(pane: Pane) {
  expect(cells(pane.getByTestId('receipt-items-head'))).toEqual(['Item', 'Qty', 'Total']);
  expect(line(pane, 0)).toEqual(['Shirt', '2 × €13.05', '2', '€26.10']);
  expect(line(pane, 1)).toEqual(['Mug', '1', '€4.00']);
  expect(pane.queryByTestId('receipt-item-2')).toBeNull();
  // The price of one piece is printed only when more than one was sold.
  expect(pane.getAllByText(/[0-9] ×/)).toHaveLength(1);
  expect(figure(pane, 0)).toBe('2 × €13.05: €26.10');
  expect(figure(pane, 1)).toBe('1 × €4.00: €4.00');
}
function expectTotals(pane: Pane, rows: string[]) {
  for (const row of rows) expect(pane.getByLabelText(row).textContent).toBe(row.replace(': ', ''));
}
const PLAIN = ['Subtotal: €30.10', 'Tax 25%: €7.53', 'Total: €37.63'];
const DISCOUNTED = ['Subtotal: €30.10', 'Line discounts: −€2.61', 'Tax 25%: €6.87', 'Total: €34.36'];

it('C1, C4: the paid screen lists its lines under Item, Qty and Total', async () => {
  await sell('37.63');
  expectColumns(paid());
  expectTotals(paid(), PLAIN);
}, 20_000);

it('C2, C4: the same receipt from Orders lists the same rows', async () => {
  const pane = reprint(await sell('37.63'));
  expectColumns(pane);
  expectTotals(pane, PLAIN);
}, 20_000);

it("C3: a line's own discount stays under its row, which shows the total before it", async () => {
  const order = await sell('34.36', true);
  const check = (pane: Pane, discount: string) => {
    expectColumns(pane);
    expectTotals(pane, [discount, ...DISCOUNTED]);
    const row = pane.getByTestId('receipt-item-0');
    expect(row.parentElement!.contains(pane.getByLabelText(discount))).toBe(true);
    expect(row.parentElement!.contains(pane.getByTestId('receipt-item-1'))).toBe(false);
  };
  check(paid(), '10% off: −€2.61');
  // A stored sale keeps the discount's amount, not its percentage (TallyUI).
  check(reprint(order), 'Discount off: −€2.61');
}, 20_000);

it("a line's options and savings stay under its name", async () => {
  const pane = reprint(await sell('37.63'), (receipt) => ({ ...receipt, lineItems: receipt.lineItems.map((item, index) => index ? item
    : { ...item, attributes: { Size: 'M' }, savings: { regularUnitPriceMinor: 1500, savedMinor: 390 } }) }));
  const block = Array.from(pane.getByTestId('receipt-item-0').parentElement!.children);
  expect(block.slice(1).map((child) => child.textContent)).toEqual(['Size: M', 'Regular price: €15.00', 'Savings: −€3.90']);
}, 20_000);

it('C5: the gift and thermal receipts have no column head', async () => {
  const order = await sell('37.63');
  const check = async () => {
    for (const template of ['gift', 'thermal-80mm', 'thermal-58mm']) {
      await click('receipt-template-select');
      await click(`receipt-template-option-${template}`);
      expect(screen.getByTestId('receipt-thermal-frame').getAttribute('srcdoc')).toContain('Shirt');
      expect(screen.queryByTestId('receipt-items-head')).toBeNull();
    }
  };
  expect(screen.getByTestId('receipt-items-head')).toBeTruthy();
  await check();
  reprint(order);
  expect(screen.getByTestId('receipt-items-head')).toBeTruthy();
  await check();
}, 20_000);
