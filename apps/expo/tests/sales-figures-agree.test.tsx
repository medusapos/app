// @vitest-environment jsdom
import type { SalesFilters } from '@tallyui/components';
import { bindRegister, closeSession, createOrderBuilder, finalizeOrder, openSession, startCounting, writeClosure, type PosOrder } from '@tallyui/pos';
import { afterEach, expect, it } from 'vitest';
import { closeOrderStores, openOrderStore, registerCollections } from '../lib/order-store';
import { countedSales, localDay, salesRoomFigures } from '../lib/reports';

afterEach(closeOrderStores);

it('counts the same transactions and cash sales on the closure, in Reports and in Your sales today', async () => {
  const storeKey = 'https://sales-figures.test';
  const cashier = 'ana@store.test';
  const registerId = 'register-1';
  const now = new Date();
  const day = localDay(now);
  const { orders } = await openOrderStore(storeKey);
  const { sessions, closures } = registerCollections(orders);
  await bindRegister(sessions, storeKey, { id: registerId, name: 'Register 1' });
  const session = await openSession(sessions, { registerId, openedBy: cashier, storeKey,
    countedFloatMinor: 0, expectedFloatMinor: 0, businessDay: { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() } });

  function sale(amount: number, syncStatus: PosOrder['syncStatus']): PosOrder {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
    builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount, currency: 'EUR' } });
    builder.addPayment({ method: 'cash', amountMinor: amount, sessionId: session.id });
    return { ...finalizeOrder(builder.getSnapshot(), { now, cashierRef: cashier, registerId }), syncStatus, sessionId: session.id };
  }

  // Powers of two give each subset of sales a distinct total.
  const replaced = sale(1600, 'rejected');
  const paidBack = sale(6400, 'rejected');
  const at = now.toISOString();
  const rows: PosOrder[] = [
    sale(100, 'applied'), sale(200, 'applied'), sale(400, 'pending'), sale(800, 'rejected'),
    replaced, { ...sale(3200, 'applied'), saleId: replaced.id },
    { ...paidBack, reopenedAt: at, payments: paidBack.payments.map((leg) => ({ ...leg, paidBackMinor: leg.amountMinor, amountMinor: 0 })) },
    { ...sale(12800, 'rejected'), reopenedAt: at },
    { ...sale(25600, 'rejected'), error: { code: 'platform_error', message: 'Refused', data: { platformCode: 'TALLY_ADMIN_REJECTED' } } },
    { ...sale(51200, 'rejected'), storeSettlement: { kind: 'cancel', state: 'done', attemptId: 'cancel', at } },
    { ...sale(102400, 'rejected'), storeSettlement: { kind: 'reverse', state: 'done', attemptId: 'reverse', at } },
  ];
  for (const row of rows) await orders.insert(row);
  const sales = (await orders.find().exec()).map((row) => row.toMutableJSON());
  await startCounting(sessions, session.id);
  const closed = await closeSession(sessions, session.id, { counted: { cash: 17500 }, closedBy: cashier });
  const closure = await writeClosure({ register: sessions, closures, session: closed.toJSON(), counted: 17500,
    otherTenders: {}, movements: [], orders: sales, storeKey, currency: 'EUR', softwareVersion: 'test' });

  const filters: SalesFilters = { preset: 'today', range: { from: day, to: day }, compare: 'previous',
    status: 'all', cashierId: null, registerId: null };
  const counted = countedSales(sales);
  const reports = salesRoomFigures(counted, filters, 'EUR').figures.totals;
  const own = salesRoomFigures(counted.filter((order) => order.cashierRef === cashier), filters, 'EUR').figures.totals;
  expect(reports).toMatchObject({ orderCount: 6, grossMinor: 17500 });
  expect(own).toMatchObject({ orderCount: reports.orderCount, grossMinor: reports.grossMinor });
  expect(closure.breakdowns).toMatchObject({
    transaction_count: reports.orderCount, payment_methods: { cash: { sales_minor: reports.grossMinor } },
  });
});

it('agrees with the closure on sales and takings when card capture fails or is unconfirmed', async () => {
  const storeKey = 'https://capture-figures.test';
  const cashier = 'ana@store.test';
  const registerId = 'register-1';
  const now = new Date();
  const day = localDay(now);
  const { orders } = await openOrderStore(storeKey);
  const { sessions, closures } = registerCollections(orders);
  await bindRegister(sessions, storeKey, { id: registerId, name: 'Register 1' });
  const session = await openSession(sessions, { registerId, openedBy: cashier, storeKey,
    countedFloatMinor: 0, expectedFloatMinor: 0, businessDay: { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() } });

  function sale(cash: number, card: number, code?: 'payment_capture_failed' | 'payment_capture_uncertain'): PosOrder {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
    builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount: cash + card, currency: 'EUR' } });
    if (cash) builder.addPayment({ method: 'cash', amountMinor: cash, sessionId: session.id });
    if (card) builder.addPayment({ method: 'external', methodId: 'card', amountMinor: card, sessionId: session.id });
    const order = finalizeOrder(builder.getSnapshot(), { now, cashierRef: cashier, registerId });
    const clientPaymentId = order.payments.at(-1)!.id;
    const paymentIntentId = crypto.randomUUID();
    return { ...order, syncStatus: 'applied', sessionId: session.id,
      warnings: code === 'payment_capture_failed' ? [{ code, clientPaymentId, paymentIntentId, holdReleased: true }]
        : code ? [{ code, clientPaymentId, paymentIntentId }] : [] };
  }

  for (const row of [sale(100, 0), sale(0, 200), sale(0, 400, 'payment_capture_failed'),
    sale(0, 800, 'payment_capture_uncertain'), sale(1600, 3200, 'payment_capture_failed')]) await orders.insert(row);
  const sales = (await orders.find().exec()).map((row) => row.toMutableJSON());
  await startCounting(sessions, session.id);
  const closed = await closeSession(sessions, session.id, { counted: { cash: 1700, external: 200 }, closedBy: cashier });
  const closure = await writeClosure({ register: sessions, closures, session: closed.toJSON(), counted: 1700,
    otherTenders: { external: 200 }, movements: [], orders: sales, storeKey, currency: 'EUR', softwareVersion: 'test' });

  const filters: SalesFilters = { preset: 'today', range: { from: day, to: day }, compare: 'previous',
    status: 'all', cashierId: null, registerId: null };
  const counted = countedSales(sales);
  const { figures } = salesRoomFigures(counted, filters, 'EUR');
  const own = salesRoomFigures(counted.filter((order) => order.cashierRef === cashier), filters, 'EUR');
  expect(figures.totals).toMatchObject({ orderCount: 2, grossMinor: 300 });
  expect(own.figures.totals).toMatchObject({ orderCount: 2, grossMinor: 300 });
  expect(figures.payments).toMatchObject({ takenMinor: 1900, rows: [
    { method: 'cash', amountMinor: 1700 }, { method: 'external:card', amountMinor: 200 },
  ] });
  expect(closure.breakdowns).toMatchObject({ transaction_count: figures.totals.orderCount, payment_methods: {
    cash: { sales_minor: figures.payments.rows[0].amountMinor }, external: { sales_minor: figures.payments.rows[1].amountMinor },
  } });
});
