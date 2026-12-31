// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createRxDatabase, randomToken, type RxCollection, type RxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PortalHost } from '@tallyui/primitives';
import {
  formatMoney, type OrderRefundEnvelope, type ServerCapabilities, type StoreOrder, type StoreOrderPage, type SyncContext,
} from '@tallyui/core';
import {
  addPosRefundCollection, createOrderBuilder, finalizeOrder, type PosOrder, type PosRefund, type PosRefundCollection, type TransportOutcome,
} from '@tallyui/pos';
import OrdersScreen from '../components/orders-screen';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { defaultStorage, REGISTER_ID_KEY, type Session } from '../lib/session';
import { saveCachedSettings } from '../lib/store-settings';
import { REFUND_QUOTE_DEBOUNCE_MS } from '../lib/refund-quote';
import { useNetworkOnline } from '../lib/use-network-online';
import { passConfirmGuard } from './refund-confirm-guard';
import { openRegisterFixture } from './register-fixture';
import { setWindowWidth } from './window-width';

// Row 84: Orders opens a sale another till took in the store sheet, which refunds it through the till's own refund form.
const { sessionState, listOrders, getOrders } = vi.hoisted(() => ({
  sessionState: { session: null as Session | null, reportUnauthorized: vi.fn() },
  listOrders: vi.fn<(context: SyncContext, query: unknown) => Promise<StoreOrderPage>>(),
  getOrders: vi.fn<(context: SyncContext, ids: readonly string[]) => Promise<StoreOrder[]>>(),
}));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('expo-router', () => ({
  Redirect: ({ href }: { href: string }) => <span>redirect:{href}</span>,
  router: { replace: vi.fn(), push: vi.fn(), dismissTo: vi.fn(), setParams: vi.fn() }, usePathname: () => '/orders',
  useLocalSearchParams: () => ({}),
  Stack: { Screen: () => null },
}));
vi.mock('expo-linking', () => ({ openURL: vi.fn().mockResolvedValue(true) }));
vi.mock('../lib/pos-connector', async (original) => ({
  ...await original<typeof import('../lib/pos-connector')>(), createPosConnector: () => ({ id: 'medusa', listOrders, getOrders }),
}));
vi.mock('../lib/session-context', () => ({ useSession: () => sessionState }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(), useOutboxOrders: vi.fn(() => null) }));
vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: vi.fn(() => true) }));
vi.mock('../lib/register-context', async (original) => ({
  ...await original<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));

const REFUND_ON = { orderRefund: 1, pluginContract: 7 } as ServerCapabilities;
const ROUNDING_V2 = { orderRefund: 2, pluginContract: 10, cashRounding: true } as ServerCapabilities;
const send = vi.fn<(batch: OrderRefundEnvelope[]) => Promise<TransportOutcome>>();
let db: RxDatabase;
let refunds: PosRefundCollection;

// Till B's sale of one 12.00 line, paid in cash, as the store's reread (ids=) returns it: sold figures and refunds' lines.
const sale: StoreOrder = {
  id: 'order_1', reference: '1001', clientOrderId: 'till-b-sale', status: 'completed', placedAt: '2026-11-30T09:00:00.000Z', currency: 'EUR',
  pricesIncludeTax: false, customer: null, fees: [], shipping: [], coupons: [], taxLines: [], discountMinor: 0, discountTaxMinor: 0,
  lines: [{ id: 'line_1', clientLineId: 'till-b-line', name: 'Blue shirt', quantity: 1, subtotalMinor: 1200, subtotalTaxMinor: 0,
    totalMinor: 1200, taxMinor: 0, soldTotalMinor: 1200, soldTaxMinor: 0 }],
  taxMinor: 0, totalMinor: 1200, payments: [{ id: 'pay_1', method: 'pp_system_default', kind: 'cash', amountMinor: 1200 }], refunds: [],
};
// The list's copy of the same order: no sold figures, so a form built from it refuses.
const listed = (order: StoreOrder): StoreOrder => ({ ...order,
  lines: order.lines.map(({ soldTotalMinor: _sold, soldTaxMinor: _tax, ...line }) => line) });
const money = (amount: number) => formatMoney({ amount, currency: 'EUR' });
const sent = (call = 0) => send.mock.calls[call][0][0];
const applied = (batch: OrderRefundEnvelope[]): TransportOutcome => {
  const totalMinor = batch[0].payload.totalMinor;
  return { kind: 'results', results: [{ id: batch[0].id, status: 'applied',
    refund: { totalMinor, byMethod: { cash: totalMinor }, refunds: [{ id: 'tref_1:0', paymentId: 'pay_1', totalMinor, state: 'succeeded' }] } }] };
};

// ae13: a same-channel web order, no till's sale: Medusa's item lines, paid online, refunded to its own payment (contract 20).
const OWN_PAYMENT = { orderRefund: 2, pluginContract: 20 } as ServerCapabilities;
const { clientOrderId: _till, ...webSale } = sale;
const web: StoreOrder = { ...webSale, lines: webSale.lines.map(({ clientLineId: _line, ...line }) => line),
  payments: [{ id: 'pay_1', method: 'pp_stripe_stripe', amountMinor: 1200 }] };
// The plugin's own fixture (price.unit.spec.ts:94-98): three one-unit lines at 0.99 ex 19%, net 99 + tax 19 each, paid 3.53.
const webLine = (id: string, netMinor = 99, taxMinor = 19): StoreOrder['lines'][number] => ({ id, name: `Item ${id}`, quantity: 1,
  subtotalMinor: netMinor, subtotalTaxMinor: taxMinor, totalMinor: netMinor, taxMinor, soldTotalMinor: netMinor, soldTaxMinor: taxMinor });
const webThree = (paid = 353, net = 99, tax = 19): StoreOrder => ({ ...web, taxMinor: 3 * tax, totalMinor: paid,
  lines: ['ordli_a', 'ordli_b', 'ordli_c'].map((id) => webLine(id, net, tax)), payments: [{ id: 'pay_1', method: 'pp_stripe', amountMinor: paid }] });
// The plugin's answer for an own-payment refund: no till tender (byMethod {}), the whole total on the order's payment.
const ownApplied = (batch: OrderRefundEnvelope[]): TransportOutcome => {
  const totalMinor = batch[0].payload.totalMinor;
  return { kind: 'results', results: [{ id: batch[0].id, status: 'applied', refund: { totalMinor, byMethod: {}, ownPaymentMinor: totalMinor,
    refunds: [{ id: `ref_${send.mock.calls.length}`, paymentId: 'pay_1', totalMinor, state: 'succeeded' }] } }] };
};
// Serves the web order's reread as the store would after each applied refund: its lines land with the server's net and tax.
function serveWeb(first: StoreOrder, landed: (lineId: string) => { netMinor: number; taxMinor: number }) {
  let current = first;
  listOrders.mockResolvedValue({ orders: [listed(first)], hasMore: false });
  getOrders.mockImplementation(async (_context, ids) => (ids.includes(current.id) ? [current] : []));
  send.mockImplementation(async (batch) => {
    const { lines, totalMinor } = batch[0].payload;
    current = { ...current, refunds: [...current.refunds, { id: `refund_${current.refunds.length + 1}`, amountMinor: totalMinor,
      lines: lines.map(({ orderLineId, quantity }) => ({ orderLineId, quantity, ...landed(orderLineId) })) }] };
    return ownApplied(batch);
  });
}

// A negative check waits out the records' first emission and the reread before it looks for Refund.
const settled = () => new Promise((resolve) => setTimeout(resolve, 50));
async function openStoreSheet(order: StoreOrder, list = listed(order)) {
  listOrders.mockResolvedValue({ orders: [list], hasMore: false });
  getOrders.mockImplementation(async (_context, ids) => (ids.includes(order.id) ? [order] : []));
  render(<><OrdersScreen /><PortalHost /></>);
  fireEvent.click(await screen.findByRole('button', { name: `Open order #${order.reference}` }));
  return within(await screen.findByTestId('store-order-detail-sheet'));
}
const modal = async () => within(await screen.findByTestId('refund-modal'));
// TallyUI's OrderDetail names its Refund button order-detail-refund whatever the sheet's testID, as it does Re-open.
const openModal = async () => {
  fireEvent.click(await within(await screen.findByTestId('store-order-detail-sheet')).findByTestId('order-detail-refund'));
  return modal();
};
const plus = (form: Awaited<ReturnType<typeof modal>>, lineId: string, times = 1) => {
  fireEvent.click(within(form.getByTestId(`refund-qty-${lineId}`)).getByRole('button'));
  for (let press = 0; press < times; press++) fireEvent.click(screen.getByTestId('count-popover-step-up'));
  fireEvent.click(screen.getByTestId('count-popover-done'));
};
const submit = async (form: Awaited<ReturnType<typeof modal>>) => {
  fireEvent.change(form.getByTestId('refund-reason'), { target: { value: 'Damaged' } });
  await waitFor(() => expect(form.getByTestId('refund-submit').getAttribute('aria-disabled')).not.toBe('true'));
  fireEvent.click(form.getByTestId('refund-submit'));
  const confirm = await screen.findByTestId('refund-confirm');
  passConfirmGuard();
  fireEvent.click(confirm);
};
const record = (status: PosRefund['status'], lines: OrderRefundEnvelope['payload']['lines'], totalMinor: number): PosRefund => {
  const createdAt = '2026-11-30T10:00:00.000Z';
  return { id: 'refund-1', commandId: 'cmd-1', orderId: 'order_1', registerId: 'register-1', sessionId: 'session-1', status, createdAt, updatedAt: createdAt,
    envelope: { id: 'cmd-1', type: 'order.refund', version: 1, attempt: 1, deviceId: 'till-a', createdAt,
      payload: { clientRefundId: 'refund-1', orderId: 'order_1', clientOrderId: 'till-b-sale', registerId: 'register-1', sessionId: 'session-1',
        createdAt, lines, shippingMinor: 0, adjustmentMinor: 0, totalMinor, destination: 'cash', reason: 'Damaged' } },
    ...(status === 'applied' ? { result: { totalMinor, byMethod: { cash: totalMinor },
      refunds: [{ id: 'tref_1:0', paymentId: 'pay_1', totalMinor, state: 'succeeded' }] } } : {}) } as PosRefund;
};
const roundsCash = (increment?: string) => saveCachedSettings(defaultStorage(), 'https://store.test', {
  storeName: 'Store', currency: 'EUR', location: { id: 'sloc_1', name: 'Shop', countryCode: 'dk' },
  regions: [{ id: 'reg_1', name: 'Europe', ...(increment ? { cashRoundingIncrement: increment } : {}) }],
});

beforeEach(async () => {
  setWindowWidth(1024, 768);
  const data = new Map<string, string>([[REGISTER_ID_KEY, 'till-a']]);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  // The billing read goes to Medusa's /admin/orders through fetch; none reaches a network.
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ orders: [] }) })));
  sessionState.session = { baseUrl: 'https://store.test', email: 'admin@store.test', token: 't', capabilities: REFUND_ON };
  vi.mocked(useRegister).mockReturnValue({ ...openRegisterFixture(), commandTransport: () => ({ send }) });
  send.mockReset().mockImplementation(async (batch) => applied(batch));
  listOrders.mockReset();
  getOrders.mockReset();
  db = await createRxDatabase({ name: `refunds${randomToken(8)}`, multiInstance: false, storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }) });
  refunds = await addPosRefundCollection(db);
  // This till holds no copy of the sale: its own pos_orders is empty, its pos_refunds is the one the refund writes to.
  vi.mocked(useOutboxContext).mockReturnValue({
    orders: { database: { collections: { pos_refunds: refunds } } } as unknown as RxCollection<PosOrder>,
    state: { pending: 0, sending: false }, recent: [], savesInFlight: 0, stuckCommandIds: [],
    record: vi.fn(), flush: vi.fn().mockResolvedValue(undefined), requeue: vi.fn().mockResolvedValue(0), discard: vi.fn(),
    cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn().mockResolvedValue(false),
  } as unknown as ReturnType<typeof useOutboxContext>);
});
afterEach(async () => { cleanup(); await db.remove(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

describe('Refund a sale another till took (row 84)', () => {
  it('shows the provider name instead of its id in the read-only sheet', async () => {
    const sheet = await openStoreSheet({ ...sale, payments: [{ id: 'pay_1', method: 'pp_system_default', amountMinor: 1200 }] });
    expect(await sheet.findByText('Manual payment')).toBeTruthy();
    expect(sheet.queryByText('pp_system_default')).toBeNull();
  });

  it('shows the store order record and reference on JSON', async () => {
    const sheet = await openStoreSheet(sale);
    fireEvent.click(sheet.getByTestId('store-order-tab-json'));
    expect(sheet.getByTestId('store-order-json-toggle-root')).toBeTruthy();
    fireEvent.click(sheet.getByTestId('store-order-json-mode'));
    expect(JSON.parse(sheet.getByTestId('store-order-json-raw').textContent!).reference).toBe(sale.reference);
    expect(sheet.getByText(`Order #${sale.reference}`).closest('[role="tabpanel"]')).toBeNull();
  });

  it('opens the next store order on View after JSON was left open', async () => {
    const nextSale: StoreOrder = { ...sale, id: 'order_2', reference: '1002', clientOrderId: 'till-b-sale-2',
      lines: [{ ...sale.lines[0], name: 'Green scarf' }] };
    const orders = [sale, nextSale];
    listOrders.mockResolvedValue({ orders: orders.map(listed), hasMore: false });
    getOrders.mockImplementation(async (_context, ids) => orders.filter((order) => ids.includes(order.id)));
    render(<><OrdersScreen /><PortalHost /></>);

    fireEvent.click(await screen.findByRole('button', { name: `Open order #${sale.reference}` }));
    const firstSheet = within(await screen.findByTestId('store-order-detail-sheet'));
    fireEvent.click(firstSheet.getByTestId('store-order-tab-json'));
    expect(firstSheet.getByTestId('store-order-json')).toBeTruthy();
    fireEvent.click(firstSheet.getByTestId('store-order-dismiss'));
    await waitFor(() => expect(screen.queryByTestId('store-order-detail-sheet')).toBeNull());

    fireEvent.click(await screen.findByRole('button', { name: `Open order #${nextSale.reference}` }));
    const nextSheet = within(await screen.findByTestId('store-order-detail-sheet'));
    expect(nextSheet.queryByTestId('store-order-json')).toBeNull();
    const line = within(nextSheet.getByTestId('order-detail-line-0'));
    expect(line.getByText('Green scarf')).toBeTruthy();
    expect(line.getByText('1')).toBeTruthy();
  });

  it('another till\'s cash sale is refunded through the same form', async () => {
    await openStoreSheet(sale);
    const form = await openModal();
    expect(form.queryByTestId('refund-destination-original_method')).toBeNull();
    plus(form, 'line_1');
    await submit(form);
    await waitFor(() => expect(screen.queryByTestId('refund-modal')).toBeNull());
    expect(send).toHaveBeenCalledTimes(1);
    expect(sent()).toMatchObject({ type: 'order.refund', version: 1, payload: { orderId: 'order_1', clientOrderId: 'till-b-sale',
      lines: [{ orderLineId: 'line_1', quantity: 1 }], totalMinor: 1200, destination: 'cash', registerId: 'register-1', sessionId: 'session-1' } });
    expect(sent().payload).not.toHaveProperty('cashRoundingMinor');
    expect((await refunds.findOne(sent().payload.clientRefundId).exec())?.status).toBe('applied');
  });

  it('another till\'s card sale offers its original method', async () => {
    await openStoreSheet({ ...sale, payments: [{ ...sale.payments[0], kind: 'external' }] });
    const form = await openModal();
    expect(form.getByTestId('refund-destination-original_method').textContent).toBe('Refund to Card terminal');
  });

  it('a split sale offers the original method', async () => {
    await openStoreSheet({ ...sale, payments: [{ id: 'pay_1', method: 'pp_system_default', amountMinor: 600 },
      { id: 'pay_2', method: 'pp_system_default', amountMinor: 600 }] });
    const form = await openModal();
    expect(form.getByTestId('refund-destination-original_method').textContent).toBe('Refund to Card terminal');
  });

  it('a store that rounds cash: no refund without the sale\'s rounding', async () => {
    sessionState.session = { ...sessionState.session!, capabilities: ROUNDING_V2 };
    roundsCash('0.05');
    const sheet = await openStoreSheet(sale);
    await waitFor(() => expect(getOrders).toHaveBeenCalled());
    await settled();
    expect((await sheet.findByTestId('store-order-refund-admin')).textContent)
      .toBe("This sale's cash rounding isn't known on this till. Refund it in Medusa Admin.");
    expect(sheet.queryByTestId('order-detail-refund')).toBeNull();
  });

  it('a store that rounds cash with no cached settings: refused, not refunded at R = 0', async () => {
    sessionState.session = { ...sessionState.session!, capabilities: ROUNDING_V2 };
    const sheet = await openStoreSheet(sale);
    await waitFor(() => expect(getOrders).toHaveBeenCalled());
    await settled();
    expect((await sheet.findByTestId('store-order-refund-admin')).textContent)
      .toBe("This sale's cash rounding isn't known on this till. Refund it in Medusa Admin.");
    expect(sheet.queryByTestId('order-detail-refund')).toBeNull();
  });

  it('with the sale\'s rounding known, the last units hand it back', async () => {
    sessionState.session = { ...sessionState.session!, capabilities: ROUNDING_V2 };
    roundsCash('0.05');
    // 11.98 rang up, 12.00 taken in cash: the store's copy carries R = 2.
    const rounded: StoreOrder = { ...sale, cashRoundingMinor: 2, totalMinor: 1198, payments: [{ ...sale.payments[0], amountMinor: 1198 }],
      lines: [{ ...sale.lines[0], subtotalMinor: 1198, totalMinor: 1198, soldTotalMinor: 1198 }] };
    const sheet = await openStoreSheet(rounded);
    const form = await openModal();
    expect(sheet.queryByTestId('store-order-refund-admin')).toBeNull();
    plus(form, 'line_1');
    expect(form.getByTestId('refund-total').textContent).toBe(money(1200));
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent()).toMatchObject({ version: 2, payload: { totalMinor: 1200, cashRoundingMinor: 2, destination: 'cash' } });
  });

  it('capability on but no increment anywhere: refund offered', async () => {
    sessionState.session = { ...sessionState.session!, capabilities: ROUNDING_V2 };
    roundsCash();
    const sheet = await openStoreSheet(sale);
    const form = await openModal();
    expect(sheet.queryByTestId('store-order-refund-admin')).toBeNull();
    plus(form, 'line_1');
    expect(form.getByTestId('refund-total').textContent).toBe(money(1200));
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent()).toMatchObject({ version: 2, payload: { totalMinor: 1200 } });
    expect(sent().payload).not.toHaveProperty('cashRoundingMinor');
  });

  it('below contract 20 a web order says to refund it in Medusa Admin', async () => {
    for (const capabilities of [REFUND_ON, { orderRefund: 2, pluginContract: 19 }] as ServerCapabilities[]) {
      sessionState.session = { ...sessionState.session!, capabilities };
      // Listed with its sold figures, so only the missing clientOrderId keeps Refund away.
      const sheet = await openStoreSheet(web, web);
      expect((await sheet.findByTestId('store-order-refund-admin')).textContent).toBe('Refund it in Medusa Admin.');
      await settled();
      expect(sheet.queryByTestId('order-detail-refund')).toBeNull();
      cleanup();
    }
  });

  it('a refund sent without an answer resumes from the store sheet', async () => {
    await refunds.insert(record('pending', [{ orderLineId: 'line_1', quantity: 1, restock: true }], 1200));
    const sheet = await openStoreSheet(sale);
    expect(await screen.findByTestId('order-refund-dialog')).toBeTruthy();
    await settled();
    expect(sheet.queryByTestId('order-detail-refund')).toBeNull();
  });

  it('an applied refund the store has not landed holds Refund', async () => {
    const twoUnits: StoreOrder = { ...sale, totalMinor: 2400, payments: [{ ...sale.payments[0], amountMinor: 2400 }],
      lines: [{ ...sale.lines[0], quantity: 2, subtotalMinor: 2400, totalMinor: 2400, soldTotalMinor: 2400 }] };
    await refunds.insert(record('applied', [{ orderLineId: 'line_1', quantity: 1, restock: true }], 1200));
    const sheet = await openStoreSheet(twoUnits);
    expect((await sheet.findByTestId('store-order-detail-refunded')).textContent).toBe(`−${money(1200)}`);
    await waitFor(() => expect(getOrders).toHaveBeenCalled());
    await settled();
    expect(sheet.queryByTestId('order-detail-refund')).toBeNull();
    expect(sheet.queryByTestId('store-order-refund-admin')).toBeNull();
  });

  it('row 7: a landed refund with lines shows Net Payment from the payments and the Refunds section', async () => {
    const twoUnits: StoreOrder = { ...sale, totalMinor: 2400, payments: [{ ...sale.payments[0], amountMinor: 2400 }],
      lines: [{ ...sale.lines[0], quantity: 2, subtotalMinor: 2400, totalMinor: 2400, soldTotalMinor: 2400 }],
      refunds: [{ id: 'refund_01', amountMinor: 1200, reason: 'Damaged', lines: [{ orderLineId: 'line_1', quantity: 1, netMinor: 1200, taxMinor: 0 }] }] };
    const sheet = await openStoreSheet(twoUnits);
    expect((await sheet.findByTestId('store-order-detail-refunded')).textContent).toBe(`−${money(1200)}`);
    const deduction = sheet.getByTestId('store-order-detail-net-payment-refund').textContent;
    expect(deduction).toBe(`−${money(1200)}`);
    expect(deduction).toBe(sheet.getByTestId('store-order-detail-refunded').textContent);
    expect(sheet.getByTestId('store-order-detail-net-payment').textContent).toBe(money(1200));
    expect(sheet.getByTestId('order-detail-status').textContent).toBe('Partially refunded');
    expect(sheet.getByTestId('store-order-refunds-summary').textContent).toBe(`1 refund · −${money(1200)}`);
    expect(sheet.getByTestId('store-order-refunds-card-0-amount').textContent).toBe(`−${money(1200)}`);
    expect(sheet.getByTestId('store-order-refunds-card-0-reason').textContent).toBe('“Damaged”');
    expect(sheet.getByTestId('store-order-refunds-card-0-line-0').textContent).toBe(`Blue shirt−1${money(0)}−${money(1200)}`);
  });

  it('row 11: the exact capture 2.48 with an emptying refund of 2.50 (R 2) awaiting the store: Net 0.00, Refund −2.48', async () => {
    const rounded: StoreOrder = { ...sale, cashRoundingMinor: 2, totalMinor: 248, payments: [{ ...sale.payments[0], amountMinor: 248 }],
      lines: [{ ...sale.lines[0], subtotalMinor: 248, totalMinor: 248, soldTotalMinor: 248 }] };
    const emptying = record('applied', [{ orderLineId: 'line_1', quantity: 1, restock: true }], 250);
    await refunds.insert({ ...emptying, envelope: { ...emptying.envelope, payload: { ...emptying.envelope.payload, cashRoundingMinor: 2 } } } as PosRefund);
    const sheet = await openStoreSheet(rounded);
    expect((await sheet.findByTestId('store-order-detail-refunded')).textContent).toBe(`−${money(248)}`);
    expect(sheet.getByTestId('store-order-detail-net-payment').textContent).toBe(money(0));
    expect(sheet.getByTestId('order-detail-status').textContent).not.toBe('Partially refunded');
    expect(sheet.getByTestId('store-order-refunds-card-0-amount').textContent).toBe(`−${money(248)}`);
  });

  it('below the refund capability nothing is offered', async () => {
    for (const capabilities of [{ orderRefund: 0, pluginContract: 7 }, { orderRefund: 1, pluginContract: 6 }] as ServerCapabilities[]) {
      sessionState.session = { ...sessionState.session!, capabilities };
      const sheet = await openStoreSheet(sale);
      await sheet.findByTestId('store-order-detail');
      await settled();
      expect(sheet.queryByTestId('order-detail-refund')).toBeNull();
      expect(sheet.queryByTestId('store-order-refund-admin')).toBeNull();
      cleanup();
    }
  });
});

describe('A same-channel web order refunds to its own payment (ae13, contract 20)', () => {
  beforeEach(() => {
    sessionState.session = { ...sessionState.session!, capabilities: OWN_PAYMENT };
    vi.mocked(useNetworkOnline).mockReturnValue(true);
  });
  const sheet = () => within(screen.getByTestId('store-order-detail-sheet'));
  const closed = () => waitFor(() => expect(screen.queryByTestId('refund-modal')).toBeNull());

  it('a web order refunds in full to its own payment only', async () => {
    await openStoreSheet(web);
    const form = await openModal();
    expect(form.getByTestId('refund-destination-only').textContent).toBe('Refund to Stripe');
    expect(form.queryByTestId('refund-destination-cash')).toBeNull();
    expect(form.queryByTestId('refund-destination-original_method')).toBeNull();
    plus(form, 'line_1');
    expect(form.getByTestId('refund-total').textContent).toBe(money(1200));
    await submit(form);
    await closed();
    expect(sent()).toMatchObject({ type: 'order.refund', version: 2, payload: { orderId: 'order_1', lines: [{ orderLineId: 'line_1', quantity: 1 }],
      totalMinor: 1200, destination: 'original_method' } });
    expect(sent().payload.clientOrderId).toBeUndefined();
    expect(sent().payload).not.toHaveProperty('cashRoundingMinor');
    expect(sent().payload.adjustmentMinor).toBe(0);
  });

  it('a web order refunds part, then the rest, then offers no Refund', async () => {
    const twoUnits: StoreOrder = { ...web, totalMinor: 2400, payments: [{ ...web.payments[0], amountMinor: 2400 }],
      lines: [{ ...web.lines[0], quantity: 2, subtotalMinor: 2400, totalMinor: 2400, soldTotalMinor: 2400 }] };
    serveWeb(twoUnits, () => ({ netMinor: 1200, taxMinor: 0 }));
    render(<><OrdersScreen /><PortalHost /></>);
    fireEvent.click(await screen.findByRole('button', { name: 'Open order #1001' }));
    let form = await openModal();
    plus(form, 'line_1');
    await submit(form);
    await closed();
    // The store's copy now carries the first refund: the second form offers the one unit left.
    form = await openModal();
    plus(form, 'line_1', 2);
    expect(within(form.getByTestId('refund-qty-line_1')).getByText('1')).toBeTruthy();
    expect(form.getByTestId('refund-total').textContent).toBe(money(1200));
    await submit(form);
    await closed();
    expect(send.mock.calls.map(([batch]) => batch[0].payload)).toMatchObject([
      { lines: [{ orderLineId: 'line_1', quantity: 1 }], totalMinor: 1200, destination: 'original_method' },
      { lines: [{ orderLineId: 'line_1', quantity: 1 }], totalMinor: 1200, destination: 'original_method' }]);
    await waitFor(() => expect(sheet().getByTestId('store-order-detail-refunded').textContent).toBe(`−${money(2400)}`));
    await settled();
    expect(sheet().queryByTestId('order-detail-refund')).toBeNull();
    expect(sheet().queryByTestId('store-order-refund-admin')).toBeNull();
  });

  it("own-payment totals equal the server's: partial 118, last units 235, full 353", async () => {
    // The server's lines after its refunds: a and b at 99 + 19, c's net 98 carries the −1 share (price.unit.spec.ts:105-109).
    serveWeb(webThree(), (lineId) => ({ netMinor: lineId === 'ordli_c' ? 98 : 99, taxMinor: 19 }));
    render(<><OrdersScreen /><PortalHost /></>);
    fireEvent.click(await screen.findByRole('button', { name: 'Open order #1001' }));
    let form = await openModal();
    plus(form, 'ordli_a');
    // Partial: line a alone is the per-line 118, no share (R2b, price.unit.spec.ts).
    expect(form.getByTestId('refund-total').textContent).toBe(money(118));
    expect(form.queryByTestId('refund-remainder')).toBeNull();
    await submit(form);
    await closed();
    form = await openModal();
    plus(form, 'ordli_b');
    plus(form, 'ordli_c');
    // Last units: b + c after a 118 refund is 235, the share −1 on c's net (R2b, price.unit.spec.ts).
    expect(form.getByTestId('refund-remainder').textContent).toBe(money(-1));
    expect(form.getByTestId('refund-total').textContent).toBe(money(235));
    await submit(form);
    await closed();
    expect(send.mock.calls.map(([batch]) => batch[0].payload.totalMinor)).toEqual([118, 235]);
    cleanup();
    send.mockClear();
    // Full: a + b + c on a fresh order is the payment, 353 (R1, price.unit.spec.ts:101-115). Another id: this till's records hold order_1's.
    serveWeb({ ...webThree(), id: 'order_2', reference: '1002' }, () => ({ netMinor: 99, taxMinor: 19 }));
    render(<><OrdersScreen /><PortalHost /></>);
    fireEvent.click(await screen.findByRole('button', { name: 'Open order #1002' }));
    form = await openModal();
    for (const id of ['ordli_a', 'ordli_b', 'ordli_c']) plus(form, id);
    expect(form.getByTestId('refund-total').textContent).toBe(money(353));
    await submit(form);
    await closed();
    expect(sent().payload).toMatchObject({ totalMinor: 353, adjustmentMinor: 0, destination: 'original_method' });
    expect(sent().payload).not.toHaveProperty('cashRoundingMinor');
  });

  it("own-payment share on tax shows and submits the server's 2", async () => {
    // Three lines at net 0, tax 1, paid 2: no net covers −1, so the server puts it on the largest gross line's tax (price.ts:150-155).
    serveWeb(webThree(2, 0, 1), () => ({ netMinor: 0, taxMinor: 1 }));
    render(<><OrdersScreen /><PortalHost /></>);
    fireEvent.click(await screen.findByRole('button', { name: 'Open order #1001' }));
    const form = await openModal();
    for (const id of ['ordli_a', 'ordli_b', 'ordli_c']) plus(form, id);
    expect(form.getByTestId('refund-total').textContent).toBe(money(2));
    await submit(form);
    await closed();
    expect(sent().payload.totalMinor).toBe(2);
  });

  it('a web order refunded in Admin says to refund the rest in Medusa Admin', async () => {
    const sheetView = await openStoreSheet({ ...web, refunds: [{ id: 'refund_admin', amountMinor: 600 }] });
    expect((await sheetView.findByTestId('store-order-refund-admin')).textContent).toBe('Refund it in Medusa Admin.');
    await settled();
    expect(sheetView.queryByTestId('order-detail-refund')).toBeNull();
  });

  it.each([
    ['nothing_to_refund', "This order's payment has no captured money to refund."],
    ['order_state', "This sale was paid through pp_stripe_stripe, which the till can't refund. Refund it in Medusa Admin."],
  ])("the store's refusal of a web refund shows as its sentence (%s)", async (code, message) => {
    send.mockImplementation(async (batch) => ({ kind: 'results', results: [{ id: batch[0].id, status: 'rejected', error: { code, message } }] }));
    await openStoreSheet(web);
    const form = await openModal();
    plus(form, 'line_1');
    await submit(form);
    expect((await form.findByTestId('refund-error')).textContent).toBe(message);
    expect(screen.queryByTestId('refund-modal')).not.toBeNull();
    expect((await refunds.findOne(sent().payload.clientRefundId).exec())?.status).not.toBe('applied');
  });

  it("offline, a web order's refund cannot be confirmed", async () => {
    vi.mocked(useNetworkOnline).mockReturnValue(false);
    await openStoreSheet(web);
    const form = await openModal();
    plus(form, 'line_1');
    fireEvent.change(form.getByTestId('refund-reason'), { target: { value: 'Damaged' } });
    expect(form.getByTestId('refund-offline-reason')).toBeTruthy();
    expect(form.getByTestId('refund-submit').getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(form.getByTestId('refund-submit'));
    await settled();
    expect(screen.queryByTestId('refund-confirm')).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('a web order with cash rounding is refused by the form', async () => {
    await openStoreSheet({ ...web, cashRoundingMinor: 2 });
    const form = await openModal();
    plus(form, 'line_1');
    fireEvent.change(form.getByTestId('refund-reason'), { target: { value: 'Damaged' } });
    expect(form.getByTestId('refund-invalid').textContent).toBe('This order has cash rounding, so it cannot be refunded to its own payment only.');
    expect(form.getByTestId('refund-submit').getAttribute('aria-disabled')).toBe('true');
    expect(send).not.toHaveBeenCalled();
  });

  // A3: a till sale (clientOrderId) keeps the till refund form at contract 20, never the own-payment one.
  it("contract 20: another till sale's cash is refunded through the till form", async () => {
    await openStoreSheet(sale);
    const form = await openModal();
    // A cash-only sale has no original method, so TallyUI draws no destination picker: cash is the one destination.
    expect(form.queryByTestId('refund-destination-original_method')).toBeNull();
    expect(form.queryByTestId('refund-destination-only')).toBeNull();
    plus(form, 'line_1');
    expect(form.getByTestId('refund-total').textContent).toBe(money(1200));
    await submit(form);
    await closed();
    expect(send).toHaveBeenCalledTimes(1);
    expect(sent()).toMatchObject({ type: 'order.refund', payload: { orderId: 'order_1', clientOrderId: 'till-b-sale',
      lines: [{ orderLineId: 'line_1', quantity: 1 }], totalMinor: 1200, destination: 'cash' } });
  });

  it("contract 20: another till sale's card offers its original method", async () => {
    await openStoreSheet({ ...sale, payments: [{ ...sale.payments[0], kind: 'external' }] });
    const form = await openModal();
    expect(form.getByTestId('refund-destination-original_method').textContent).toBe('Refund to Card terminal');
    expect(form.getByTestId('refund-destination-cash').textContent).toBe('Refund via cash');
    expect(form.queryByTestId('refund-destination-only')).toBeNull();
  });

  it("contract 20: a rounded till sale's last units hand its rounding back", async () => {
    sessionState.session = { ...sessionState.session!, capabilities: { ...OWN_PAYMENT, cashRounding: true } };
    roundsCash('0.05');
    // 11.98 rang up, 12.00 taken in cash: the store's copy carries R = 2.
    const rounded: StoreOrder = { ...sale, cashRoundingMinor: 2, totalMinor: 1198, payments: [{ ...sale.payments[0], amountMinor: 1198 }],
      lines: [{ ...sale.lines[0], subtotalMinor: 1198, totalMinor: 1198, soldTotalMinor: 1198 }] };
    const sheetView = await openStoreSheet(rounded);
    const form = await openModal();
    expect(sheetView.queryByTestId('store-order-refund-admin')).toBeNull();
    plus(form, 'line_1');
    expect(form.getByTestId('refund-total').textContent).toBe(money(1200));
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent()).toMatchObject({ payload: { clientOrderId: 'till-b-sale', totalMinor: 1200, cashRoundingMinor: 2, destination: 'cash' } });
  });
});

describe('An open refund form whose order leaves page 1 (#647)', () => {
  // Page 1 lists the order until a test empties it; Refresh reads page 1 again, as a sale or refund applying does.
  let page: StoreOrder[] = [];
  const serve = (order: StoreOrder) => {
    page = [listed(order)];
    listOrders.mockImplementation(async () => ({ orders: page, hasMore: false, total: page.length }));
    getOrders.mockImplementation(async (_context, ids) => (ids.includes(order.id) ? [order] : []));
  };
  const fill = (form: Awaited<ReturnType<typeof modal>>) => {
    plus(form, 'line_1');
    fireEvent.change(form.getByTestId('refund-reason'), { target: { value: 'Damaged' } });
  };
  const dropOffPage1 = async () => {
    page = [];
    fireEvent.click(screen.getByTestId('orders-refresh'));
    await waitFor(() => expect(screen.getByTestId('orders-count').textContent).toBe('Showing 0 of 0'));
  };
  const expectEntries = () => {
    expect(screen.queryByTestId('refund-modal')).not.toBeNull();
    expect(within(screen.getByTestId('refund-qty-line_1')).getByText('1')).toBeTruthy();
    expect((screen.getByTestId('refund-reason') as HTMLInputElement).value).toBe('Damaged');
  };

  it('another till\'s order keeps its store sheet and the form\'s entries', async () => {
    serve(sale);
    render(<><OrdersScreen /><PortalHost /></>);
    fireEvent.click(await screen.findByRole('button', { name: `Open order #${sale.reference}` }));
    fill(await openModal());
    await dropOffPage1();
    expect(screen.queryByTestId('store-order-detail-sheet')).not.toBeNull();
    expectEntries();
  });

  it('this till\'s own sale keeps its sheet and the form\'s entries', async () => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
    builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
    builder.addPayment({ method: 'cash', amountMinor: 1200 });
    const own: PosOrder = { ...finalizeOrder(builder.getSnapshot()), syncStatus: 'applied' };
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent: [own] });
    serve({ ...sale, clientOrderId: own.id, lines: [{ ...sale.lines[0], clientLineId: own.lines[0].id }] });
    render(<><OrdersScreen /><PortalHost /></>);
    fireEvent.click(await screen.findByRole('button', { name: /^Open order / }));
    fireEvent.click(await within(await screen.findByTestId('order-detail-sheet')).findByTestId('order-detail-refund'));
    fill(await modal());
    await dropOffPage1();
    expect(screen.queryByTestId('order-detail-sheet')).not.toBeNull();
    expectEntries();
  });

  it('a second refund of an order that left page 1 keeps the total as sold, on the sheet and its reprint', async () => {
    // 3 hats at 2.00 + 25% tax, 7.50 paid. Medusa's live figures cover the hats not returned; the reread adds the sold ones.
    const rate = { code: 'DK25', ratePpm: 250_000 };
    const hats = (returned: number): StoreOrder => {
      const [net, tax] = [(3 - returned) * 200, (3 - returned) * 50];
      return { ...sale, taxLines: [{ label: 'VAT', ...rate, amountMinor: tax }], taxMinor: tax, totalMinor: net + tax,
        lines: [{ ...sale.lines[0], name: 'Hat', quantity: 3, subtotalMinor: net, subtotalTaxMinor: tax, totalMinor: net, taxMinor: tax,
          soldTotalMinor: 600, soldTaxMinor: 150, returnedQuantity: returned, taxLines: [{ ...rate, amountMinor: 150 }] }],
        payments: [{ ...sale.payments[0], amountMinor: 750 }], refunds: Array.from({ length: returned }, (_, index) => ({
          id: `ref_${index + 1}`, amountMinor: 250, lines: [{ orderLineId: 'line_1', quantity: 1, netMinor: 200, taxMinor: 50 }] })) };
    };
    const first = hats(1);
    serve(first);
    const { returnedQuantity: _returned, ...line } = page[0].lines[0];
    page = [{ ...page[0], lines: [{ ...line, taxLines: [{ ...rate, amountMinor: 100 }] }], refunds: [{ id: 'ref_1', amountMinor: 250 }] }];
    send.mockImplementation(async (batch) => {
      page = [];
      getOrders.mockResolvedValue([hats(2)]);
      return applied(batch);
    });
    render(<><OrdersScreen /><PortalHost /></>);
    fireEvent.click(await screen.findByRole('button', { name: 'Open order #1001' }));
    const form = await openModal();
    plus(form, 'line_1');
    await submit(form);
    await waitFor(() => expect(screen.queryByTestId('refund-modal')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('orders-count').textContent).toBe('Showing 0 of 0'));
    await waitFor(() => expect(screen.getByTestId('store-order-detail-refunded').textContent).toBe(`−${money(500)}`));
    await settled();
    expect(screen.getByTestId('order-detail-total').textContent).toContain(money(750));
    fireEvent.click(screen.getByTestId('order-detail-receipt'));
    const reprint = await screen.findByTestId('store-order-receipt-view');
    const labels = Array.from(reprint.querySelectorAll('[aria-label]'), (row) => row.getAttribute('aria-label'));
    expect(labels.filter((label) => label?.startsWith('Total'))).toEqual([`Total: ${money(750)}`]);
  });

  it('a price edited since the last good read is drawn from the list copy, not from that older read', async () => {
    // 2 hats, 7.50 paid, 1 returned. Admin then edits the price to 9.00, page 1 lists that, and the sheet's own new read fails.
    const priced = (net: number): StoreOrder => ({ ...sale, totalMinor: net,
      lines: [{ ...sale.lines[0], name: 'Hat', quantity: 2, subtotalMinor: net, totalMinor: net, soldTotalMinor: 2 * net, soldTaxMinor: 0, returnedQuantity: 1 }],
      payments: [{ ...sale.payments[0], amountMinor: 750 }] });
    serve(priced(375));
    render(<><OrdersScreen /><PortalHost /></>);
    fireEvent.click(await screen.findByRole('button', { name: 'Open order #1001' }));
    await settled();
    expect(screen.getByTestId('order-detail-total').textContent).toContain(money(750));
    const { soldTotalMinor: _sold, soldTaxMinor: _tax, returnedQuantity: _returned, ...line } = priced(900).lines[0];
    page = [{ ...page[0], totalMinor: 900, lines: [line] }];
    getOrders.mockRejectedValue(new Error('offline'));
    const reads = getOrders.mock.calls.length;
    fireEvent.click(screen.getByTestId('orders-refresh'));
    await waitFor(() => expect(getOrders.mock.calls.length).toBeGreaterThan(reads));
    await settled();
    expect(screen.getByTestId('order-detail-total').textContent).toContain(money(900));
  });
});

describe("Another till's cash sale is refunded in cash", () => {
  // The store sends no kind on the payment; the till's own record of it arrives with the orders screen's row read.
  const kindless: StoreOrder = { ...sale, payments: [{ id: 'pay_1', method: 'pp_system_default', amountMinor: 1200 }] };
  const rowRead = (methods?: string[]) => ({ ok: true, status: 200, json: async () => ({ orders: [{ id: 'order_1',
    ...(methods ? { metadata: { tally_payments: methods.map((method) => ({ method })) } } : {}),
    payment_collections: [{ payments: [{ id: 'pay_1' }] }] }] }) });
  const quoted = { ok: true, status: 200, json: async () => ({ ok: true, totalMinor: 1200,
    lines: [{ orderLineId: 'line_1', quantity: 1, netMinor: 1200, taxMinor: 0, stockOnly: false }] }) };
  let rows: () => Promise<unknown>;
  let quotes: number;
  beforeEach(() => {
    rows = async () => rowRead(['cash']);
    quotes = 0;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url.includes('/refund-quote')) { quotes++; return Promise.resolve(quoted); }
      if (url.includes('/admin/orders?')) return rows();
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ orders: [] }) });
    }));
  });
  const paymentRow = (label: string) => waitFor(() =>
    expect(screen.getByTestId('store-order-detail-payment-pay_1').textContent).toContain(label));
  const expectCash = (form: Awaited<ReturnType<typeof modal>>) => {
    expect(form.queryByTestId('refund-destination-original_method')).toBeNull();
    expect(form.queryByTestId('refund-destination-cash')).toBeNull();
  };
  const expectPicker = (form: Awaited<ReturnType<typeof modal>>) => {
    const option = form.getByTestId('refund-destination-original_method');
    expect(option.textContent).toBe('Refund to Card terminal');
    expect(option.getAttribute('aria-pressed')).toBe('true');
  };
  const holdKinds = () => {
    let land = () => {};
    const answer = new Promise((resolve) => { land = () => resolve(rowRead(['cash'])); });
    rows = () => answer;
    return async () => { land(); await paymentRow('Cash'); };
  };

  it('S1: known as cash, the form has no picker and sends cash', async () => {
    await openStoreSheet(kindless);
    await paymentRow('Cash');
    const form = await openModal();
    expectCash(form);
    plus(form, 'line_1');
    // The button names the amount and the method once a reason is given.
    fireEvent.change(form.getByTestId('refund-reason'), { target: { value: 'Damaged' } });
    await waitFor(() => expect(form.getByTestId('refund-submit').textContent).toBe(`Refund ${money(1200)} in cash`));
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent().payload).toMatchObject({ totalMinor: 1200, destination: 'cash' });
  });

  it('S2: when the read of the kinds fails, the picker stays', async () => {
    rows = async () => { throw new Error('offline'); };
    await openStoreSheet(kindless);
    const form = await openModal();
    expectPicker(form);
    plus(form, 'line_1');
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent().payload).toMatchObject({ totalMinor: 1200, destination: 'original_method' });
  });

  it('S3: kinds that arrive under an open form change neither its choice nor its quote', async () => {
    sessionState.session = { ...sessionState.session!, capabilities: { orderRefund: 2, pluginContract: 28 } as ServerCapabilities };
    const land = holdKinds();
    await openStoreSheet(kindless);
    const form = await openModal();
    plus(form, 'line_1');
    await waitFor(() => expect(quotes).toBe(1));
    await land();
    await new Promise((resolve) => setTimeout(resolve, REFUND_QUOTE_DEBOUNCE_MS + 100));
    expectPicker(form);
    expect(quotes).toBe(1);
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent().payload).toMatchObject({ totalMinor: 1200, destination: 'original_method' });
  });

  it('S4: the form opened again uses the kinds that arrived', async () => {
    const land = holdKinds();
    await openStoreSheet(kindless);
    const form = await openModal();
    await land();
    expectPicker(form);
    fireEvent.click(form.getByTestId('refund-modal-dismiss'));
    await waitFor(() => expect(screen.queryByTestId('refund-modal')).toBeNull());
    expectCash(await openModal());
  });

  it.each(['the order leaves page 1', 'the next read has none'])('S5: kinds that go away leave an open form on cash (%s)', async (how) => {
    await openStoreSheet(kindless);
    await paymentRow('Cash');
    const form = await openModal();
    plus(form, 'line_1');
    rows = async () => rowRead();
    if (how === 'the order leaves page 1') listOrders.mockResolvedValue({ orders: [], hasMore: false, total: 0 });
    fireEvent.click(screen.getByTestId('orders-refresh'));
    if (how === 'the order leaves page 1') await waitFor(() => expect(screen.getByTestId('orders-count').textContent).toBe('Showing 0 of 0'));
    else await paymentRow('Manual payment');
    expectCash(form);
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent().payload.destination).toBe('cash');
  });

  const unsent = (order: StoreOrder) => {
    const base = record('unsent', [{ orderLineId: 'line_1', quantity: 1, restock: true }], 1200);
    return { ...base, envelope: { ...base.envelope, payload: { ...base.envelope.payload, clientOrderId: order.clientOrderId,
      destination: 'original_method' as const } } } as PosRefund;
  };

  it('S6: an unsent refund to the original method of a cash sale says Cash and sends what it stored', async () => {
    const stored = unsent(kindless);
    await refunds.insert(stored);
    await openStoreSheet(kindless);
    const dialog = within(await screen.findByTestId('order-refund-dialog'));
    await waitFor(() => expect(dialog.getByTestId('order-refund-destination').textContent).toBe('To Cash'));
    fireEvent.click(dialog.getByTestId('order-refund-confirm'));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent().payload).toEqual(stored.envelope.payload);
  });

  it('S7: the last units of a rounded cash sale hand its rounding back in cash', async () => {
    sessionState.session = { ...sessionState.session!, capabilities: ROUNDING_V2 };
    roundsCash('0.05');
    await openStoreSheet({ ...kindless, cashRoundingMinor: 2, totalMinor: 1198, payments: [{ ...kindless.payments[0], amountMinor: 1198 }],
      lines: [{ ...sale.lines[0], subtotalMinor: 1198, totalMinor: 1198, soldTotalMinor: 1198 }] });
    await paymentRow('Cash');
    const form = await openModal();
    expectCash(form);
    plus(form, 'line_1');
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent().payload).toMatchObject({ totalMinor: 1200, cashRoundingMinor: 2, destination: 'cash' });
  });

  it('S8: the last of two units refunds the rest in cash', async () => {
    await openStoreSheet({ ...kindless, totalMinor: 2400, payments: [{ ...kindless.payments[0], amountMinor: 2400 }],
      lines: [{ ...sale.lines[0], quantity: 2, subtotalMinor: 2400, totalMinor: 2400, soldTotalMinor: 2400 }],
      refunds: [{ id: 'ref_1', amountMinor: 1200, lines: [{ orderLineId: 'line_1', quantity: 1, netMinor: 1200, taxMinor: 0 }] }] });
    await paymentRow('Cash');
    const form = await openModal();
    expectCash(form);
    plus(form, 'line_1');
    await submit(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent().payload).toMatchObject({ lines: [{ orderLineId: 'line_1', quantity: 1 }], totalMinor: 1200, destination: 'cash' });
  });

  it("S9: a web order's refund names the payment as the sheet's payment row does", async () => {
    sessionState.session = { ...sessionState.session!, capabilities: OWN_PAYMENT };
    expect((await openStoreSheet(web)).getByText('Stripe')).toBeTruthy();
    expect((await openModal()).getByTestId('refund-destination-only').textContent).toBe('Refund to Stripe');
    cleanup();
    await refunds.insert(unsent(web));
    await openStoreSheet(web);
    expect((await screen.findByTestId('order-refund-destination')).textContent).toBe('To Stripe');
  });

  it('N5: a web order with two payments names the oldest in the form and in the resumed dialog', async () => {
    sessionState.session = { ...sessionState.session!, capabilities: { ...OWN_PAYMENT, pluginContract: 41 } };
    send.mockResolvedValueOnce({ kind: 'retry', reason: 'network' });
    await openStoreSheet({ ...web, payments: [{ id: 'pay_01B', method: 'pp_system_default', amountMinor: 900 },
      { id: 'pay_01A', method: 'pp_stripe_stripe', amountMinor: 300 }] });
    const form = await openModal();
    expect(form.getByTestId('refund-destination-only').textContent).toBe('Refund to Stripe');
    plus(form, 'line_1');
    fireEvent.change(form.getByTestId('refund-reason'), { target: { value: 'Damaged' } });
    await waitFor(() => expect(form.getByTestId('refund-submit').textContent).toContain('Stripe'));
    expect(form.getByTestId('refund-submit').textContent).not.toContain('Manual payment');
    await submit(form);
    expect((await screen.findByTestId('order-refund-destination')).textContent).toBe('To Stripe');
    expect(sent().payload).toMatchObject({ totalMinor: 1200, destination: 'original_method' });
  });
});
