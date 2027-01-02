// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { createRxDatabase, randomToken, type RxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { medusaProductTraits } from '@tallyui/connector-medusa';
import { PortalHost } from '@tallyui/primitives';
import {
  formatMoney, type OrderRefundEnvelope, type ServerCapabilities, type StoreOrder, type StoreOrderLine, type StoreOrderRefund, type SyncContext,
} from '@tallyui/core';
import {
  addPosRefundCollection, createOrderBuilder, finalizeOrder, RefundAnswerPendingError, refundNeedsAdminLine, submitOrderRefund,
  type PosOrder, type PosRefund, type PosRefundCollection, type TransportOutcome,
} from '@tallyui/pos';
import { OrderDetailSheet } from '../components/order-detail-sheet';
import { ORDER_BEING_CHANGED, outcomeMessage, REFUND_IN_PROGRESS } from '../components/order-refund-dialog';
import { REFUND_PROCESSED_TOAST_MS, useRefundProcessedToast } from '../components/refund-processed-toast';
import { StoreOrderDetailSheet } from '../components/store-order-detail-sheet';
import { publishCatalogue, withdrawCatalogue, type CatalogueSnapshot } from '../lib/catalogue-snapshot';
import { installLogSinks, recentLogs } from '../lib/logging';
import { useRegister } from '../lib/register-context';
import type { Session } from '../lib/session';
import { useStoreOrderWithRefundLines } from '../lib/store-orders';
import { useNetworkOnline } from '../lib/use-network-online';
import { passConfirmGuard } from './refund-confirm-guard';
import { openRegisterFixture } from './register-fixture';

type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
function classes(node: Element) {
  const key = Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!;
  const host = (node as unknown as Record<string, Fiber>)[key];
  for (let fiber = host.return; fiber && typeof fiber.type !== 'string'; fiber = fiber.return) {
    if (fiber.memoizedProps?.className) return fiber.memoizedProps.className.split(/\s+/);
  }
  return [];
}

const { sessionState } = vi.hoisted(() => ({ sessionState: { session: null as Session | null } }));
const { getOrders } = vi.hoisted(() => ({ getOrders: vi.fn<(context: SyncContext, ids: readonly string[]) => Promise<StoreOrder[]>>() }));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/pos-connector', async (original) => ({
  ...await original<typeof import('../lib/pos-connector')>(), createPosConnector: () => ({ id: 'medusa', getOrders }),
}));
vi.mock('../lib/session-context', () => ({ useSession: () => sessionState }));
vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: vi.fn(() => true) }));
vi.mock('../lib/register-context', async (original) => ({
  ...await original<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));

const REFUND_ON = { orderRefund: 1, pluginContract: 7 } as ServerCapabilities;
const send = vi.fn<(batch: OrderRefundEnvelope[]) => Promise<TransportOutcome>>();
let db: RxDatabase;
let refunds: PosRefundCollection;

function sale(): PosOrder {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
  builder.addPayment({ method: 'cash', amountMinor: 1200 });
  return { ...finalizeOrder(builder.getSnapshot()), syncStatus: 'applied' };
}
const order = sale();
const cardSale: PosOrder = { ...order, payments: [{ ...order.payments[0], method: 'external', methodId: 'pp_card' }] };
const storeOrder: StoreOrder = {
  id: 'order_1', reference: '1001', clientOrderId: order.id, status: 'completed', placedAt: order.createdAt, currency: 'EUR',
  pricesIncludeTax: false, customer: null, fees: [], shipping: [], coupons: [], taxLines: [], discountMinor: 0, discountTaxMinor: 0,
  lines: [{ id: 'line_1', clientLineId: order.lines[0].id, name: 'Blue shirt', quantity: 1, subtotalMinor: 1200, subtotalTaxMinor: 0,
    totalMinor: 1200, taxMinor: 0, soldTotalMinor: 1200, soldTaxMinor: 0 }],
  taxMinor: 0, totalMinor: 1200, payments: [{ id: 'pay_1', method: 'pp_system_default', amountMinor: 1200 }], refunds: [],
};
// Two units of one line, paid 24.00.
const twoUnits: StoreOrder = { ...storeOrder, totalMinor: 2400, payments: [{ id: 'pay_1', method: 'pp_system_default', amountMinor: 2400 }],
  lines: [{ ...storeOrder.lines[0], quantity: 2, subtotalMinor: 2400, totalMinor: 2400, soldTotalMinor: 2400 }] };
// 3 × 0.99 ex 19%, each 1.18 gross, paid 3.53: the order's tax rounds down a cent, so refunding every line takes −0.01.
const centLine = (id: string): StoreOrderLine => ({ id, clientLineId: `client-${id}`, name: `Item ${id}`, quantity: 1, subtotalMinor: 99,
  subtotalTaxMinor: 19, totalMinor: 99, taxMinor: 19, soldTotalMinor: 99, soldTaxMinor: 19 });
const threeCents: StoreOrder = { ...storeOrder, totalMinor: 353, taxMinor: 56, payments: [{ id: 'pay_1', method: 'pp_system_default', amountMinor: 353 }],
  lines: [centLine('a'), centLine('b'), centLine('c')] };
// Two units of one line at 6.00, paid 12.00.
const twoHalves: StoreOrder = { ...storeOrder, lines: [{ ...storeOrder.lines[0], quantity: 2 }] };
// The real id schemes: a store refund carries Medusa's refund id, an applied result the plugin's own `<tally refund id>:<n>`.
const unitRefund = (id: string, amountMinor = 1200, quantity = 1): StoreOrderRefund => ({ id, amountMinor,
  lines: [{ orderLineId: 'line_1', quantity, netMinor: amountMinor, taxMinor: 0 }] });
// An applied record of this till, written straight into pos_refunds.
const record = async (id: string, totalMinor: number, lines: OrderRefundEnvelope['payload']['lines'], createdAt = '2026-11-26T10:00:00.000Z',
  { cashRoundingMinor, withResult = true }: { cashRoundingMinor?: number; withResult?: boolean } = {}) => {
  const payload = { clientRefundId: id, orderId: 'order_1', lines, shippingMinor: 0, adjustmentMinor: lines.length ? 0 : totalMinor, totalMinor,
    destination: 'cash', reason: 'Damaged', registerId: 'register-1', sessionId: 'session-1', createdAt,
    ...(cashRoundingMinor === undefined ? {} : { cashRoundingMinor }) } as OrderRefundEnvelope['payload'];
  await refunds.insert({ id, commandId: `cmd-${id}`, orderId: 'order_1', sessionId: 'session-1', registerId: 'register-1',
    envelope: { id: `cmd-${id}`, type: 'order.refund', version: 1, attempt: 1, deviceId: 'device-1', createdAt, payload } as OrderRefundEnvelope,
    status: 'applied', ...(withResult ? { result: { totalMinor, byMethod: { cash: totalMinor },
      refunds: [{ id: `tref_${id}:0`, paymentId: 'pay_1', totalMinor, state: 'succeeded' }] } } : {}),
    createdAt, updatedAt: createdAt });
};
const applied = (batch: OrderRefundEnvelope[], refundId = 'tref_1:0'): TransportOutcome => {
  const totalMinor = batch[0].payload.totalMinor;
  return { kind: 'results', results: [{ id: batch[0].id, status: 'applied',
    refund: { totalMinor, byMethod: { cash: totalMinor }, refunds: [{ id: refundId, paymentId: 'pay_1', totalMinor, state: 'succeeded' }] } }] };
};
const rejected = (code: string, released?: true) => (batch: OrderRefundEnvelope[]): TransportOutcome => ({ kind: 'results',
  results: [{ id: batch[0].id, status: 'rejected', ...(released && { released }), error: { code, message: `The store refused: ${code}` } }] });
const sheet = ({ open = true, store = storeOrder, local = order, details }: { open?: boolean; store?: StoreOrder; local?: PosOrder; details?: 'loading' | 'failed' } = {}) => <>
  <OrderDetailSheet order={open ? local : null} onClose={vi.fn()} formatDate={(iso) => iso.slice(0, 10)}
    onRetry={vi.fn()} onFlush={vi.fn()} storeOrder={store} refunds={refunds} refundDetails={details} /><PortalHost /></>;
function RereadSheet({ listed, appliedCount = 0 }: { listed: StoreOrder; appliedCount?: number }) {
  const store = useStoreOrderWithRefundLines(sessionState.session!, listed, appliedCount).order;
  return store && sheet({ store });
}
const money = (amount: number) => formatMoney({ amount, currency: 'EUR' });
const sent = (call = 0) => send.mock.calls[call][0][0];

// Drives the form by test id: a line's quantity is a box that opens a keypad with + and Done.
const modal = async () => within(await screen.findByTestId('refund-modal'));
const openModal = async () => { fireEvent.click(await screen.findByTestId('order-detail-refund')); return modal(); };
const plus = (form: Awaited<ReturnType<typeof modal>>, lineId: string, times = 1) => {
  fireEvent.click(within(form.getByTestId(`refund-qty-${lineId}`)).getByRole('button'));
  for (let press = 0; press < times; press++) fireEvent.click(screen.getByTestId('count-popover-step-up'));
  fireEvent.click(screen.getByTestId('count-popover-done'));
};
const reason = (form: Awaited<ReturnType<typeof modal>>, value = ' Damaged ') => fireEvent.change(form.getByTestId('refund-reason'), { target: { value } });
const submit = async (form: Awaited<ReturnType<typeof modal>>) => {
  await waitFor(() => expect(form.getByTestId('refund-submit').getAttribute('aria-disabled')).not.toBe('true'));
  fireEvent.click(form.getByTestId('refund-submit'));
  const confirm = await screen.findByTestId('refund-confirm');
  passConfirmGuard();
  fireEvent.click(confirm);
};
const parked = (reason: string, message: string) => async (batch: OrderRefundEnvelope[]): Promise<TransportOutcome> => ({
  kind: 'retry', reason: `needs_admin:${reason}`, needsAdmin: { id: batch[0].id, reason, message },
});

beforeEach(async () => {
  sessionState.session = { baseUrl: 'https://store.test', email: 'admin@store.test', token: 't', capabilities: REFUND_ON };
  vi.mocked(useRegister).mockReturnValue({ ...openRegisterFixture(), commandTransport: () => ({ send }) });
  send.mockReset();
  db = await createRxDatabase({ name: `refunds${randomToken(8)}`, multiInstance: false, storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }) });
  refunds = await addPosRefundCollection(db);
});
afterEach(async () => { cleanup(); await db.remove(); vi.clearAllMocks(); });

it('restarts the refund toast timeout, dismisses the text, and clears the timer on unmount', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const { result, unmount } = renderHook(useRefundProcessedToast);
    const timers = vi.getTimerCount();
    act(() => result.current.show('First refund'));
    act(() => { vi.advanceTimersByTime(1); });
    act(() => result.current.show('Second refund'));
    act(() => { vi.advanceTimersByTime(REFUND_PROCESSED_TOAST_MS - 1); });
    expect(result.current.text).toBe('Second refund');
    act(() => { vi.advanceTimersByTime(1); });
    expect(result.current.text).toBeNull();
    act(() => result.current.show('Third refund'));
    unmount();
    expect(vi.getTimerCount()).toBe(timers);
  } finally { vi.useRealTimers(); }
});

it('shows the message of a refund that was not sent because of another refund', () => {
  expect(outcomeMessage({ kind: 'refunded_since', message: 'This refund was not sent.' })).toBe('This refund was not sent.');
});

const OPEN_CHANGE = 'Order (order_1) already has an existing active order change';
it.each([
  { name: 'an open order change in Medusa Admin', code: 'platform_error', data: { platformCode: 'invalid_data', platformMessage: OPEN_CHANGE },
    shown: 'This order is being changed in Medusa Admin. Finish or cancel that there, then refund it here.' },
  { name: 'another platform error, without its type', code: 'platform_error',
    data: { platformCode: 'not_allowed', platformMessage: 'Cannot begin return' }, shown: 'Cannot begin return' },
  { name: 'a platform error without data', code: 'platform_error', data: undefined, shown: 'type: text' },
  { name: 'a platform message that is no string', code: 'platform_error', data: { platformMessage: 7 }, shown: 'type: text' },
  { name: 'an empty platform message', code: 'platform_error', data: { platformMessage: '' }, shown: 'type: text' },
  { name: 'another code with a platform message', code: 'internal_error', data: { platformMessage: OPEN_CHANGE }, shown: 'type: text' },
])('words a rejected refund: $name', ({ code, data, shown }) => {
  expect(outcomeMessage({ kind: 'rejected', error: { code, message: 'type: text', ...(data && { data }) } })).toBe(shown);
});

describe('Refund tax by rate (X3, ADR-097)', () => {
  const vat = { label: 'VAT', code: 'vat', ratePpm: 190000, amountMinor: 56 };
  const single: StoreOrder = { ...threeCents, taxLines: [vat] };
  const singleUnitTax = { taxMinor: 19, rates: [{ code: 'vat', ratePpm: 190000, netMinor: 99, taxMinor: 19 }] };
  const mixed: StoreOrder = { ...single, taxMinor: 45, totalMinor: 342,
    payments: [{ ...single.payments[0], amountMinor: 342 }],
    lines: [centLine('a'), centLine('b'), { ...centLine('c'), taxMinor: 7, subtotalTaxMinor: 7, soldTaxMinor: 7 }],
    taxLines: [{ ...vat, amountMinor: 38 }, { label: 'Reduced', code: 'reduced', ratePpm: 70000, amountMinor: 7 }] };
  const vatLine = { code: 'vat', ratePpm: 190000, amountMinor: 19 };
  const reducedLine = { code: 'reduced', ratePpm: 70000, amountMinor: 7 };
  const mixedRows: StoreOrder = { ...mixed, lines: mixed.lines.map(line => ({ ...line, taxLines: [line.id === 'c' ? reducedLine : vatLine] })) };
  const shipped: StoreOrder = { ...single, taxMinor: 75, totalMinor: 472,
    payments: [{ ...single.payments[0], amountMinor: 472 }], taxLines: [{ ...vat, amountMinor: 75 }],
    shipping: [{ name: 'Delivery', totalMinor: 100, taxMinor: 19 }] };
  const mixedShipped: StoreOrder = { ...mixedRows, totalMinor: 461, taxMinor: 64,
    payments: [{ ...mixedRows.payments[0], amountMinor: 461 }], taxLines: [{ ...vat, amountMinor: 57 }, { label: 'Reduced', ...reducedLine }],
    shipping: [{ name: 'Delivery', totalMinor: 100, taxMinor: 19, taxLines: [vatLine] }] };
  const reducedRate = { code: 'reduced', ratePpm: 70000, netMinor: 99, taxMinor: 7 };

  beforeEach(() => { send.mockImplementation(async (batch) => applied(batch)); });

  it.each([
    { name: 'T1: cash assigns net 99 and tax 19 to VAT', store: single, local: order, destination: 'cash', tax: singleUnitTax },
    { name: 'T2: card assigns net 99 and tax 19 to VAT', store: single, local: cardSale, destination: 'original_method', tax: singleUnitTax },
    { name: 'T3: two rates leave tax 19 unassigned', store: mixed, local: order, destination: 'cash', tax: { taxMinor: 19 } },
    { name: 'T3b: two rates with line rows assign net 99 and tax 19 to VAT', store: mixedRows, local: order, destination: 'cash', tax: singleUnitTax },
    { name: 'T3c: the reduced-rate line assigns net 99 and tax 7 to Reduced', store: mixedRows, local: order,
      lines: ['c'], destination: 'cash', tax: { taxMinor: 7, rates: [reducedRate] } },
    { name: 'T3d: one line at each rate gives one row per rate', store: mixedRows, local: order,
      lines: ['a', 'c'], destination: 'cash', tax: { taxMinor: 26, rates: [...singleUnitTax.rates, reducedRate] } },
    { name: 'T4: all shipping adds net 100 and tax 19 to the item, giving net 199 and tax 38', store: shipped, local: order,
      destination: 'cash', tax: { taxMinor: 38, rates: [{ code: 'vat', ratePpm: 190000, netMinor: 199, taxMinor: 38 }] } },
    { name: 'T7: no order rate rows leave tax 19 unassigned', store: threeCents, local: order, destination: 'cash', tax: { taxMinor: 19 } },
    { name: 'T10: two rates plus all shipping add net 100 and tax 19 to VAT', store: mixedShipped, local: order,
      destination: 'cash', tax: { taxMinor: 38, rates: [{ code: 'vat', ratePpm: 190000, netMinor: 199, taxMinor: 38 }] } },
  ])('$name', async ({ store, local, destination, tax, lines = ['a'] }) => {
    render(sheet({ store, local }));
    const form = await openModal();
    for (const id of lines) plus(form, id);
    if (store === shipped || store === mixedShipped) fireEvent.change(form.getByTestId('refund-shipping'), { target: { value: '1.19' } });
    reason(form);
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent().payload.destination).toBe(destination);
    expect(sent().payload).not.toHaveProperty('tax');
    const record = (await refunds.findOne(sent().payload.clientRefundId).exec())!.toJSON();
    expect(record.tax).toStrictEqual(tax);
    if (!('rates' in tax)) expect(record.tax?.rates).toBeUndefined();
  });

  it.each([
    { name: 'T5: emptying the own payment takes the −1 remainder and omits tax', empty: true, totalMinor: 353, tax: undefined },
    { name: 'T6: a partial own-payment refund assigns net 99 and tax 19 to VAT', empty: false, totalMinor: 118, tax: singleUnitTax },
  ])('$name', async ({ empty, totalMinor, tax }) => {
    sessionState.session!.capabilities = { orderRefund: 2, pluginContract: 20 } as ServerCapabilities;
    const { clientOrderId: _till, ...sale } = single;
    const web: StoreOrder = { ...sale, lines: sale.lines.map(({ clientLineId: _line, ...line }) => line),
      payments: [{ id: 'pay_1', method: 'pp_stripe', amountMinor: 353 }] };
    render(<><StoreOrderDetailSheet order={web} refundOrder={web} refunds={refunds} onClose={vi.fn()} formatDate={(iso) => iso.slice(0, 10)} /><PortalHost /></>);
    const form = await openModal();
    expect(form.getByTestId('refund-destination-only')).toBeTruthy();
    for (const id of empty ? ['a', 'b', 'c'] : ['a']) plus(form, id);
    if (empty) expect(form.getByTestId('refund-remainder').textContent).toBe(money(-1));
    reason(form);
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent().payload).toMatchObject({ destination: 'original_method', totalMinor });
    expect(sent().payload).not.toHaveProperty('tax');
    const record = (await refunds.findOne(sent().payload.clientRefundId).exec())!.toJSON();
    expect(record.tax).toStrictEqual(tax);
  });

  it.each([1, 2])('T8: v%i emptying till refund with a remainder omits tax', async (version) => {
    sessionState.session = { ...sessionState.session!, capabilities: { ...REFUND_ON, orderRefund: version, pluginContract: 10 } };
    render(sheet({ store: single, local: order }));
    const form = await openModal();
    for (const id of ['a', 'b', 'c']) plus(form, id);
    reason(form);
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent()).toMatchObject({ version, payload: { destination: 'cash' } });
    expect(sent().payload).not.toHaveProperty('tax');
    const record = (await refunds.findOne(sent().payload.clientRefundId).exec())!.toJSON();
    expect(record.tax).toBeUndefined();
  });

  it('T9: refunding two of three till lines keeps net 198 and tax 38 at the VAT rate', async () => {
    render(sheet({ store: single, local: order }));
    const form = await openModal();
    for (const id of ['a', 'b']) plus(form, id);
    reason(form);
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent().payload.destination).toBe('cash');
    expect(sent().payload).not.toHaveProperty('tax');
    const record = (await refunds.findOne(sent().payload.clientRefundId).exec())!.toJSON();
    expect(record.tax).toStrictEqual({ taxMinor: 38, rates: [{ code: 'vat', ratePpm: 190000, netMinor: 198, taxMinor: 38 }] });
  });
});

/** The words for the store's 409 `in_progress` (#2016). */
const STILL_WORKING = "The store is still working on this refund. Wait two minutes, then retry here. If this message stays, ask a manager to sign in on this till and retry it here. Don't refund the customer another way meanwhile.";

describe('Refund in the Orders sheet (#569)', () => {
  it.each([
    { version: 2, minor: 2, partial: false, exact: 248, total: 250 },
    { version: 2, minor: -2, partial: false, exact: 252, total: 250 },
    { version: 2, minor: 2, partial: true, exact: 248, total: 124 },
  ])('v$version, sale rounding $minor, partial=$partial: sends $total', async ({ version, minor, partial, exact, total }) => {
    sessionState.session = { ...sessionState.session!, capabilities: { ...REFUND_ON, orderRefund: version, pluginContract: 10 } };
    send.mockImplementation(async (batch) => applied(batch));
    const lines = ['a', 'b'].map((id) => ({ ...storeOrder.lines[0], id, clientLineId: `client-${id}`,
      totalMinor: exact / 2, subtotalMinor: exact / 2, soldTotalMinor: exact / 2 }));
    const store = { ...storeOrder, lines, totalMinor: exact, payments: [{ ...storeOrder.payments[0], amountMinor: exact }] };
    const local = { ...order, payments: [{ ...order.payments[0], amountMinor: exact + minor }], cashRoundings: [{ paymentId: order.payments[0].id, minor }] };
    render(sheet({ store, local }));
    const form = await openModal();
    plus(form, 'a');
    if (!partial) plus(form, 'b');
    reason(form);
    expect(form.getByTestId('refund-total').textContent).toBe(money(total));
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent()).toMatchObject({ version: 2, payload: { totalMinor: total, adjustmentMinor: 0, destination: 'cash' } });
    // Row 8: Net Payment is the exact capture less the refund on the exact basis (as sent, less its own rounding).
    await waitFor(() => expect(screen.getByTestId('order-detail-net-payment').textContent).toBe(money(exact - (partial ? total : total - minor))));
    const status = screen.getByTestId('order-detail-status').textContent;
    if (partial) expect(status).toBe('Partially refunded');
    else expect(status).not.toBe('Partially refunded');
    if (partial) expect(sent().payload).not.toHaveProperty('cashRoundingMinor');
    else expect(sent().payload.cashRoundingMinor).toBe(minor);
  });

  it.each([[1, -1, 353], [2, 1, 355]])('v%i shows a combined share of %i and sends %i without changing goodwill', async (version, share, total) => {
    sessionState.session = { ...sessionState.session!, capabilities: { ...REFUND_ON, orderRefund: version, pluginContract: 10 } };
    send.mockImplementation(async (batch) => applied(batch));
    render(sheet({ store: threeCents, local: { ...order, cashRoundings: [{ paymentId: order.payments[0].id, minor: 2 }] } }));
    const form = await openModal();
    for (const id of ['a', 'b', 'c']) plus(form, id);
    reason(form);
    expect(form.getByTestId('refund-rounding').textContent).toBe(money(share));
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent()).toMatchObject({ version, payload: { totalMinor: total, adjustmentMinor: 0, destination: 'cash' } });
    if (version === 1) expect(sent().payload).not.toHaveProperty('cashRoundingMinor');
    else expect(sent().payload.cashRoundingMinor).toBe(2);
  });

  it('C1: Refund requires orderRefund and contract 7', async () => {
    for (const capabilities of [{}, { orderRefund: 1, pluginContract: 5 }, { orderRefund: 1, pluginContract: 6 }, { ...REFUND_ON, orderRefund: 0 }] as ServerCapabilities[]) {
      sessionState.session = { ...sessionState.session!, capabilities };
      const view = render(sheet());
      await screen.findByTestId('order-detail');
      expect(screen.queryByTestId('order-detail-refund')).toBeNull();
      expect(screen.getByTestId('order-detail-paid-in-full')).toBeTruthy();
      view.unmount();
    }
    sessionState.session = { ...sessionState.session!, capabilities: REFUND_ON };
    render(sheet());
    expect(await screen.findByTestId('order-detail-refund')).toBeTruthy();
    // Row 1: with no refunds the sheet shows no Net Payment, Refund row or Refunds section.
    expect(screen.queryByTestId('order-detail-net-payment')).toBeNull();
    expect(screen.queryByTestId('order-detail-net-payment-refund')).toBeNull();
    expect(screen.queryByTestId('order-detail-refunded')).toBeNull();
    expect(screen.queryByTestId('order-refunds')).toBeNull();
  });

  it('is as wide as the refund panel (v2 w-160)', async () => {
    render(sheet());
    expect(classes(await screen.findByTestId('order-detail-sheet'))).toEqual(expect.arrayContaining(['right-0', 'w-full', 'max-w-[640px]']));
  });

  it('opens the refund form in a full-height right-hand panel with the order reference', async () => {
    render(sheet());
    const form = await openModal();
    expect(classes(screen.getByTestId('refund-modal'))).toEqual(expect.arrayContaining(['right-0', 'h-full', 'max-w-[640px]']));
    expect(form.getByText('Refund Order #1001')).toBeTruthy();
    // The rule above Cancel and Refund reaches both edges of the 24 px padded panel.
    expect(classes(form.getByTestId('refund-cancel').parentElement!)).toEqual(expect.arrayContaining(['-mx-6', 'border-t', 'px-6']));
  });

  it('holds confirmation while the store is offline and keeps the entries when it syncs', async () => {
    const snapshot: CatalogueSnapshot = { owner: 'sale', baseUrl: sessionState.session!.baseUrl, products: [],
      traits: medusaProductTraits, currency: 'EUR', status: 'ready', pullState: 'offline' };
    send.mockImplementation(async (batch) => applied(batch));
    render(sheet({ store: twoUnits }));
    const form = await openModal();
    plus(form, 'line_1');
    reason(form, 'Damaged');
    fireEvent.click(form.getByTestId('refund-submit'));
    await screen.findByTestId('refund-confirm');
    try {
      act(() => publishCatalogue(snapshot));
      expect(form.getByTestId('refund-offline-reason')).toBeTruthy();
      expect(form.getByTestId('refund-submit').getAttribute('aria-disabled')).toBe('true');
      expect(screen.getByTestId('refund-confirm').getAttribute('aria-disabled')).toBe('true');

      act(() => publishCatalogue({ ...snapshot, pullState: 'synced' }));
      expect(form.queryByTestId('refund-offline-reason')).toBeNull();
      expect((form.getByTestId('refund-reason') as HTMLTextAreaElement).value).toBe('Damaged');
      expect(screen.getByTestId('refund-confirm').getAttribute('aria-disabled')).not.toBe('true');
      passConfirmGuard();
      fireEvent.click(screen.getByTestId('refund-confirm'));
      await waitFor(() => expect(screen.queryByTestId('refund-modal')).toBeNull());
      expect(sent().payload).toMatchObject({ reason: 'Damaged', lines: [{ quantity: 1 }] });
    } finally { act(() => withdrawCatalogue(snapshot.owner)); }
  });

  it('allows a refund while another store is offline', async () => {
    try {
      publishCatalogue({ owner: 'sale', baseUrl: 'https://other.test', products: [], traits: medusaProductTraits,
        currency: 'EUR', status: 'ready', pullState: 'offline' });
      render(sheet({ store: twoUnits }));
      const form = await openModal();
      plus(form, 'line_1');
      reason(form);
      expect(form.queryByTestId('refund-offline-reason')).toBeNull();
      expect(form.getByTestId('refund-submit').getAttribute('aria-disabled')).not.toBe('true');
    } finally { act(() => withdrawCatalogue('sale')); }
  });

  it.each(['refund-cancel', 'refund-modal-dismiss'])('%s closes the idle refund panel', async (button) => {
    render(sheet());
    const form = await openModal();
    fireEvent.click(form.getByTestId(button));
    await waitFor(() => expect(screen.queryByTestId('refund-modal')).toBeNull());
  });

  it('stays open on the X and Escape while the refund is being sent', async () => {
    let answer = () => {};
    send.mockImplementation((batch) => new Promise((resolve) => { answer = () => resolve(applied(batch)); }));
    render(sheet({ store: twoUnits }));
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    fireEvent.click(form.getByTestId('refund-modal-dismiss'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByTestId('refund-modal')).toBeTruthy();
    await act(async () => answer());
    await waitFor(() => expect(screen.queryByTestId('refund-modal')).toBeNull());
  });

  describe("the browser's Back", () => {
    const back = () => act(() => new Promise<void>((resolve) => {
      window.addEventListener('popstate', () => resolve(), { once: true, capture: true });
      window.history.back();
    }));
    beforeEach(() => window.history.pushState({ id: 'orders' }, '', '/orders?saleId=1'));
    afterEach(() => window.history.replaceState(null, '', '/'));

    it('closes the form and leaves the order and its refunds as they were', async () => {
      render(sheet({ store: { ...twoUnits, refunds: [unitRefund('ref_1')] } }));
      const form = await openModal();
      const before = screen.getByTestId('order-refunds').textContent;
      plus(form, 'line_1');
      await back();
      await waitFor(() => expect(screen.queryByTestId('refund-modal')).toBeNull());
      expect(screen.getByTestId('order-detail-sheet')).toBeTruthy();
      expect(screen.getByTestId('order-refunds').textContent).toBe(before);
      expect(send).not.toHaveBeenCalled();
      expect(await refunds.count().exec()).toBe(0);
    });

    it('leaves the form open while the refund is being sent, which is sent once', async () => {
      let answer = () => {};
      send.mockImplementation((batch) => new Promise((resolve) => { answer = () => resolve(applied(batch)); }));
      render(sheet({ store: twoUnits }));
      const form = await openModal();
      plus(form, 'line_1');
      reason(form);
      await submit(form);
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      await back();
      expect(screen.getByTestId('refund-modal')).toBeTruthy();
      await act(async () => answer());
      await waitFor(() => expect(screen.queryByTestId('refund-modal')).toBeNull());
      expect(send).toHaveBeenCalledTimes(1);
    });
  });

  it('C2: one unit of a two-unit line sends quantity 1 at its price, to cash, with the trimmed reason, and closes on applied', async () => {
    send.mockImplementation(async (batch) => applied(batch));
    render(sheet({ store: twoUnits }));
    const form = await openModal();
    expect(form.getByTestId('refund-remaining-line_1').textContent).toBe('2');
    expect(form.queryByTestId('refund-destination-original_method')).toBeNull();
    plus(form, 'line_1');
    reason(form);
    expect(form.getByTestId('refund-total').textContent).toBe(money(1200));
    await submit(form);
    await waitFor(() => expect(screen.queryByTestId('refund-modal')).toBeNull());
    expect((await screen.findByTestId('order-refund-processed-toast')).textContent).toBe(`Refund of ${money(1200)} processed`);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sent()).toMatchObject({ type: 'order.refund', version: 1, attempt: 1, payload: { orderId: 'order_1', clientOrderId: order.id,
      lines: [{ orderLineId: 'line_1', quantity: 1, restock: true }], shippingMinor: 0, adjustmentMinor: 0, totalMinor: 1200,
      destination: 'cash', reason: 'Damaged', registerId: 'register-1', sessionId: 'session-1' } });
    expect(sent().id).not.toBe(sent().payload.clientRefundId);
    expect((await refunds.findOne(sent().payload.clientRefundId).exec())?.status).toBe('applied');
  });

  it('shows the unit price as the order was priced, and sends the same refund either way', async () => {
    send.mockImplementation(async (batch) => applied(batch));
    const taxed = (pricesIncludeTax: boolean): StoreOrder => ({ ...twoUnits, pricesIncludeTax, taxMinor: 380, totalMinor: 2380,
      payments: [{ id: 'pay_1', method: 'pp_system_default', amountMinor: 2380 }],
      lines: [{ ...twoUnits.lines[0], subtotalMinor: 2000, subtotalTaxMinor: 380, totalMinor: 2000, taxMinor: 380, soldTotalMinor: 2000, soldTaxMinor: 380 }] });
    const payloads = [];
    for (const [pricesIncludeTax, price] of [[false, '10.00'], [true, '11.90']] as const) {
      render(sheet({ store: taxed(pricesIncludeTax) }));
      const form = await openModal();
      expect(form.getByTestId('refund-line-price-line_1').textContent).toBe(price);
      plus(form, 'line_1', 2);
      reason(form);
      expect(form.getByTestId('refund-line-amount-line_1').textContent).toBe('23.80');
      expect(form.getByTestId('refund-total').textContent).toBe(money(2380));
      await submit(form);
      await waitFor(() => expect(screen.queryByTestId('refund-modal')).toBeNull());
      payloads.push(sent(payloads.length).payload);
      cleanup();
      await refunds.find().remove();
    }
    const [excl, incl] = payloads;
    expect(excl).toMatchObject({ lines: [{ orderLineId: 'line_1', quantity: 2, restock: true }], totalMinor: 2380 });
    expect([excl.lines, excl.totalMinor]).toEqual([incl.lines, incl.totalMinor]);
  });

  it('C3: 3 × 0.99 ex 19% paid 3.53, every line refunded: Rounding −0.01, total 3.53; the envelope sends 353 with adjustment 0', async () => {
    send.mockImplementation(async (batch) => applied(batch));
    render(sheet({ store: threeCents }));
    const form = await openModal();
    for (const id of ['a', 'b', 'c']) plus(form, id);
    reason(form);
    expect(form.getByTestId('refund-rounding').textContent).toBe(money(-1));
    expect(form.getByTestId('refund-total').textContent).toBe(money(353));
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent().payload).toMatchObject({ totalMinor: 353, adjustmentMinor: 0, shippingMinor: 0, destination: 'cash',
      lines: ['a', 'b', 'c'].map((orderLineId) => ({ orderLineId, quantity: 1, restock: true })) });
  });

  it('C4: a double press of Process Refund sends one envelope', async () => {
    let answer!: () => void;
    send.mockImplementation((batch) => new Promise((resolve) => { answer = () => resolve(applied(batch)); }));
    render(sheet());
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    fireEvent.click(screen.getByTestId('refund-confirm'));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId('refund-confirm'));
    await act(async () => answer());
    await waitFor(() => expect(screen.queryByTestId('refund-modal')).toBeNull());
    expect((await screen.findByTestId('order-detail-refunded')).textContent).toBe(`−${money(1200)}`);
    // Row 6: refunded in full, Net Payment is zero.
    expect(screen.getByTestId('order-detail-net-payment').textContent).toBe(money(0));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('C5: no final answer closes the form and opens the resume dialog on the same envelope, whose Confirm resends it', async () => {
    send.mockResolvedValueOnce({ kind: 'retry', reason: 'network' }).mockImplementationOnce(async (batch) => applied(batch));
    render(sheet({ store: twoUnits }));
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    const dialog = within(await screen.findByTestId('order-refund-dialog'));
    expect(screen.queryByTestId('refund-modal')).toBeNull();
    expect(dialog.getByTestId('order-refund-error').textContent).toContain('did not answer');
    expect(screen.queryByTestId('order-refund-processed-toast')).toBeNull();
    expect(dialog.getByTestId('order-refund-total').textContent).toBe(`Refund ${money(1200)}`);
    expect(dialog.getByTestId('order-refund-confirm').textContent).toBe('Process Refund');
    await waitFor(() => expect(dialog.getByTestId('order-refund-confirm').getAttribute('aria-disabled')).not.toBe('true'));
    fireEvent.click(dialog.getByTestId('order-refund-confirm'));
    await waitFor(() => expect(screen.queryByTestId('order-refund-dialog')).toBeNull());
    expect(send).toHaveBeenCalledTimes(2);
    expect(sent(1).id).toBe(sent(0).id);
    expect(sent(1)).toEqual(sent(0));
    expect((await screen.findByTestId('order-refund-processed-toast')).textContent).toBe(`Refund of ${money(sent(1).payload.totalMinor)} processed`);
    expect(await refunds.count().exec()).toBe(1);
  });

  it('C5a: a store still working on the refund says so on the first send and on each resend of the same command (#2016)', async () => {
    send.mockResolvedValueOnce({ kind: 'retry', reason: 'status_409' }).mockResolvedValueOnce({ kind: 'retry', reason: 'status_409' })
      .mockImplementationOnce(async (batch) => applied(batch));
    render(sheet({ store: twoUnits }));
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    const dialog = within(await screen.findByTestId('order-refund-dialog'));
    const enabled = () => waitFor(() => expect(dialog.getByTestId('order-refund-confirm').getAttribute('aria-disabled')).not.toBe('true'));
    expect(screen.queryByTestId('refund-modal')).toBeNull();
    expect(dialog.getByTestId('order-refund-error').textContent).toBe(STILL_WORKING);
    await enabled();
    fireEvent.click(dialog.getByTestId('order-refund-confirm'));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect((await dialog.findByTestId('order-refund-error')).textContent).toBe(STILL_WORKING);
    await enabled();
    fireEvent.click(dialog.getByTestId('order-refund-confirm'));
    await waitFor(() => expect(screen.queryByTestId('order-refund-dialog')).toBeNull());
    expect(send).toHaveBeenCalledTimes(3);
    expect(sent(1).id).toBe(sent(0).id);
    expect(sent(2).id).toBe(sent(0).id);
  });

  it('C5b: a rejected resume shows the store message without another Confirm', async () => {
    send.mockResolvedValueOnce({ kind: 'retry', reason: 'network' }).mockImplementationOnce(async (batch) => rejected('amount_mismatch')(batch));
    render(sheet({ store: twoUnits }));
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    fireEvent.click(await screen.findByTestId('order-refund-confirm'));
    expect((await screen.findByTestId('refund-needs-admin-line')).textContent).toBe(refundNeedsAdminLine('resend_rejected'));
    expect(screen.getByTestId('refund-needs-admin-message').textContent).toBe('The store refused: amount_mismatch');
    expect(screen.queryByTestId('order-refund-confirm')).toBeNull();
    expect(send).toHaveBeenCalledTimes(2);
    expect(sent(1)).toEqual(sent(0));
    expect(await refunds.findOne(sent().payload.clientRefundId).exec()).toMatchObject({ status: 'pending', error: { code: 'needs_admin' } });
  });

  it('C5c: a released rejection on resume shows the store error and ends the refund', async () => {
    send.mockResolvedValueOnce({ kind: 'retry', reason: 'network' }).mockImplementationOnce(async (batch) => rejected('amount_mismatch', true)(batch));
    render(sheet({ store: twoUnits }));
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    fireEvent.click(await screen.findByTestId('order-refund-confirm'));
    await waitFor(() => expect(screen.getByTestId('order-refund-error').textContent).toBe('The store refused: amount_mismatch'));
    expect(screen.queryByTestId('order-refund-confirm')).toBeNull();
    expect(send).toHaveBeenCalledTimes(2);
    expect(sent(1)).toEqual(sent(0));
    expect((await refunds.findOne(sent().payload.clientRefundId).exec())?.status).toBe('rejected');
  });

  it("C6: a rejection shows the store's message; the next confirm sends a new command id, the same refund id and the form's values", async () => {
    send.mockImplementationOnce(async (batch) => rejected('amount_mismatch')(batch)).mockImplementationOnce(async (batch) => applied(batch));
    render(sheet({ store: twoUnits }));
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    expect((await form.findByTestId('refund-error')).textContent).toBe('The store refused: amount_mismatch');
    expect(screen.queryByTestId('order-refund-processed-toast')).toBeNull();
    expect(screen.getByTestId('refund-modal')).toBeTruthy();
    plus(form, 'line_1');
    reason(form, 'Both damaged');
    await submit(form);
    await waitFor(() => expect(screen.queryByTestId('refund-modal')).toBeNull());
    expect(send).toHaveBeenCalledTimes(2);
    expect(sent(1).id).not.toBe(sent(0).id);
    expect(sent(1).payload.clientRefundId).toBe(sent(0).payload.clientRefundId);
    expect(sent(1).payload).toMatchObject({ lines: [{ orderLineId: 'line_1', quantity: 2, restock: true }], totalMinor: 2400,
      adjustmentMinor: 0, shippingMinor: 0, destination: 'cash', reason: 'Both damaged' });
    const records = (await refunds.find().exec()).map((doc) => doc.toJSON());
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ id: sent(0).payload.clientRefundId, commandId: sent(1).id, status: 'applied' });
  });

  it('C6b: an order change open in Medusa Admin is named in the form, which keeps its entries; a second press sends the refund again', async () => {
    send.mockImplementationOnce(async (batch) => ({ kind: 'results', results: [{ id: batch[0].id, status: 'rejected', error: {
      code: 'platform_error', message: `invalid_data: ${OPEN_CHANGE}`, data: { platformCode: 'invalid_data', platformMessage: OPEN_CHANGE },
    } }] })).mockImplementationOnce(async (batch) => applied(batch));
    render(sheet({ store: twoUnits }));
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    expect((await form.findByTestId('refund-error')).textContent).toBe(ORDER_BEING_CHANGED);
    expect(form.getByTestId('refund-total').textContent).toBe(money(1200));
    expect((form.getByTestId('refund-reason') as HTMLTextAreaElement).value).toBe(' Damaged ');
    await submit(form);
    await waitFor(() => expect(screen.queryByTestId('refund-modal')).toBeNull());
    expect(send).toHaveBeenCalledTimes(2);
    const { createdAt: _first, ...first } = sent(0).payload;
    const { createdAt: _second, ...second } = sent(1).payload;
    expect(second).toEqual(first);
    expect(sent(1).id).not.toBe(sent(0).id);
  });

  it('C7: an earlier refund with lines on the store copy shows the remaining quantity and Previously Refunded', async () => {
    send.mockImplementation(async (batch) => applied(batch, 'tref_2:0'));
    render(sheet({ store: { ...twoUnits, refunds: [unitRefund('refund_01')] } }));
    expect((await screen.findByTestId('order-detail-refunded')).textContent).toBe(`−${money(1200)}`);
    const form = await openModal();
    expect(form.getByTestId('refund-remaining-line_1').textContent).toBe('1');
    expect(form.getByTestId('refund-previously-refunded').textContent).toBe(money(-1200));
    plus(form, 'line_1', 2);
    reason(form);
    expect(form.getByTestId('refund-total').textContent).toBe(money(1200));
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent().payload).toMatchObject({ lines: [{ orderLineId: 'line_1', quantity: 1, restock: true }], totalMinor: 1200, adjustmentMinor: 0 });
  });

  it('C7b: Net Payment counts only captured legs and subtracts a partial refund; the section shows its lines', async () => {
    const failed = { ...order.payments[0], id: 'pay_failed', method: 'external', methodId: 'pp_card', amountMinor: 500, status: 'failed' } as PosOrder['payments'][number];
    const local: PosOrder = { ...order, payments: [{ ...order.payments[0], amountMinor: 2400 }, failed] };
    render(sheet({ store: { ...twoUnits, refunds: [unitRefund('refund_01')] }, local }));
    expect((await screen.findByTestId('order-detail-refunded')).textContent).toBe(`−${money(1200)}`);
    const deduction = screen.getByTestId('order-detail-net-payment-refund').textContent;
    expect(deduction).toBe(`−${money(1200)}`);
    expect(deduction).toBe(screen.getByTestId('order-detail-refunded').textContent);
    expect(screen.queryByTestId('order-detail-paid-in-full')).toBeNull();
    expect(screen.getByTestId('order-detail-net-payment').textContent).toBe(money(1200));
    expect(screen.getByTestId('order-refunds-summary').textContent).toBe(`1 refund · −${money(1200)}`);
    expect(screen.getByTestId('order-refunds-card-0-line-0').textContent).toBe(`Blue shirt−1${money(0)}−${money(1200)}`);
  });

  it('C8: a local applied refund not yet on the store copy withholds Refund and counts in Refunded until the copy carries its lines', async () => {
    send.mockImplementation(async (batch) => applied(batch, 'tref_1:0'));
    const view = render(sheet({ store: twoHalves }));
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    expect(form.getByTestId('refund-total').textContent).toBe(money(600));
    await submit(form);
    await waitFor(() => expect(screen.queryByTestId('refund-modal')).toBeNull());
    expect((await screen.findByTestId('order-detail-refunded')).textContent).toBe(`−${money(600)}`);
    expect(screen.queryByTestId('order-detail-paid-in-full')).toBeNull();
    expect(screen.queryByTestId('order-detail-refund')).toBeNull();
    // A store refund that is not this one leaves the record unlanded: Refunded adds both.
    view.rerender(sheet({ store: { ...twoHalves, refunds: [{ id: 'refund_00', amountMinor: 100, lines: [] }] } }));
    await waitFor(() => expect(screen.getByTestId('order-detail-refunded').textContent).toBe(`−${money(700)}`));
    expect(screen.queryByTestId('order-detail-refund')).toBeNull();
    // The store's refund id is not the result's; its lines match, so the record has landed and is not counted twice.
    view.rerender(sheet({ store: { ...twoHalves, refunds: [unitRefund('refund_01', 600)] } }));
    expect(await screen.findByTestId('order-detail-refund')).toBeTruthy();
    expect(screen.getByTestId('order-detail-refunded').textContent).toBe(`−${money(600)}`);
  });

  it('C8b: a store refund with different lines does not land the record', async () => {
    // The store copy leaves a unit refundable, so only the unlanded record withholds Refund.
    await record('r1', 1200, [{ orderLineId: 'line_1', quantity: 2, restock: true }]);
    render(sheet({ store: { ...twoHalves, refunds: [unitRefund('refund_01', 600)] } }));
    await waitFor(() => expect(screen.getByTestId('order-detail-refunded').textContent).toBe(`−${money(1800)}`));
    expect(screen.queryByTestId('order-detail-refund')).toBeNull();
  });

  it('C8c: two identical applied records need two store refunds; one lands one record', async () => {
    await record('r1', 600, [{ orderLineId: 'line_1', quantity: 1, restock: true }], '2026-11-26T10:00:00.000Z');
    await record('r2', 600, [{ orderLineId: 'line_1', quantity: 1, restock: false }], '2026-11-26T10:05:00.000Z');
    const view = render(sheet({ store: { ...twoHalves, refunds: [unitRefund('refund_01', 600)] } }));
    await waitFor(() => expect(screen.getByTestId('order-detail-refunded').textContent).toBe(`−${money(1200)}`));
    expect(screen.queryByTestId('order-detail-refund')).toBeNull();
    view.rerender(sheet({ store: { ...twoHalves, refunds: [unitRefund('refund_01', 600), unitRefund('refund_02', 600)] } }));
    await waitFor(() => expect(screen.getByTestId('order-detail-refunded').textContent).toBe(`−${money(1200)}`));
    // Both landed; nothing is left to refund, so the form is not offered.
    expect(screen.queryByTestId('order-detail-refund')).toBeNull();
  });

  it('C8d: a record without lines lands on a store refund without lines of the same amount only', async () => {
    await record('r1', 300, []);
    const view = render(sheet({ store: { ...storeOrder, refunds: [{ id: 'refund_01', amountMinor: 400, lines: [] }] } }));
    await waitFor(() => expect(screen.getByTestId('order-detail-refunded').textContent).toBe(`−${money(700)}`));
    expect(screen.queryByTestId('order-detail-refund')).toBeNull();
    view.rerender(sheet({ store: { ...storeOrder, refunds: [{ id: 'refund_01', amountMinor: 300 }] } }));
    await waitFor(() => expect(screen.getByTestId('order-detail-refunded').textContent).toBe(`−${money(300)}`));
    // lines absent leaves the form unable to price (C9); lines [] is known goodwill, so Refund is offered.
    expect(screen.queryByTestId('order-detail-refund')).toBeNull();
    view.rerender(sheet({ store: { ...storeOrder, refunds: [{ id: 'refund_01', amountMinor: 300, lines: [] }] } }));
    expect(await screen.findByTestId('order-detail-refund')).toBeTruthy();
    expect(screen.getByTestId('order-detail-refunded').textContent).toBe(`−${money(300)}`);
  });

  it('C9: an earlier store refund whose lines are unknown offers no Refund', async () => {
    render(sheet({ store: { ...storeOrder, refunds: [{ id: 'r1', amountMinor: 200 }] } }));
    expect((await screen.findByTestId('order-detail-refunded')).textContent).toBe(`−${money(200)}`);
    expect(screen.queryByTestId('order-detail-refund')).toBeNull();
    expect((await screen.findByTestId('order-refund-admin')).textContent).toBe('Refund it in Medusa Admin.');
  });

  it.each<[string, StoreOrderRefund[], ('loading' | 'failed')?]>([
    ['a fully refunded sale', [unitRefund('r1')]], ['an offered refund', []],
    ['refunds being read', [{ id: 'r1', amountMinor: 200 }], 'loading'], ['refunds not read', [{ id: 'r1', amountMinor: 200 }], 'failed'],
  ])('C9b: %s has no Medusa Admin line', async (_name, earlier, details) => {
    render(sheet({ store: { ...storeOrder, refunds: earlier }, details }));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); }); // This till's refund records load.
    expect(!!screen.queryByTestId('order-detail-refund')).toBe(!earlier.length);
    expect(screen.queryByTestId('order-refund-admin')).toBeNull();
  });

  it('C10: earlier goodwill of 2.00 caps the whole line at 10.00; adjustment −2.00 sends 1000 with adjustment −200', async () => {
    send.mockImplementation(async (batch) => applied(batch));
    render(sheet({ store: { ...storeOrder, refunds: [{ id: 'r1', amountMinor: 200, lines: [] }] } }));
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    expect(form.getByTestId('refund-invalid').textContent).toBe(`You can refund at most ${money(1000)}.`);
    expect(form.getByTestId('refund-submit').getAttribute('aria-disabled')).toBe('true');
    fireEvent.change(form.getByTestId('refund-adjustment'), { target: { value: '-2.00' } });
    expect(form.getByTestId('refund-total').textContent).toBe(money(1000));
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent().payload).toMatchObject({ lines: [{ orderLineId: 'line_1', quantity: 1, restock: true }], totalMinor: 1000,
      adjustmentMinor: -200, shippingMinor: 0 });
  });

  it('C11: a card sale refunds to the original method by default; picking cash sends cash', async () => {
    send.mockImplementationOnce(async (batch) => rejected('order_state')(batch)).mockImplementationOnce(async (batch) => applied(batch));
    render(sheet({ local: cardSale }));
    const form = await openModal();
    expect(form.getByTestId('refund-destination-original_method').textContent).toBe('Refund to Card terminal');
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    await form.findByTestId('refund-error');
    expect(sent(0).payload.destination).toBe('original_method');
    fireEvent.click(form.getByTestId('refund-destination-cash'));
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(sent(1).payload.destination).toBe('cash');
  });

  it('C12: the receipt still reprints after a refund', async () => {
    send.mockImplementation(async (batch) => applied(batch));
    const view = render(sheet());
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    await screen.findByTestId('order-detail-refunded');
    fireEvent.click(screen.getByTestId('order-detail-receipt'));
    expect(within(await screen.findByTestId('order-detail-receipt-view')).getByText('Blue shirt')).toBeTruthy();
    // Opened again before the store copy carries it, the sale reads Refunded from this till's record and offers no refund.
    view.rerender(sheet({ open: false }));
    view.rerender(sheet());
    expect((await screen.findByTestId('order-detail-refunded')).textContent).toBe(`−${money(1200)}`);
    expect(screen.queryByTestId('order-detail-refund')).toBeNull();
    // The store copy carries it under Medusa's refund id, not the result's `tref_1:0`: counted once.
    view.rerender(sheet({ store: { ...storeOrder, refunds: [unitRefund('refund_01')] } }));
    await waitFor(() => expect(screen.getByTestId('order-detail-refunded').textContent).toBe(`−${money(1200)}`));
    expect(screen.queryByTestId('order-detail-refund')).toBeNull();
  });

  it('C13: a reason over 500 characters sends nothing', async () => {
    send.mockImplementation(async (batch) => applied(batch));
    render(sheet());
    const form = await openModal();
    expect(form.getByTestId('refund-reason').getAttribute('maxlength')).toBe('500');
    plus(form, 'line_1');
    reason(form, 'x'.repeat(501));
    await submit(form);
    expect(await form.findByTestId('refund-error')).toBeTruthy();
    expect(send).not.toHaveBeenCalled();
    expect(await refunds.count().exec()).toBe(0);
    // 500 is the plugin's limit and goes out.
    reason(form, 'x'.repeat(500));
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent().payload.reason).toHaveLength(500);
  });

  it('C14: with the register not open the form says so and sends nothing', async () => {
    const fixture = openRegisterFixture();
    vi.mocked(useRegister).mockReturnValue({ ...fixture, register: { ...fixture.register, session: null }, commandTransport: () => ({ send }) });
    render(sheet());
    const form = await openModal();
    expect(form.getByTestId('refund-error').textContent).toBe('Open the register to refund');
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    await waitFor(() => expect(form.getByTestId('refund-submit')).toBeTruthy());
    expect(form.getByTestId('refund-error').textContent).toBe('Open the register to refund');
    expect(send).not.toHaveBeenCalled();
    expect(await refunds.count().exec()).toBe(0);
  });
});

describe('Contract 7 refunds in the Orders sheet (#636)', () => {
  const listed: StoreOrder = { ...storeOrder, totalMinor: 80, taxMinor: 13, payments: [{ ...storeOrder.payments[0], amountMinor: 119 }],
    lines: [{ id: 'a', clientLineId: order.lines[0].id, name: 'Blue shirt', quantity: 3, subtotalMinor: 67, subtotalTaxMinor: 13,
      totalMinor: 67, taxMinor: 13 }] };

  it('C15: rereads a sale without till refunds and sends only the two units left after an admin return', async () => {
    getOrders.mockResolvedValueOnce([{ ...listed, lines: [{ ...listed.lines[0], soldTotalMinor: 100, soldTaxMinor: 19, returnedQuantity: 1 }] }]);
    send.mockImplementation(async (batch) => applied(batch));
    render(<RereadSheet listed={listed} />);
    const form = await openModal();
    expect(getOrders).toHaveBeenCalledWith(expect.objectContaining({ capabilities: REFUND_ON }), [listed.id]);
    expect(form.getByTestId('refund-remaining-a').textContent).toBe('2');
    plus(form, 'a', 2);
    reason(form);
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent().payload).toMatchObject({ lines: [{ orderLineId: 'a', quantity: 2 }], totalMinor: 80, adjustmentMinor: 0 });
  });

  it('C16: resuming a card sale refunded to cash shows the sent destination and partial total', async () => {
    send.mockResolvedValueOnce({ kind: 'retry', reason: 'network' });
    render(sheet({ store: twoHalves, local: cardSale }));
    const form = await openModal();
    plus(form, 'line_1');
    fireEvent.click(form.getByTestId('refund-destination-cash'));
    reason(form);
    await submit(form);
    const dialog = within(await screen.findByTestId('order-refund-dialog'));
    expect(sent().payload).toMatchObject({ totalMinor: 600, destination: 'cash' });
    expect(dialog.getByTestId('order-refund-destination').textContent).toBe('To Cash');
    expect(dialog.getByTestId('order-refund-total').textContent).toBe(`Refund ${money(sent().payload.totalMinor)}`);
  });

  it('C17: a failed reread with no till refunds leaves Refund unavailable without sold figures', async () => {
    getOrders.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { render(<RereadSheet listed={{ ...storeOrder, lines: [{ ...storeOrder.lines[0], soldTotalMinor: undefined, soldTaxMinor: undefined }] }} />); });
    expect(getOrders).toHaveBeenCalledWith(expect.objectContaining({ capabilities: REFUND_ON }), [storeOrder.id]);
    expect(screen.getByTestId('order-detail')).toBeTruthy();
    expect(screen.queryByTestId('order-detail-refund')).toBeNull();
  });

  it('C18: cancelling an unanswered refund closes the resume dialog without offering another refund', async () => {
    send.mockResolvedValueOnce({ kind: 'retry', reason: 'network' });
    render(sheet({ store: twoUnits }));
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    const dialog = within(await screen.findByTestId('order-refund-dialog'));
    fireEvent.click(dialog.getByTestId('order-refund-cancel'));
    await waitFor(() => expect(screen.queryByTestId('order-refund-dialog')).toBeNull());
    expect(screen.getByTestId('order-detail')).toBeTruthy();
    expect(screen.queryByTestId('order-detail-refund')).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it(`C19: the resume dialog's "× n" keeps its width beside the product name, which shrinks and wraps unclamped`, async () => {
    send.mockResolvedValueOnce({ kind: 'retry', reason: 'network' });
    render(sheet({ store: twoUnits }));
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    const dialog = within(await screen.findByTestId('order-refund-dialog'));
    const name = dialog.getByText('Blue shirt');
    expect(classes(dialog.getByText('× 1'))).toContain('shrink-0');
    expect(classes(name)).toEqual(expect.arrayContaining(['min-w-0', 'shrink']));
    expect(getComputedStyle(name).whiteSpace).not.toBe('nowrap');
  });

  it('C20: the resume dialog scrolls the refund itself; the title, the error, Cancel and Process Refund stay outside', async () => {
    send.mockResolvedValue({ kind: 'retry', reason: 'network' });
    render(sheet({ store: twoUnits }));
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    const dialog = within(await screen.findByTestId('order-refund-dialog'));
    const body = within(dialog.getByTestId('order-refund-body'));
    fireEvent.click(dialog.getByTestId('order-refund-confirm'));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    await dialog.findByTestId('order-refund-error');
    expect(body.getByText('Blue shirt')).toBeTruthy();
    for (const id of ['order-refund-total', 'order-refund-destination', 'order-refund-restock', 'order-refund-reason']) expect(body.getByTestId(id)).toBeTruthy();
    expect(body.queryByText(/^Refund order/)).toBeNull();
    for (const id of ['order-refund-error', 'order-refund-cancel', 'order-refund-confirm']) {
      expect(dialog.getByTestId(id)).toBeTruthy();
      expect(body.queryByTestId(id)).toBeNull();
    }
  });
});

describe('Refund form across a reread (#636)', () => {
  const listed: StoreOrder = { ...storeOrder, taxMinor: 60, totalMinor: 360, payments: [{ ...storeOrder.payments[0], amountMinor: 360 }],
    lines: [{ ...storeOrder.lines[0], quantity: 3, subtotalMinor: 300, subtotalTaxMinor: 60, totalMinor: 300, taxMinor: 60,
      soldTotalMinor: undefined, soldTaxMinor: undefined }] };
  const read = { ...listed, lines: [{ ...listed.lines[0], soldTotalMinor: 300, soldTaxMinor: 60 }] };

  async function openAcrossRead() {
    let answer!: (orders: StoreOrder[]) => void;
    let fail!: (error: Error) => void;
    getOrders.mockResolvedValueOnce([read]).mockImplementationOnce(() => new Promise((resolve, reject) => { answer = resolve; fail = reject; }));
    const view = render(<RereadSheet listed={listed} />);
    const form = await openModal();
    plus(form, 'line_1');
    reason(form, 'Damaged');
    return { form, reread: (count: number) => view.rerender(<RereadSheet listed={listed} appliedCount={count} />),
      answer: (order: StoreOrder = read) => act(async () => answer([order])), fail: () => act(async () => fail(new Error('offline'))) };
  }

  it('R1: keeps the unit and reason during and after the reread', async () => {
    const view = await openAcrossRead();
    const expectEntries = () => {
      expect(screen.queryByTestId('refund-modal')).not.toBeNull();
      expect(within(screen.getByTestId('refund-qty-line_1')).getByText('1')).toBeTruthy();
      expect((screen.getByTestId('refund-reason') as HTMLInputElement).value).toBe('Damaged');
    };
    view.reread(1);
    expect(getOrders).toHaveBeenCalledTimes(2);
    expectEntries();
    await view.answer();
    expectEntries();
  });

  it('R2: confirming after the reread cannot pay the pending refund twice', async () => {
    let applyFirst!: () => void;
    send.mockImplementationOnce((batch) => new Promise((resolve) => { applyFirst = () => resolve(applied(batch)); }))
      .mockImplementation(async (batch) => applied(batch));
    const view = await openAcrossRead();
    await submit(view.form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    view.reread(1);
    await view.answer();
    const current = await modal();
    const confirm = screen.queryByTestId('refund-confirm');
    if (confirm) { passConfirmGuard(); fireEvent.click(confirm); }
    else {
      plus(current, 'line_1');
      reason(current, 'Damaged');
      await submit(current);
      await waitFor(() => expect(screen.queryByTestId('refund-modal')).toBeNull());
    }
    const count = await refunds.count().exec();
    await act(async () => applyFirst());
    expect(count).toBe(1);
    expect(send.mock.calls.flatMap(([batch]) => batch.map(({ payload }) => payload.clientRefundId))).toEqual([sent().payload.clientRefundId]);
    expect((await screen.findByTestId('order-detail-refunded')).textContent).toBe(`−${money(120)}`);
  });

  it('R2b: a remounted form waits for the pending refund\'s answer without a second send', async () => {
    let answerFirst!: (outcome: TransportOutcome) => void;
    send.mockImplementationOnce(() => new Promise((resolve) => { answerFirst = resolve; }))
      .mockImplementation(async (batch) => applied(batch));
    const view = await openAcrossRead();
    await submit(view.form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));

    // A reread that answers the list's copy (no sold figures) hides the form; the next good read remounts it.
    view.reread(1);
    await view.answer(listed);
    expect(screen.queryByTestId('refund-modal')).toBeNull();
    getOrders.mockResolvedValueOnce([read]);
    view.reread(2);
    const remounted = await modal();
    plus(remounted, 'line_1');
    reason(remounted, 'Damaged');
    await submit(remounted);

    // TallyUI runs an order's refund calls one at a time, so the second form waits instead of handing over.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await refunds.count().exec()).toBe(1);
    await act(async () => answerFirst(applied([sent()])));
    await waitFor(() => expect(screen.queryByTestId('refund-modal')).toBeNull());
    expect(await refunds.count().exec()).toBe(1);
    expect((await screen.findByTestId('order-detail-refunded')).textContent).toBe(`−${money(120)}`);
  });

  it('R3: a failed reread cannot give the same opening another refund id', async () => {
    send.mockImplementationOnce(async (batch) => rejected('amount_mismatch')(batch)).mockImplementationOnce(async (batch) => applied(batch));
    const view = await openAcrossRead();
    await submit(view.form);
    await view.form.findByTestId('refund-error');
    view.reread(1);
    await view.fail();
    expect(screen.queryByTestId('refund-modal')).not.toBeNull();
    const current = await modal();
    expect(within(current.getByTestId('refund-qty-line_1')).getByText('1')).toBeTruthy();
    reason(current, 'Damaged');
    await submit(current);
    await screen.findByTestId('order-detail-refunded');
    expect(sent(1).payload.clientRefundId).toBe(sent().payload.clientRefundId);
  });

  it('R4: a failed reread keeps the form with its unit and reason (#647)', async () => {
    const view = await openAcrossRead();
    view.reread(1);
    await view.fail();
    expect(screen.queryByTestId('refund-modal')).not.toBeNull();
    expect(within(screen.getByTestId('refund-qty-line_1')).getByText('1')).toBeTruthy();
    expect((screen.getByTestId('refund-reason') as HTMLInputElement).value).toBe('Damaged');
  });
});

describe('needs_admin (#545)', () => {
  it.each(['session_closed', 'money_unconfirmed'])('shows the store message and the notice for %s instead of Confirm', async (adminReason) => {
    const message = `Store response: ${adminReason}`;
    send.mockImplementationOnce(parked(adminReason, message));
    render(sheet({ store: twoUnits }));
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    expect((await screen.findByTestId('refund-needs-admin-line')).textContent).toBe(refundNeedsAdminLine(adminReason));
    expect(screen.queryByTestId('refund-modal')).toBeNull();
    expect(screen.getByTestId('order-refund-total').textContent).toBe(`Refund ${money(1200)}`);
    expect(screen.getByTestId('refund-needs-admin-message').textContent).toBe(message);
    expect(screen.queryByTestId('order-refund-error')).toBeNull();
    expect(screen.queryByTestId('order-refund-confirm')).toBeNull();
    const body = within(screen.getByTestId('order-refund-body'));
    expect(body.getByTestId('refund-needs-admin-line')).toBeTruthy();
    expect(body.getByTestId('refund-needs-admin-check-again')).toBeTruthy();
    expect(screen.getByTestId('order-refund-cancel')).toBeTruthy();
    expect(body.queryByTestId('order-refund-cancel')).toBeNull();
  });

  it('Check again applies the same envelope and closes the dialog', async () => {
    send.mockImplementationOnce(parked('session_closed', 'Store response')).mockImplementationOnce(async (batch) => applied(batch));
    render(sheet({ store: twoUnits }));
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    fireEvent.click(await screen.findByTestId('refund-needs-admin-check-again'));
    await screen.findByTestId('order-detail-refunded');
    expect(screen.queryByTestId('order-refund-dialog')).toBeNull();
    expect(send).toHaveBeenCalledTimes(2);
    const [first, second] = send.mock.calls.map(([batch]) => batch[0]);
    expect(second.id).toBe(first.id);
    expect(await refunds.count().exec()).toBe(1);
  });

  it('reopens on the stored notice without sending until Check again', async () => {
    send.mockImplementationOnce(parked('session_closed', 'Stored response')).mockImplementationOnce(async (batch) => applied(batch));
    const view = render(sheet({ store: twoUnits }));
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    await screen.findByTestId('refund-needs-admin-line');
    const record = await refunds.findOne().exec();
    view.rerender(sheet({ open: false, store: twoUnits }));
    view.rerender(sheet({ store: twoUnits }));
    expect((await screen.findByTestId('refund-needs-admin-line')).textContent).toBe(refundNeedsAdminLine('session_closed'));
    expect(screen.getByTestId('refund-needs-admin-message').textContent).toBe('Stored response');
    expect(send).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('refund-needs-admin-check-again'));
    await screen.findByTestId('order-detail-refunded');
    expect(send.mock.calls[1][0][0].id).toBe(record?.envelope.id);
  });

  it('keeps the notice alongside the error after an unreachable store', async () => {
    send.mockImplementationOnce(parked('money_unconfirmed', 'Store response')).mockResolvedValueOnce({ kind: 'retry', reason: 'network' });
    render(sheet({ store: twoUnits }));
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    fireEvent.click(await screen.findByTestId('refund-needs-admin-check-again'));
    expect((await screen.findByTestId('order-refund-error')).textContent).toBe("The store did not answer. The refund may have gone through. Retry here to check the same refund. If there is still no answer, ask a manager to check the order in the store admin. If they find no refund there, retry here again. Don't refund the customer another way until this till shows how the refund ended.");
    expect(screen.getByTestId('refund-needs-admin-line').textContent).toBe(refundNeedsAdminLine('money_unconfirmed'));
    expect(screen.getByTestId('refund-needs-admin-message').textContent).toBe('Store response');
    expect(screen.queryByTestId('order-refund-confirm')).toBeNull();
  });

  it('keeps the notice alongside the words for a store still working on the refund (#2016)', async () => {
    send.mockImplementationOnce(parked('money_unconfirmed', 'Store response')).mockResolvedValueOnce({ kind: 'retry', reason: 'status_409' });
    render(sheet({ store: twoUnits }));
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    fireEvent.click(await screen.findByTestId('refund-needs-admin-check-again'));
    expect((await screen.findByTestId('order-refund-error')).textContent).toBe(STILL_WORKING);
    expect(screen.getByTestId('refund-needs-admin-line').textContent).toBe(refundNeedsAdminLine('money_unconfirmed'));
    expect(screen.getByTestId('refund-needs-admin-message').textContent).toBe('Store response');
  });

  it('clears the notice after a rejection that ends the refund, and only offers a new refund through the form', async () => {
    send.mockImplementationOnce(parked('money_unconfirmed', 'Store response'))
      .mockImplementationOnce(async (batch) => rejected('amount_mismatch', true)(batch));
    render(sheet({ store: twoUnits }));
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    fireEvent.click(await screen.findByTestId('refund-needs-admin-check-again'));
    expect((await screen.findByTestId('order-refund-error')).textContent).toBe('The store refused: amount_mismatch');
    expect(screen.queryByTestId('refund-needs-admin-line')).toBeNull();
    expect(screen.queryByTestId('refund-needs-admin-check-again')).toBeNull();
    expect(screen.queryByTestId('order-refund-confirm')).toBeNull();
    expect(send).toHaveBeenCalledTimes(2);
    expect(sent(1).id).toBe(sent(0).id);
    expect(sent(1).payload.clientRefundId).toBe(sent(0).payload.clientRefundId);
    fireEvent.click(screen.getByTestId('order-refund-cancel'));
    await openModal();
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('Resume and records (#642)', () => {
  it.each([
    ['D1: Check again with a closed register resends the park and closes', 'refund-needs-admin-check-again'],
    ['D2: Confirm with a closed register resends the unanswered refund', 'order-refund-confirm'],
  ])('%s', async (_name, action) => {
    if (action === 'order-refund-confirm') send.mockResolvedValueOnce({ kind: 'retry', reason: 'network' });
    else send.mockImplementationOnce(parked('session_closed', 'Stored response'));
    send.mockImplementationOnce(async (batch) => applied(batch));
    const view = render(sheet());
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    await screen.findByTestId(action);
    const stored = (await refunds.findOne().exec())!.toJSON().envelope;
    view.unmount();

    const fixture = openRegisterFixture();
    vi.mocked(useRegister).mockReturnValue({ ...fixture, register: { ...fixture.register, session: null }, boundRegisterId: null, commandTransport: () => ({ send }) });
    render(sheet());
    const button = await screen.findByTestId(action);
    expect(screen.queryByTestId('order-refund-hold')).toBeNull();
    expect(button.getAttribute('aria-disabled')).not.toBe('true');
    fireEvent.click(button);
    await screen.findByTestId('order-detail-refunded');
    expect(screen.queryByTestId('order-refund-dialog')).toBeNull();
    expect(send).toHaveBeenCalledTimes(2);
    expect(sent(1)).toStrictEqual(stored);
    expect(JSON.stringify(sent(1))).toBe(JSON.stringify(stored));
  });

  const createdAt = '2026-11-26T10:00:00.000Z';
  const pending: PosRefund = {
    id: 'refund-1', commandId: 'cmd-1', orderId: 'order_1', registerId: 'register-1', sessionId: 'session-1', status: 'pending', createdAt, updatedAt: createdAt,
    envelope: { id: 'cmd-1', type: 'order.refund', version: 1, attempt: 1, deviceId: 'device-1', createdAt,
      payload: { clientRefundId: 'refund-1', orderId: 'order_1', registerId: 'register-1', sessionId: 'session-1', createdAt,
        lines: [{ orderLineId: 'line_1', quantity: 1, restock: true }], shippingMinor: 0, adjustmentMinor: 0, totalMinor: 1200, destination: 'cash', reason: 'Damaged' } },
  };

  describe('manager release of a parked refund', () => {
    const { localStorage: storage, Storage } = (globalThis as unknown as { jsdom: { window: Window & typeof globalThis } }).jsdom.window;
    const manager = { approvedBy: 'mgr', approvedByName: 'Mia' };
    const finding = 'Store confirmed no refund was paid.';
    const held = { ...pending, error: { code: 'needs_admin', message: 'Check in Admin', data: { reason: 'money_unconfirmed' } } };
    beforeEach(async () => {
      vi.stubGlobal('localStorage', storage);
      installLogSinks();
      sessionState.session!.capabilities = { ...REFUND_ON, pluginContract: 37 };
      await refunds.insert(held);
    });
    afterEach(() => {
      vi.mocked(useNetworkOnline).mockReturnValue(true);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      storage.clear();
    });
    async function askManager() {
      render(sheet());
      fireEvent.click(await screen.findByTestId('refund-needs-admin-release'));
      fireEvent.change(await screen.findByTestId('refund-release-dialog-reason'), { target: { value: finding } });
      fireEvent.click(screen.getByTestId('refund-release-dialog-confirm'));
      expect((await screen.findByTestId('approval-context')).textContent).toBe("A manager's admin login approves the release.");
    }
    function signIn(body: object, status = 200) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body, { status })));
      fireEvent.change(screen.getByTestId('approval-email'), { target: { value: 'mia@store.test' } });
      fireEvent.change(screen.getByTestId('approval-password'), { target: { value: 'secret' } });
      fireEvent.click(screen.getByTestId('approval-approve'));
    }
    const saved = async () => (await refunds.findOne(held.id).exec())!.toJSON();

    it('records the manager, closes the dialog and sends the next refund under a new id', async () => {
      await askManager();
      signIn(manager);
      await waitFor(() => expect(screen.queryByTestId('order-refund-dialog')).toBeNull());
      expect(await saved()).toMatchObject({ status: 'rejected', error: { code: 'released_by_manager', data: { ...manager, reason: finding } } });
      expect(recentLogs()).toContainEqual(expect.objectContaining({ data: expect.objectContaining({ context: expect.objectContaining({
        type: 'register.refund-released', sessionId: 'session-1', registerId: 'register-1', currency: 'EUR', refundId: held.id,
      }) }) }));
      send.mockImplementationOnce(async batch => applied(batch));
      const form = await openModal();
      plus(form, 'line_1');
      reason(form);
      await submit(form);
      await waitFor(() => expect(send).toHaveBeenCalledOnce());
      expect(sent().payload.clientRefundId).not.toBe(held.id);
    });

    it.each(['old plugin', 'offline', 'missing storage'])('explains the hold without offering release for %s', async (gate) => {
      if (gate === 'old plugin') sessionState.session!.capabilities = { ...REFUND_ON, pluginContract: 36 };
      if (gate === 'offline') vi.mocked(useNetworkOnline).mockReturnValue(false);
      if (gate === 'missing storage') vi.stubGlobal('localStorage', undefined);
      render(sheet());
      expect((await screen.findByTestId('refund-needs-admin-release-line')).textContent).toBe('A manager can release this refund.');
      expect(screen.queryByTestId('refund-needs-admin-release')).toBeNull();
      expect(screen.getByText('No other refund of this order can be made until this one is finished or released.')).toBeTruthy();
    });

    it('keeps the refund parked on Cancel', async () => {
      await askManager();
      fireEvent.click(screen.getByTestId('approval-cancel'));
      expect((await screen.findByTestId('refund-release-dialog-error')).textContent).toContain('A manager did not approve');
      expect(await saved()).toMatchObject(held);
    });

    it.each([
      [401, 'approval_invalid_credentials', 'Unknown credentials', "That email and password didn't work."],
      [403, 'approval_forbidden', 'No release right', 'No release right'],
      [429, 'approval_rate_limited', 'Too many attempts', 'Too many attempts'],
    ] as const)('shows the refusal for %i and keeps the refund parked', async (status, code, message, expected) => {
      await askManager();
      signIn({ code, message }, status);
      expect((await screen.findByTestId('approval-error')).textContent).toBe(expected);
      expect(await saved()).toMatchObject(held);
    });

    it('keeps the refund parked and out of Health when storage is full', async () => {
      await askManager();
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage full'); });
      signIn(manager);
      expect((await screen.findByTestId('refund-release-dialog-error')).textContent).toContain('could not be recorded');
      expect(await saved()).toMatchObject(held);
      expect(recentLogs()).not.toContainEqual(expect.objectContaining({ data: expect.objectContaining({
        context: expect.objectContaining({ type: 'register.refund-released' }),
      }) }));
    });
  });

  it('shows the admin notice without a processed toast when the store parks a resumed refund', async () => {
    await refunds.insert(pending);
    send.mockImplementationOnce(parked('session_closed', 'Stored response'));
    render(sheet());
    fireEvent.click(await screen.findByTestId('order-refund-confirm'));
    expect((await screen.findByTestId('refund-needs-admin-message')).textContent).toBe('Stored response');
    expect(screen.queryByTestId('order-refund-processed-toast')).toBeNull();
  });

  it('D3: offline Check again shows the connection hold and sends nothing', async () => {
    await refunds.insert({ ...pending, error: { code: 'needs_admin', message: 'Stored response', data: { reason: 'session_closed' } } });
    vi.mocked(useNetworkOnline).mockReturnValue(false);
    try {
      render(sheet());
      expect((await screen.findByTestId('order-refund-hold')).textContent).toBe('Refunds need a connection');
      await act(async () => { fireEvent.click(screen.getByTestId('refund-needs-admin-check-again')); });
      expect(send).not.toHaveBeenCalled();
    } finally { vi.mocked(useNetworkOnline).mockReturnValue(true); }
  });

  it('holds Check again while the store is offline and sends once when it syncs', async () => {
    await refunds.insert({ ...pending, error: { code: 'needs_admin', message: 'Stored response', data: { reason: 'session_closed' } } });
    const snapshot: CatalogueSnapshot = { owner: 'sale', baseUrl: sessionState.session!.baseUrl, products: [],
      traits: medusaProductTraits, currency: 'EUR', status: 'ready', pullState: 'offline' };
    vi.mocked(useNetworkOnline).mockReturnValue(true);
    send.mockImplementationOnce(async (batch) => applied(batch));
    try {
      publishCatalogue(snapshot);
      render(sheet());
      expect((await screen.findByTestId('order-refund-hold')).textContent).toBe('Refunds need a connection');
      const checkAgain = screen.getByTestId('refund-needs-admin-check-again');
      await act(async () => { fireEvent.click(checkAgain); });
      expect(send).not.toHaveBeenCalled();

      act(() => publishCatalogue({ ...snapshot, pullState: 'synced' }));
      expect(screen.queryByTestId('order-refund-hold')).toBeNull();
      fireEvent.click(checkAgain);
      await screen.findByTestId('order-detail-refunded');
      expect(send).toHaveBeenCalledTimes(1);
    } finally { act(() => withdrawCatalogue(snapshot.owner)); }
  });

  it('D4: Refund and resume wait for the order’s first records emission', async () => {
    const doc = await refunds.insert(pending);
    const rows = new Subject<(typeof doc)[]>();
    refunds = { find: () => ({ $: rows }) } as unknown as PosRefundCollection;
    render(sheet());
    expect(screen.getByTestId('order-detail-sheet')).toBeTruthy();
    expect(screen.queryByTestId('order-detail-refund')).toBeNull();
    expect(screen.queryByTestId('order-refund-dialog')).toBeNull();
    act(() => rows.next([]));
    expect(screen.getByTestId('order-detail-refund')).toBeTruthy();
    act(() => rows.next([doc]));
    expect(await screen.findByTestId('order-refund-dialog')).toBeTruthy();
    expect(screen.queryByTestId('order-detail-refund')).toBeNull();
  });

  it('D5: a non-string stored reason uses admin_check for the notice line', async () => {
    await refunds.insert({ ...pending, error: { code: 'needs_admin', message: 'Stored response', data: { reason: 123 } } });
    const expected = refundNeedsAdminLine('admin_check');
    const line = vi.spyOn(await import('@tallyui/pos'), 'refundNeedsAdminLine');
    try {
      render(sheet());
      expect((await screen.findByTestId('refund-needs-admin-line')).textContent).toBe(expected);
      expect(line).toHaveBeenCalledWith('admin_check');
    } finally { line.mockRestore(); }
  });

  it('D6: Check again rejected for good with unauthorized shows only the rejection', async () => {
    send.mockImplementationOnce(parked('session_closed', 'Stored response')).mockImplementationOnce(async (batch) => rejected('unauthorized', true)(batch));
    render(sheet());
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    fireEvent.click(await screen.findByTestId('refund-needs-admin-check-again'));
    expect((await screen.findByTestId('order-refund-error')).textContent).toBe('The store refused: unauthorized');
    expect(screen.queryByTestId('refund-needs-admin-line')).toBeNull();
    expect(screen.queryByTestId('refund-needs-admin-message')).toBeNull();
    expect(screen.queryByTestId('refund-needs-admin-check-again')).toBeNull();
    expect(screen.queryByTestId('order-refund-confirm')).toBeNull();
  });

  it.each([
    ['D6b', { kind: 'unauthorized' }, 'Sign in again, then try again.'],
    ['D6c', { kind: 'refused', status: 403, reason: 'forbidden' }, 'The store refused the refund (forbidden). Try again.'],
  ] as const)('%s: Check again keeps the parked notice after a transport error', async (_name, outcome, message) => {
    send.mockImplementationOnce(parked('session_closed', 'Stored response')).mockResolvedValueOnce(outcome);
    render(sheet());
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    fireEvent.click(await screen.findByTestId('refund-needs-admin-check-again'));
    expect((await screen.findByTestId('order-refund-error')).textContent).toBe(message);
    expect(screen.getByTestId('refund-needs-admin-line').textContent).toBe(refundNeedsAdminLine('session_closed'));
    expect(screen.getByTestId('refund-needs-admin-check-again')).toBeTruthy();
    expect(screen.queryByTestId('order-refund-confirm')).toBeNull();
    const records = (await refunds.find().exec()).map((doc) => doc.toJSON());
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ status: 'pending', error: { code: 'needs_admin' } });
  });

  // The plugin checks the refund right before it looks the command up, so this answer says nothing of the earlier send (#1981).
  it.each([
    ['after a lost answer', 'order-refund-confirm', 'resend_rejected', 'The store refused: forbidden'],
    ['after a parked answer', 'refund-needs-admin-check-again', 'money_unconfirmed', 'Stored response'],
  ])('D6d: a resend refused as forbidden without released keeps the refund and blocks a new one %s', async (_name, action, line, message) => {
    if (action === 'order-refund-confirm') send.mockResolvedValueOnce({ kind: 'retry', reason: 'network' });
    else send.mockImplementationOnce(parked('money_unconfirmed', 'Stored response'));
    send.mockImplementationOnce(async (batch) => rejected('forbidden')(batch));
    const view = render(sheet({ store: twoUnits }));
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    fireEvent.click(await screen.findByTestId(action));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('refund-needs-admin-line').textContent).toBe(refundNeedsAdminLine(line)));
    expect(screen.getByTestId('refund-needs-admin-message').textContent).toBe(message);
    expect(screen.getByTestId('refund-needs-admin-check-again')).toBeTruthy();
    expect(sent(1)).toStrictEqual(sent(0));
    const records = (await refunds.find().exec()).map((doc) => doc.toJSON());
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ id: sent().payload.clientRefundId, status: 'pending', error: { code: 'needs_admin' } });

    // The order opened again shows the kept refund and no way to start another, and a new one sent past the screen is refused.
    view.unmount();
    render(sheet({ store: twoUnits }));
    expect(await screen.findByTestId('refund-needs-admin-line')).toBeTruthy();
    expect(screen.queryByTestId('order-detail-refund')).toBeNull();
    expect(screen.queryByTestId('refund-modal')).toBeNull();
    const next = { ...sent(), id: 'cmd-next', payload: { ...sent().payload, clientRefundId: 'refund-next' } };
    await expect(submitOrderRefund({ refunds, transport: { send }, envelope: next })).rejects.toThrow(RefundAnswerPendingError);
    expect(send).toHaveBeenCalledTimes(2);
    expect(await refunds.count().exec()).toBe(1);
  });

  it('D7: switching to another order waits for that order’s records', () => {
    const rows = { order_1: new Subject<never[]>(), order_2: new Subject<never[]>() };
    refunds = { find: ({ selector }: { selector: { orderId: keyof typeof rows } }) => ({ $: rows[selector.orderId] }) } as unknown as PosRefundCollection;
    const view = render(sheet());
    act(() => rows.order_1.next([]));
    expect(screen.getByTestId('order-detail-refund')).toBeTruthy();

    view.rerender(sheet({ store: { ...storeOrder, id: 'order_2' } }));
    expect(screen.queryByTestId('order-detail-refund')).toBeNull();
    expect(screen.queryByTestId('order-refund-dialog')).toBeNull();
    act(() => rows.order_2.next([]));
    expect(screen.getByTestId('order-detail-refund')).toBeTruthy();
  });

  it('D8a: an open session without a bound register blocks a new refund', async () => {
    vi.mocked(useRegister).mockReturnValue({ ...openRegisterFixture(), boundRegisterId: null, commandTransport: () => ({ send }) });
    render(sheet());
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    await form.findByTestId('refund-submit');
    expect(form.getByTestId('refund-error').textContent).toBe('Open the register to refund');
    expect(send).not.toHaveBeenCalled();
    expect(await refunds.count().exec()).toBe(0);
  });

  it.each([
    ['D8b: Confirm with a closed register parks a rejected resend without retrying', 'order-refund-confirm'],
    ['D8c: Check again with a closed register shows the store\'s new park without retrying', 'refund-needs-admin-check-again'],
  ])('%s', async (_name, action) => {
    if (action === 'order-refund-confirm') {
      send.mockResolvedValueOnce({ kind: 'retry', reason: 'network' }).mockImplementationOnce(async (batch) => rejected('session_closed')(batch));
    } else {
      send.mockImplementationOnce(parked('session_closed', 'Stored response')).mockImplementationOnce(parked('admin_check', 'Check this refund in Admin'));
    }
    const view = render(sheet());
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    await screen.findByTestId(action);
    view.unmount();

    const fixture = openRegisterFixture();
    vi.mocked(useRegister).mockReturnValue({ ...fixture, register: { ...fixture.register, session: null }, boundRegisterId: null, commandTransport: () => ({ send }) });
    render(sheet());
    const button = await screen.findByTestId(action);
    expect(send).toHaveBeenCalledTimes(1);
    using _restoreTimers = { [Symbol.dispose]: () => vi.useRealTimers() };
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'], shouldAdvanceTime: true });
    await act(async () => { fireEvent.click(button); });
    if (action === 'order-refund-confirm') {
      expect((await screen.findByTestId('refund-needs-admin-line')).textContent).toBe(refundNeedsAdminLine('resend_rejected'));
      expect(screen.getByTestId('refund-needs-admin-message').textContent).toBe('The store refused: session_closed');
      expect(screen.queryByTestId('order-refund-confirm')).toBeNull();
      expect(await refunds.findOne(sent().payload.clientRefundId).exec()).toMatchObject({ status: 'pending', error: { code: 'needs_admin' } });
    } else {
      await waitFor(() => expect(screen.getByTestId('refund-needs-admin-line').textContent).toBe(refundNeedsAdminLine('admin_check')));
      expect(screen.getByTestId('refund-needs-admin-message').textContent).toBe('Check this refund in Admin');
      expect(screen.getByTestId('refund-needs-admin-check-again')).toBeTruthy();
    }
    expect(send).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('A refund this till could not save', () => {
  const RAW = 'RxDB: the disk is full';
  // The real collection refuses its next insert, or its next change of a record, through RxDB's own hooks.
  const failOnce = (write: 'preInsert' | 'preSave') => {
    let failed = false;
    refunds[write](() => { if (!failed) { failed = true; throw new Error(RAW); } }, false);
  };
  let warn: MockInstance<typeof console.warn>;
  beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => warn.mockRestore());
  const expectNotSaved = async (testID: string) => {
    expect((await screen.findByTestId(testID)).textContent).toBe(
      'This till could not save the refund, so it may or may not have gone through. Try again here before you refund it any other way.');
    expect(document.body.textContent).not.toContain(RAW);
    expect(warn).toHaveBeenCalledWith('Could not save the refund:', expect.objectContaining({ message: RAW }));
  };

  it('the form: a record that could not be written sends nothing, and the next press refunds once', async () => {
    failOnce('preInsert');
    send.mockImplementation(async (batch) => applied(batch));
    render(sheet());
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    await expectNotSaved('refund-error');
    expect(send).not.toHaveBeenCalled();
    expect(await refunds.count().exec()).toBe(0);
    await submit(form);
    await waitFor(() => expect(screen.queryByTestId('refund-modal')).toBeNull());
    expect(send).toHaveBeenCalledTimes(1);
    expect((await refunds.findOne().exec())?.toJSON()).toMatchObject({ commandId: sent().id, status: 'applied' });
  });

  it('the form: an applied answer that could not be written hands the next press to the unanswered refund', async () => {
    failOnce('preSave');
    send.mockImplementation(async (batch) => applied(batch));
    render(sheet());
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    await expectNotSaved('refund-error');
    await submit(form);
    expect((await screen.findByTestId('order-refund-error')).textContent).toBe(REFUND_IN_PROGRESS);
    expect(screen.queryByTestId('refund-modal')).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
    expect((await refunds.findOne().exec())?.toJSON()).toMatchObject({ commandId: sent().id, status: 'pending' });
  });

  it('the unanswered refund: an answer that could not be written settles on the next press of the same command', async () => {
    send.mockResolvedValueOnce({ kind: 'retry', reason: 'network' }).mockImplementation(async (batch) => applied(batch));
    render(sheet());
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    failOnce('preSave');
    fireEvent.click(await screen.findByTestId('order-refund-confirm'));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    await waitFor(() => expectNotSaved('order-refund-error'));
    fireEvent.click(screen.getByTestId('order-refund-confirm'));
    await waitFor(() => expect(screen.queryByTestId('order-refund-dialog')).toBeNull());
    expect(send.mock.calls.map(([batch]) => batch[0].id)).toEqual([sent().id, sent().id, sent().id]);
    expect((await refunds.find().exec()).map((doc) => doc.toJSON())).toMatchObject([{ commandId: sent().id, status: 'applied' }]);
  });

  it('the unanswered refund: a refund still out under another command says so, and nothing is sent', async () => {
    send.mockResolvedValueOnce({ kind: 'retry', reason: 'network' });
    render(sheet());
    const form = await openModal();
    plus(form, 'line_1');
    reason(form);
    await submit(form);
    const confirm = await screen.findByTestId('order-refund-confirm');
    const held = (await refunds.findOne(sent().payload.clientRefundId).exec())!.toJSON();
    const findOne = vi.spyOn(refunds, 'findOne')
      .mockReturnValueOnce({ exec: async () => ({ status: held.status, toJSON: () => ({ ...held, commandId: 'cmd-other' }) }) } as never);
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.getByTestId('order-refund-error').textContent).toBe(REFUND_IN_PROGRESS));
    findOne.mockRestore();
    expect(send).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('Net Payment and refunds on the exact basis (#855)', () => {
  // Exact 2.48 (or 2.52 with R −2), taken as 2.50 in cash on the till; the store's copy holds the exact capture.
  const rounded = (exact: number, minor: number) => ({
    store: { ...storeOrder, totalMinor: exact, cashRoundingMinor: minor, payments: [{ ...storeOrder.payments[0], amountMinor: exact }],
      lines: [{ ...storeOrder.lines[0], quantity: 2, subtotalMinor: exact, totalMinor: exact, soldTotalMinor: exact }] } as StoreOrder,
    local: { ...order, payments: [{ ...order.payments[0], amountMinor: exact + minor }], cashRoundings: [{ paymentId: order.payments[0].id, minor }] },
  });
  const every = [{ orderLineId: 'line_1', quantity: 2, restock: true }];
  const figures = () => [screen.getByTestId('order-detail-net-payment').textContent, screen.getByTestId('order-detail-refunded').textContent];

  it('row 9: an emptying refund awaiting the store: Net 0.00, Refund and its card −2.48', async () => {
    const { store, local } = rounded(248, 2);
    await record('r1', 250, every, undefined, { cashRoundingMinor: 2, withResult: false });
    render(sheet({ store, local }));
    await waitFor(() => expect(figures()).toEqual([money(0), `−${money(248)}`]));
    expect(screen.getByTestId('order-refunds-card-0-amount').textContent).toBe(`−${money(248)}`);
    expect(screen.getByTestId('order-refunds-card-0').textContent).toContain('Awaiting store');
  });

  it('row 10: the same refund landed (store 2.48, result 2.50): Net 0.00, one card, nothing awaiting', async () => {
    const { store, local } = rounded(248, 2);
    await record('r1', 250, every, undefined, { cashRoundingMinor: 2 });
    render(sheet({ local, store: { ...store, refunds: [unitRefund('refund_01', 248, 2)] } }));
    await waitFor(() => expect(figures()).toEqual([money(0), `−${money(248)}`]));
    expect(screen.getByTestId('order-refunds-summary').textContent).toBe(`1 refund · −${money(248)}`);
    expect(screen.queryByTestId('order-refunds-card-1')).toBeNull();
    expect(screen.getByTestId('order-refunds').textContent).not.toContain('Awaiting store');
  });

  it('row 12: a partial refund of 1.00 without rounding on the rounded sale: Net 1.48 pending and landed', async () => {
    const { store, local } = rounded(248, 2);
    await record('r1', 100, [{ orderLineId: 'line_1', quantity: 1, restock: true }]);
    const view = render(sheet({ store, local }));
    await waitFor(() => expect(figures()).toEqual([money(148), `−${money(100)}`]));
    expect(screen.getByTestId('order-refunds').textContent).toContain('Awaiting store');
    view.rerender(sheet({ local, store: { ...store, refunds: [unitRefund('refund_01', 100)] } }));
    await waitFor(() => expect(screen.getByTestId('order-refunds').textContent).not.toContain('Awaiting store'));
    expect(figures()).toEqual([money(148), `−${money(100)}`]);
  });

  it('row 13: rounding −2 (2.52 taken as 2.50), emptied: Net 0.00 and Refund −2.52 pending and landed', async () => {
    const { store, local } = rounded(252, -2);
    await record('r1', 250, every, undefined, { cashRoundingMinor: -2 });
    const view = render(sheet({ store, local }));
    await waitFor(() => expect(figures()).toEqual([money(0), `−${money(252)}`]));
    expect(screen.getByTestId('order-refunds').textContent).toContain('Awaiting store');
    view.rerender(sheet({ local, store: { ...store, refunds: [unitRefund('refund_01', 252, 2)] } }));
    await waitFor(() => expect(screen.getByTestId('order-refunds').textContent).not.toContain('Awaiting store'));
    expect(figures()).toEqual([money(0), `−${money(252)}`]);
  });
});
