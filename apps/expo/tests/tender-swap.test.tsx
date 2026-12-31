// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { type PosOrder } from '@tallyui/pos';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
import { saveDefaultCustomer } from '../lib/default-customer';
import { openOrderStore } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { runShortcut } from '../lib/shortcuts';
import { sessionFixture } from './session-fixture';
import { fetchStoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { setWindowWidth } from './window-width';
import { takeLeg, tenderLegRows, tenderLegs, tenderPane } from './tender-pane';

vi.mock('../lib/pos-connector', async (original) => (await import('./pos-connector-mock')).mockPosConnector(original));
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, router: { setParams: vi.fn() },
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
const add = () => fireEvent.click(screen.getByTestId('product-tile-Shirt'));
beforeEach(async () => {
  setWindowWidth(1280, 800);
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  const session = { baseUrl: `https://split-${crypto.randomUUID()}.test`, email: 'admin@store.test', token: 'jwt',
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
});
afterEach(async () => {
  cleanup();
  await store.close();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("at 1280 the tender takes the catalogue's side and a read-only order summary stays beside it", async () => {
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  await screen.findByTestId('product-tile-Shirt');
  add();
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  const slot = screen.getByTestId('tender-slot');
  const summary = screen.getByTestId('tender-order-summary');
  expect(within(summary).queryByTestId('applied-coupons')).toBeNull();
  expect(within(summary).queryByTestId(/^order-discount-row-/)).toBeNull();
  expect(within(slot).getByTestId('tender-pane')).toBeTruthy();
  expect(within(screen.getByTestId('tender-pane')).getByRole('button', { name: 'Back' })).toBeTruthy();
  expect(screen.queryByRole('searchbox')).toBeNull();
  expect(screen.queryByTestId('product-tile-Shirt')).toBeNull();
  const line = within(summary).getByText('Shirt').parentElement!.parentElement!;
  expect(Array.from(line.children).map((cell) => cell.textContent))
    .toEqual(['1', 'Shirt', '€19.20', '€19.20']);
  const totals = within(summary).getByTestId('tender-ledger-totals');
  expect(totals.textContent).toContain('Total');
  expect(totals.textContent).toContain('€24.00');
  const title = within(summary).getByTestId('cart-checkout-title');
  expect(within(summary).getAllByRole('heading')[0]).toBe(title);
  expect(title.textContent).toMatch(/^\S{8} · Guest · Today · \d{1,2}:\d{2}/);
  expect(within(summary).getAllByText('Guest')).toEqual([within(title).getByTestId('cart-checkout-title-customer')]);
  expect(within(summary).queryByRole('button')).toBeNull();
  expect(within(summary).queryByTestId('cart-checkout')).toBeNull();
  expect(slot.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it.each([
  { codes: ['save5'], discount: false },
  { codes: ['save5', 'save2'], discount: false },
  { codes: ['save5'], discount: true },
  { codes: [], discount: false },
])('tender summary with coupons $codes and 10% discount $discount', async ({ codes, discount }) => {
  const session = useSession().session!;
  const caps = { ...session.capabilities, orderCreate: 6, coupons: true };
  vi.mocked(useSession).mockReturnValue(sessionFixture({ ...session, capabilities: caps }));
  capabilities.mockResolvedValue(caps);
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const preview = JSON.parse(String(init.body));
    const coupons = preview.codes.map((code: string) => ({ code, couponId: `promo-${code}`,
      lines: [{ lineId: preview.lines[0].lineId, amountMinor: code === 'save5' ? 500 : 200 }] }));
    return new Response(JSON.stringify({ coupons }));
  });
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  await screen.findByTestId('product-tile-Shirt');
  add();
  if (discount) {
    fireEvent.click(screen.getByTestId('cart-add-menu'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add Discount' }));
    const sheet = within(screen.getByTestId('cart-add-discount-sheet'));
    fireEvent.click(sheet.getByRole('button', { name: 'Percent' }));
    fireEvent.change(sheet.getByLabelText('Discount value'), { target: { value: '10' } });
    fireEvent.click(sheet.getByRole('button', { name: 'Add Discount' }));
  }
  for (const code of codes) {
    fireEvent.click(screen.getByTestId('cart-add-menu'));
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Add Discount' })); });
    const sheet = within(screen.getByTestId('cart-add-discount-sheet'));
    fireEvent.click(sheet.getByTestId('add-discount-kind-coupon'));
    fireEvent.click(sheet.getByTestId('add-coupon-combobox'));
    fireEvent.change(screen.getByTestId('add-coupon-search-input'), { target: { value: code } });
    fireEvent.click(sheet.getByTestId('add-coupon-combobox'));
    await act(async () => { fireEvent.click(sheet.getByTestId('add-coupon-submit')); });
    expect(screen.getByTestId(`coupon-row-${code}`)).toBeTruthy();
  }
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  const summary = within(screen.getByTestId('tender-order-summary'));
  expect(summary.queryByRole('button', { name: /^Remove (coupon|discount)/ })).toBeNull();
  expect(summary.queryByText('Discount')).toBeNull();
  expect(summary.getByText('Subtotal').parentElement!.textContent).toBe('Subtotal€19.20');
  if (discount) {
    expect(summary.getByTestId('order-discount-row-0').textContent).toBe('Discount (10%)−€1.92');
    expect(summary.getAllByText('−€1.92')).toHaveLength(1);
  } else {
    expect(summary.queryByTestId(/^order-discount-row-/)).toBeNull();
  }
  if (!codes.length) {
    expect(summary.queryByTestId('applied-coupons')).toBeNull();
    const footer = within(summary.getByTestId('cart-footer'));
    expect(footer.getByText('Total').parentElement!.textContent).toBe('Total€24.00');
    return;
  }
  expect(summary.getByTestId('coupon-row-save5').textContent).toBe('SAVE5−€5.00');
  if (codes.length === 2) {
    expect(summary.getByTestId('coupon-row-save2').textContent).toBe('SAVE2−€2.00');
    takeLeg('cash', '5.00');
    expect(tenderLegRows()).toHaveLength(1);
    expect(summary.getByTestId('coupon-row-save5').textContent).toBe('SAVE5−€5.00');
    expect(summary.getByTestId('coupon-row-save2').textContent).toBe('SAVE2−€2.00');
  }
}, 15000);

it("the tender summary title names the sale's customer", async () => {
  saveDefaultCustomer(localStorage, useSession().session!.baseUrl, { id: 'ada', name: 'Ada Lovelace', email: 'ada@example.com' });
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  await screen.findByTestId('product-tile-Shirt');
  add();
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  const title = screen.getByTestId('cart-checkout-title');
  expect(title.textContent).toContain(' · Ada Lovelace · Today · ');
  expect(title.textContent).not.toContain(' · Guest · ');
});

it('Back returns the catalogue and the editable cart', async () => {
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  await screen.findByTestId('product-tile-Shirt');
  add();
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  fireEvent.click(tenderPane().getByRole('button', { name: 'Back' }));
  expect(screen.getByRole('searchbox')).toBeTruthy();
  expect(screen.getByTestId('product-tile-Shirt')).toBeTruthy();
  expect(screen.queryByTestId('tender-order-summary')).toBeNull();
  expect(screen.getByTestId('cart-checkout')).toBeTruthy();
});

it('with the cart on the left the tender takes the right', async () => {
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  await screen.findByTestId('product-tile-Shirt');
  fireEvent.click(screen.getByTestId('cart-settings-button'));
  fireEvent.click(screen.getByTestId('cart-settings-side-left'));
  fireEvent.click(screen.getByTestId('cart-settings-close'));
  add();
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  const panels = screen.getByTestId('till-panels');
  expect(panels.style.flexDirection).toBe('row-reverse');
  expect(within(panels).getByTestId('tender-slot')).toBeTruthy();
  expect(within(panels).getByTestId('tender-order-summary')).toBeTruthy();
});

it('on a phone the tender stays full height with no order summary', async () => {
  setWindowWidth(390);
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  await screen.findByTestId('product-tile-Shirt');
  add();
  fireEvent.click(screen.getByRole('tab', { name: /^Cart, / }));
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  expect(screen.getByTestId('tender-pane')).toBeTruthy();
  expect(screen.queryByTestId('tender-order-summary')).toBeNull();
  expect(screen.queryByTestId('tender-slot')).toBeNull();
  expect(tenderPane().queryByTestId('tender-ledger')).toBeNull();
  expect(screen.queryByText('No payments yet')).toBeNull();
  expect(within(screen.getByTestId('tender-pane')).queryByRole('button', { name: 'Back' })).toBeNull();
  fireEvent.click(screen.getByTestId('tender-close'));
  expect(screen.queryByTestId('tender-pane')).toBeNull();
  expect(screen.queryByTestId('tender-cancel-view')).toBeNull();
  expect(screen.getByTestId('cart-checkout')).toBeTruthy();
});

const openTender = async (width = 1280) => {
  setWindowWidth(width);
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  await screen.findByTestId('product-tile-Shirt');
  add();
  if (width === 390) fireEvent.click(screen.getByRole('tab', { name: /^Cart, / }));
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
};

it('on a phone the ledger appears with the first payment and keeps it after cancellation', async () => {
  await openTender(390);
  expect(tenderPane().queryByTestId('tender-ledger')).toBeNull();
  takeLeg('external', '10.00');
  expect(tenderLegs()).toEqual(['Card terminal €10.00']);
  const cardId = tenderLegRows()[0].getAttribute('data-testid');
  fireEvent.click(screen.getByTestId(/^tender-leg-.*-void$/));
  fireEvent.click(screen.getByTestId('tender-leg-void-dialog-confirm'));
  const ledger = within(tenderPane().getByTestId('tender-ledger'));
  expect(ledger.getByTestId(`${cardId}-status`).textContent).toBe('Cancelled');
}, 15000);

it('phone close can keep the cash leg and reopen the cancel view', async () => {
  await openTender(390);
  takeLeg('cash', '5.00');
  fireEvent.click(screen.getByTestId('tender-close'));
  const view = within(tenderPane().getByTestId('tender-cancel-view'));
  expect(view.getByTestId(/^tender-cancel-leg-/).textContent).toBe('Return €5.00 cash to the customer');
  const keep = view.getByTestId('tender-cancel-keep');
  expect(keep.textContent).toBe('Keep taking payment');
  fireEvent.click(keep);
  expect(tenderPane().queryByTestId('tender-cancel-view')).toBeNull();
  expect(tenderLegs()).toEqual(['Cash €5.00']);
  fireEvent.click(screen.getByTestId('tender-close'));
  expect(tenderPane().getByTestId('tender-cancel-view')).toBeTruthy();
}, 15000);

it('phone cancel and void returns to the cart with the full total due', async () => {
  setWindowWidth(390);
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  await screen.findByTestId('product-tile-Shirt');
  add();
  await act(async () => { runShortcut('checkout.open'); });
  takeLeg('cash', '5.00');
  fireEvent.click(screen.getByTestId('tender-close'));
  fireEvent.click(tenderPane().getByTestId('tender-cancel-confirm'));
  expect(screen.queryByTestId('tender-pane')).toBeNull();
  expect(screen.queryByTestId('cart-checkout')).not.toBeNull();
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  expect(tenderPane().getByTestId('tender-take').textContent).toBe('Take €24.00 in Cash');
}, 15000);

it('part-paid Escape opens the cancel view at 390 px', async () => {
  await openTender(390);
  takeLeg('cash', '5.00');
  act(() => { fireEvent.keyDown(document.body, { key: 'Escape' }); });
  expect(tenderPane().getByTestId('tender-cancel-view')).toBeTruthy();
}, 15000);

it('part-paid Escape returns to the cart with the cash leg kept at 1280 px', async () => {
  await openTender(1280);
  takeLeg('cash', '5.00');
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(screen.queryByTestId('tender-pane')).toBeNull();
  const checkout = screen.getByTestId('cart-checkout');
  await act(async () => { fireEvent.click(checkout); });
  expect(tenderLegs()).toEqual(['Cash €5.00']);
}, 15000);

it('unpaid Escape returns to the cart at 1280 px', async () => {
  await openTender(1280);
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(screen.queryByTestId('tender-pane')).toBeNull();
  expect(screen.getByTestId('cart-checkout')).toBeTruthy();
}, 15000);

// The keypad tender pane's steps exceed the 5 s default on CI runners.
it('after a cash part payment the tender summary lists it under Payments with Total, Paid and Remaining', async () => {
  await openTender();
  takeLeg('cash', '5.00');
  const summary = within(screen.getByTestId('tender-order-summary'));
  const payments = summary.getByTestId('cart-payments');
  expect(payments.textContent).toContain('Payments');
  const [cash] = tenderLegRows();
  expect(tenderLegRows()).toHaveLength(1);
  const cashId = cash.getAttribute('data-testid');
  expect(cash.textContent).toContain('Cash');
  expect(cash.textContent).toContain('€5.00');
  expect(summary.getByTestId(`${cashId}-status`).textContent).toBe('Captured');
  // 5.0.0 stamps tendered and change on a cash leg at Take (pos use-sale.ts:961-993), so an open sale's leg shows them.
  expect(summary.getByTestId(`${cashId}-tendered`).textContent).toBe('Tendered €5.00 · change €0.00');
  const totals = within(summary.getByTestId('tender-ledger-totals'));
  expect(totals.getByText('Total').parentElement!.textContent).toBe('Total€24.00');
  expect(totals.getByText('Paid').parentElement!.textContent).toBe('Paid€5.00');
  expect(totals.getByTestId('tender-ledger-lead').textContent).toBe('Remaining€19.00');
  expect(totals.queryByTestId('tender-ledger-change')).toBeNull();
  // CartTotal's own Total row is hidden, so the payments block carries the only Total.
  expect(within(summary.getByTestId('cart-footer')).getAllByText('Total')).toHaveLength(1);
  takeLeg('external', '10.00');
  const rows = tenderLegRows();
  expect(rows).toHaveLength(2);
  const cardId = rows[1].getAttribute('data-testid');
  expect(rows[1].textContent).toContain('Card terminal');
  expect(rows[1].textContent).toContain('€10.00');
  expect(summary.getByTestId(`${cardId}-status`).textContent).toBe('Captured');
  expect(summary.queryByTestId(`${cardId}-tendered`)).toBeNull();
  expect(totals.getByText('Paid').parentElement!.textContent).toBe('Paid€15.00');
  expect(totals.getByTestId('tender-ledger-lead').textContent).toBe('Remaining€9.00');
}, 15000);

// The keypad tender pane's steps exceed the 5 s default on CI runners.
it('an overpaid cash payment shows Paid at the total, Paid in full and the Change row', async () => {
  await openTender();
  takeLeg('cash', '30.00');
  const summary = within(screen.getByTestId('tender-order-summary'));
  const rows = tenderLegRows();
  expect(rows).toHaveLength(1);
  expect(rows[0].textContent).toContain('Cash');
  expect(rows[0].textContent).toContain('€30.00');
  expect(summary.getByTestId(`${rows[0].getAttribute('data-testid')}-status`).textContent).toBe('Captured');
  // 5.0.0 nets a cash leg at Take (pos use-sale.ts:961-993): 24.00 applied, tendered 30.00, change 6.00 on the leg.
  expect(summary.getByTestId(`${rows[0].getAttribute('data-testid')}-tendered`).textContent).toBe('Tendered €30.00 · change €6.00');
  expect(summary.getByText('Paid').parentElement!.textContent).toBe('Paid€24.00');
  expect(summary.getByTestId('tender-ledger-lead').textContent).toMatch(/^Paid in full\b/);
  expect(summary.getByTestId('tender-ledger-change').textContent).toBe('Change€6.00');
}, 15000);

// The keypad tender pane's steps exceed the 5 s default on CI runners.
it('with no payment the ledger shows No payments yet; a cancelled one stays listed', async () => {
  await openTender();
  const summary = within(screen.getByTestId('tender-order-summary'));
  expect(within(summary.getByTestId('cart-payments')).getByText('No payments yet')).toBeTruthy();
  expect(tenderLegRows()).toHaveLength(0);
  const footer = within(summary.getByTestId('cart-footer'));
  expect(footer.getByText('Total').parentElement!.textContent).toBe('Total€24.00');
  takeLeg('external', '10.00');
  expect(summary.getByTestId('cart-payments')).toBeTruthy();
  fireEvent.click(screen.getByTestId(/^tender-leg-.*-void$/));
  fireEvent.click(screen.getByTestId('tender-leg-void-dialog-confirm'));
  expect(summary.getByTestId('cart-payments')).toBeTruthy();
  const rows = tenderLegRows();
  expect(rows).toHaveLength(1);
  expect(summary.getByTestId(`${rows[0].getAttribute('data-testid')}-status`).textContent).toBe('Cancelled');
  expect(summary.getByText('Paid').parentElement!.textContent).toBe('Paid€0.00');
  expect(summary.getByTestId('tender-ledger-lead').textContent).toBe('Remaining€24.00');
  expect(footer.getByText('Total').parentElement!.textContent).toBe('Total€24.00');
}, 15000);
