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
import OrdersScreen from '../app/orders';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { defaultStorage, REGISTER_ID_KEY, type Session } from '../lib/session';
import { saveCachedSettings } from '../lib/store-settings';
import { openRegisterFixture } from './register-fixture';
import { setWindowWidth } from './window-width';

// Row 84: Orders opens a sale another till took in the store sheet, which refunds it through the till's own refund form.
const { sessionState, listOrders, getOrders } = vi.hoisted(() => ({
  sessionState: { session: null as Session | null, reportUnauthorized: vi.fn() },
  listOrders: vi.fn<(context: SyncContext, query: unknown) => Promise<StoreOrderPage>>(),
  getOrders: vi.fn<(context: SyncContext, ids: readonly string[]) => Promise<StoreOrder[]>>(),
}));
vi.mock('expo-router', () => ({
  Redirect: ({ href }: { href: string }) => <span>redirect:{href}</span>,
  router: { replace: vi.fn(), push: vi.fn(), dismissTo: vi.fn() }, usePathname: () => '/orders',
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
  for (let press = 0; press < times; press++) fireEvent.click(within(form.getByTestId(`refund-qty-${lineId}`)).getByText('+'));
};
const submit = async (form: Awaited<ReturnType<typeof modal>>) => {
  fireEvent.change(form.getByTestId('refund-reason'), { target: { value: 'Damaged' } });
  await waitFor(() => expect(form.getByTestId('refund-submit').getAttribute('aria-disabled')).not.toBe('true'));
  fireEvent.click(form.getByTestId('refund-submit'));
  fireEvent.click(await form.findByTestId('refund-confirm'));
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
    cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), isStored: vi.fn().mockResolvedValue(false),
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
    expect(within(sheet.getByRole('tabpanel')).getByText(`Order #${sale.reference}`)).toBeTruthy();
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
    expect(nextSheet.getByText('Green scarf x1')).toBeTruthy();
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

  it('a web order says to refund it in Medusa Admin', async () => {
    const { clientOrderId: _till, ...web } = sale;
    // Listed with its sold figures, so only the missing clientOrderId keeps Refund away.
    const order = { ...web, payments: [{ id: 'pay_1', method: 'pp_stripe', amountMinor: 1200 }] };
    const sheet = await openStoreSheet(order, order);
    expect((await sheet.findByTestId('store-order-refund-admin')).textContent).toBe('Refund it in Medusa Admin.');
    await settled();
    expect(sheet.queryByTestId('order-detail-refund')).toBeNull();
    expect(getOrders).not.toHaveBeenCalled();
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
    expect(sheet.getByTestId('store-order-detail-net-payment').textContent).toBe(money(1200));
    expect(sheet.getByTestId('store-order-refunds-summary').textContent).toBe(`1 refund · −${money(1200)}`);
    expect(sheet.getByTestId('store-order-refunds-card-0-amount').textContent).toBe(`−${money(1200)}`);
    expect(sheet.getByTestId('store-order-refunds-card-0-reason').textContent).toBe('“Damaged”');
    expect(sheet.getByTestId('store-order-refunds-card-0-line-0').textContent).toBe(`Blue shirt−1−${money(0)}−${money(1200)}`);
  });

  it('row 11: the exact capture 2.48 with an emptying refund of 2.50 (R 2) awaiting the store: Net 0.00, Refund −2.48', async () => {
    const rounded: StoreOrder = { ...sale, cashRoundingMinor: 2, totalMinor: 248, payments: [{ ...sale.payments[0], amountMinor: 248 }],
      lines: [{ ...sale.lines[0], subtotalMinor: 248, totalMinor: 248, soldTotalMinor: 248 }] };
    const emptying = record('applied', [{ orderLineId: 'line_1', quantity: 1, restock: true }], 250);
    await refunds.insert({ ...emptying, envelope: { ...emptying.envelope, payload: { ...emptying.envelope.payload, cashRoundingMinor: 2 } } } as PosRefund);
    const sheet = await openStoreSheet(rounded);
    expect((await sheet.findByTestId('store-order-detail-refunded')).textContent).toBe(`−${money(248)}`);
    expect(sheet.getByTestId('store-order-detail-net-payment').textContent).toBe(money(0));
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
});
