// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Receipt } from '@tallyui/components';
import { PortalHost } from '@tallyui/primitives';
import { closeSession, createOrderBuilder, finalizeOrder, startCounting, writeClosure, type PosOrder, type SaleStage } from '@tallyui/pos';
import ProductsScreen from '../components/sale-screen';
import { OrderDetailSheet } from '../components/order-detail-sheet';
import { PaidAwaiting } from '../components/paid-awaiting';
import { PaidChange } from '../components/paid-change';
import { PaidSummary } from '../components/paid-summary';
import { paidReceiptData } from '../components/receipt-pickers';
import { LastClosureSheet } from '../components/register-close';
import { TILL_PAYMENT_METHODS as methods } from '../lib/card-payments';
import { openOrderStore, registerCollections } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { printerProfilesOf } from '../lib/printers';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { fetchStoreSettings } from '../lib/store-settings';
import { openCashDrawerForSale } from '../lib/thermal-printing';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture, openTestRegister } from './register-fixture';
import { sessionFixture } from './session-fixture';
import { setWindowWidth } from './window-width';

let paidStage: Extract<SaleStage, { kind: 'receipt' }>;
vi.mock('@tallyui/pos', async (original) => {
  const actual = await original<typeof import('@tallyui/pos')>();
  return { ...actual, useSale: (...args: Parameters<typeof actual.useSale>) => ({ ...actual.useSale(...args), stage: paidStage }) };
});
vi.mock('../lib/pos-connector', async (original) => (await import('./pos-connector-mock')).mockPosConnector(original));
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, Stack: { Screen: () => null } }));
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));
vi.mock('../lib/outbox-context', async (original) => ({ ...await original<typeof import('../lib/outbox-context')>(), useOutboxContext: vi.fn() }));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
vi.mock('../lib/register-context', async (original) => ({ ...await original<typeof import('../lib/register-context')>(), useRegister: vi.fn() }));
vi.mock('../lib/store-settings', async (original) => ({ ...await original<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn() }));

let store: Awaited<ReturnType<typeof openOrderStore>> | undefined;
const shop = { name: 'Store' };
const session = { baseUrl: 'https://pay-back.test', email: 'admin@store.test', token: 'jwt',
  capabilities: { orderCreate: 7, taxRounding: { granularity: 'per_order' as const, mode: 'half_away_from_zero' as const } } };
beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value), removeItem: (key: string) => data.delete(key) });
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
});
afterEach(async () => { cleanup(); await store?.close(); store = undefined; vi.unstubAllGlobals(); vi.clearAllMocks(); });

function draft(kind: 'cash' | 'card' | 'split' | 'tendered') {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 }, reopenedFor: 'unknown_variant' });
  const line = builder.addLine({ name: 'A', productId: 'A', unitPrice: { amount: kind === 'tendered' ? 1002 : 1000, currency: 'EUR' } });
  builder.addLine({ name: 'B', productId: 'B', unitPrice: { amount: kind === 'tendered' ? 1503 : 1500, currency: 'EUR' } });
  const taken = { sessionId: 's1', status: 'captured' as const };
  if (kind === 'tendered') builder.addPayment({ ...taken, method: 'cash', amountMinor: 2505, tenderedMinor: 3000, changeMinor: 495 });
  if (kind === 'cash' || kind === 'split') builder.addPayment({ ...taken, method: 'cash', amountMinor: kind === 'cash' ? 2500 : 400 });
  if (kind === 'card' || kind === 'split') builder.addPayment({ ...taken, method: 'external', amountMinor: kind === 'card' ? 2500 : 2100 });
  builder.removeItem(line);
  return builder.getSnapshot();
}
const finish = (order: ReturnType<typeof draft>) => finalizeOrder(order, { paymentMethods: methods });
const text = (id: string) => screen.getByTestId(id).textContent;
const receipt = (order: ReturnType<typeof draft>, posOrder: PosOrder) => paidReceiptData({ order, posOrder, store: shop, cashier: '', registerId: '', paymentMethods: methods });
const summary = (order: ReturnType<typeof draft>, posOrder: PosOrder) => <PaidSummary order={order} posOrder={posOrder} storeName={shop.name} taxLabel={() => 'Tax'} awaiting={false} methods={methods} />;
async function detail(order: PosOrder) {
  render(<><OrderDetailSheet order={order} onClose={vi.fn()} formatDate={iso => iso.slice(0, 10)} onRetry={vi.fn(async () => 1)} onFlush={vi.fn(async () => {})} /><PortalHost /></>);
  await screen.findByTestId('order-detail');
}

it('cash pay-back', () => {
  const order = draft('cash');
  const posOrder = finish(order);
  const view = render(<PaidChange order={order} posOrder={posOrder} methods={methods} />);
  expect(text('paid-pay-back-0')).toBe('Cash returned €10.00');
  expect(screen.queryByText('Change €10.00')).toBeNull();
  const data = receipt(order, posOrder);
  expect(data.payments.map(({ method, amountMinor }) => ({ method, amountMinor }))).toStrictEqual([
    { method: 'cash', amountMinor: 2500 },
  ]);
  expect(data.changeDueMinor).toBe(0);
  expect(data.paidBack?.[0]).toMatchObject({ kind: 'cash_returned', amountMinor: 1000 });
  view.rerender(<Receipt order={order} posOrder={posOrder} paymentMethods={methods} store={shop} cashier="" registerId="" actions={false} />);
  expect(text('receipt-paid-back-0')).toBe('Cash returned€10.00');
});

it('card pay-back', async () => {
  const order = draft('card');
  const posOrder = finish(order);
  expect(receipt(order, posOrder).payments.map(({ method, amountMinor }) => ({ method, amountMinor }))).toStrictEqual([
    { method: 'external', amountMinor: 1500 },
  ]);
  for (const Headline of [PaidChange, PaidAwaiting]) {
    const view = render(<Headline order={order} posOrder={posOrder} methods={methods} />);
    expect(text('paid-pay-back-0')).toBe('Refund owed to Card terminal €10.00');
    expect(screen.queryByText(/Change/)).toBeNull();
    if (Headline === PaidChange) {
      expect(text('paid-change-figure')).toBe('Paid €15.00');
      expect(text('paid-change-tendered')).toBe('Card terminal');
    } else {
      expect(text('paid-awaiting-figure')).toBe('Paid €15.00');
      expect(text('paid-awaiting-status')).toBe('Awaiting store · Card terminal');
    }
    view.unmount();
  }
  await detail(posOrder);
  expect(text('order-detail-refund-owed')).toBe('Refund owed€10.00');
  expect(text('order-detail-paid-back-0')).toBe('Refund owed to Card terminal €10.00');
  expect(screen.getAllByTestId(/^order-detail-payment-.*-status$/)).toHaveLength(1);
  expect(text(`order-detail-payment-${posOrder.payments[0].id}`)).toContain('Card terminal€15.00');
});

it('split pay-back', async () => {
  const order = draft('split');
  const posOrder = finish(order);
  expect(receipt(order, posOrder).payments.map(({ method, amountMinor }) => ({ method, amountMinor }))).toStrictEqual([
    { method: 'cash', amountMinor: 400 },
    { method: 'external', amountMinor: 1500 },
  ]);
  const view = render(<PaidChange order={order} posOrder={posOrder} methods={methods} />);
  expect(text('paid-change-figure')).toBe('Paid €15.00');
  expect(text('paid-change-tendered')).toBe('Card terminal');
  expect(text('paid-pay-back-0')).toBe('Cash returned €4.00');
  expect(text('paid-pay-back-1')).toBe('Refund owed to Card terminal €6.00');
  view.rerender(<PaidAwaiting order={order} posOrder={posOrder} methods={methods} />);
  expect(text('paid-awaiting-status')).toBe('Awaiting store · Card terminal');
  view.unmount();
  await detail(posOrder);
  expect(screen.getAllByTestId(/^order-detail-payment-.*-status$/)).toHaveLength(1);
  expect(text(`order-detail-payment-${posOrder.payments[1].id}`)).toContain('Card terminal€15.00');
  expect(text('order-detail-paid-back-0')).toBe('Cash returned €4.00');
  expect(text('order-detail-paid-back-1')).toBe('Refund owed to Card terminal €6.00');
  expect(text('order-detail-refund-owed')).toBe('Refund owed€6.00');
});

it('tendered change kept', async () => {
  const order = draft('tendered');
  const posOrder = finish(order);
  const [leg] = posOrder.payments;
  expect(leg.changeMinor).toBe(1497);
  expect(receipt(order, posOrder)).toMatchObject({ changeDueMinor: 495, paidBack: [{ amountMinor: 1002, kind: 'cash_returned' }] });
  const view = render(<PaidChange order={order} posOrder={posOrder} methods={methods} />);
  expect(text('paid-change-figure')).toBe('Change €4.95');
  expect(text('paid-change-tendered')).toBe('Paid €15.03 · tendered €30.00 in cash');
  expect(text('paid-pay-back-0')).toBe('Cash returned €10.02');
  view.rerender(summary(order, posOrder));
  expect(text(`summary-payment-${leg.id}-tendered`)).toBe('Tendered €30.00 · change €4.95');
  expect(text('paid-summary-pay-back-0')).toBe('Cash returned €10.02');
  view.unmount();
  await detail(posOrder);
  expect(text(`order-detail-payment-${leg.id}-tendered`)).toBe('Tendered €30.00 · change €4.95');
  expect(text('order-detail-paid-back-0')).toBe('Cash returned €10.02');
  expect(screen.queryByTestId('order-detail-refund-owed')).toBeNull();
});

it('drawer on a cash return', async () => {
  store = await openOrderStore(session.baseUrl);
  const printers = printerProfilesOf(store.orders)!;
  await printers.insert({ id: 'counter', name: 'Counter', connectionType: 'network', vendor: 'epson', address: '10.0.0.5', port: 9100, language: 'esc-pos', autoOpenDrawer: true });
  const send = vi.fn().mockResolvedValue({ ok: true, text: async () => '<response success="true"/>' });
  vi.stubGlobal('fetch', send);
  const lookup = vi.spyOn(printers, 'find');
  const card = finish(draft('card'));
  const split = finish(draft('split'));
  expect(split.id).not.toBe(card.id);
  expect(split.payments[0].amountMinor).toBe(0);
  openCashDrawerForSale(card, store.orders);
  expect(lookup).not.toHaveBeenCalled();
  openCashDrawerForSale(split, store.orders);
  openCashDrawerForSale(split, store.orders);
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(lookup).toHaveBeenCalledOnce();
  lookup.mockRestore();
});

it('wide paid summary', () => {
  const order = draft('split');
  const posOrder = finish(order);
  render(summary(order, posOrder));
  expect(screen.getAllByTestId(/^summary-payment-.*-status$/)).toHaveLength(1);
  expect(text(`summary-payment-${posOrder.payments[1].id}`)).toContain('Card terminal€15.00');
  expect(screen.queryByTestId(`summary-payment-${posOrder.payments[0].id}`)).toBeNull();
  expect(text('paid-summary-pay-back-0')).toBe('Cash returned €4.00');
  expect(text('paid-summary-pay-back-1')).toBe('Refund owed to Card terminal €6.00');
});

it('paid receipt titles', async () => {
  const order = draft('card');
  paidStage = { kind: 'receipt', order, posOrder: finish(order) };
  setWindowWidth(1280);
  capabilities.mockResolvedValue(session.capabilities);
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 0 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  vi.mocked(fetchStoreSettings).mockResolvedValue({ storeName: shop.name, currency: 'EUR', location: { id: 'loc', name: 'Main', countryCode: 'dk' } });
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [], state: 'synced', error: null, lastSyncedAt: null, stockOverlay: undefined,
    lastStockCheckAt: null, reconcileStock: vi.fn(), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
  store = await openOrderStore(session.baseUrl);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, record: vi.fn(), state: { pending: 0, sending: false }, recent: [],
    savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(), cancelOnStore: vi.fn(),
    payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn(async () => true) });
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  const row = within(await screen.findByTestId('receipt-paid-back-0'));
  expect(row.getByText('Refund owed to Card terminal')).toBeTruthy();
  expect(row.getByText('€10.00')).toBeTruthy();
});

it.each([true, false])('last closure (terminal refund owed: %s)', async (owed) => {
  store = await openOrderStore(session.baseUrl);
  const opened = await openTestRegister(store.orders, session.baseUrl);
  const { sessions, closures } = registerCollections(store.orders);
  await startCounting(sessions, opened.id);
  const closed = await closeSession(sessions, opened.id, { counted: { cash: 10000 } });
  const frozen = await writeClosure({ register: sessions, closures, session: closed.toJSON(), counted: 10000, otherTenders: {},
    movements: [], orders: [], storeKey: session.baseUrl, softwareVersion: 'test' });
  const closure = frozen.toMutableJSON();
  const lastClosure = { ...closure, breakdowns: { ...closure.breakdowns, ...(owed ? { terminal_refunds_owed: { count: 1, amount_minor: 1000 } } : {}) } };
  render(<><LastClosureSheet register={{ ...openRegisterFixture().register, lastClosure }} currency="EUR" store={shop} open onOpenChange={vi.fn()} /><PortalHost /></>);
  await screen.findByTestId('last-closure');
  if (owed) {
    expect(text('last-closure-refunds-owed')).toBe('€10.00');
    expect(screen.getByText('Refunds owed · 1')).toBeTruthy();
  } else expect(screen.queryByTestId('last-closure-refunds-owed')).toBeNull();
});
