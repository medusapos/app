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
