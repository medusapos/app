import { describe, expect, it } from 'vitest';
import { formatMoney } from '@tallyui/core';
import type { StoreOrder } from '@tallyui/core';
import { createOrderBuilder, finalizeOrder, UPDATE_UNSENDABLE, type PosOrder } from '@tallyui/pos';
import { groupOrderRowsByDay, orderBillingCell, orderFulfilmentText, orderNoteCell, orderPhone, orderRefundedCell, orderRegisterCell, orderShippingCell, ordersTableCells, orderViewAddresses, storeOrderPaymentLabel, storeOrderTableCells, storePaymentLabel } from './orders-table';
import type { OrdersRow } from './store-orders';
import { storeOrderTillKinds } from './order-billing';

function sale(methods: ('cash' | 'external')[] = ['cash'], extra: Partial<PosOrder> = {}): PosOrder {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
  methods.forEach((method, index) => builder.addPayment({ method, amountMinor: index === 0 ? 1200 - 200 * (methods.length - 1) : 200 }));
  return { ...finalizeOrder(builder.getSnapshot()), syncStatus: 'applied', ...extra };
}

describe('ordersTableCells', () => {
  it('customer is the name, else the email, else Guest', () => {
    expect(ordersTableCells(sale(['cash'], { customer: { id: 'c1', name: 'Ada Lovelace', email: 'ada@store.test' } })).customer)
      .toBe('Ada Lovelace');
    expect(ordersTableCells(sale(['cash'], { customer: { id: 'c1', email: 'ada@store.test' } })).customer).toBe('ada@store.test');
    expect(ordersTableCells(sale(['cash'], { customer: null })).customer).toBe('Guest');
    expect(ordersTableCells(sale(['cash'], { customer: {} })).customer).toBe('Guest');
  });

  it('uses the customer name, then the sale’s billing and shipping names before the email', () => {
    const billing = { firstName: ' Ada ', lastName: ' Lovelace ' };
    const shipping = { firstName: ' Grace ' };
    const customer = { name: ' ', email: ' mail@store.test ', billing, shipping };
    expect(ordersTableCells(sale(['cash'], { customer: { ...customer, name: ' Ann ' } })).customer).toBe('Ann');
    expect(ordersTableCells(sale(['cash'], { customer })).customer).toBe('Ada Lovelace');
    const blank = { firstName: ' ', lastName: ' ' };
    expect(ordersTableCells(sale(['cash'], { customer: { ...customer, billing: blank } })).customer).toBe('Grace');
    expect(ordersTableCells(sale(['cash'], { customer: { ...customer, billing: blank, shipping: blank } })).customer).toBe('mail@store.test');
    expect(ordersTableCells(sale(['cash'], { customer: { name: ' ', email: ' ' } })).customer).toBe('Guest');
  });

  it('prefers the sale’s own shipping name to the store billing name and uses the store names before email', () => {
    const stored = { billing: { firstName: 'Alan', lastName: 'Turing' }, shipping: { lastName: 'Hopper' } };
    const customer = { email: 'mail@store.test', shipping: { lastName: ' Lovelace ' } };
    expect(ordersTableCells(sale(['cash'], { customer }), {}, stored).customer).toBe('Lovelace');
    expect(ordersTableCells(sale(['cash'], { customer: null }), {}, stored).customer).toBe('Alan Turing');
    const linked = sale(['cash'], { customer: { email: customer.email, billing: { firstName: ' ' } } });
    expect(ordersTableCells(linked, {}, stored).customer).toBe('Alan Turing');
    expect(ordersTableCells(linked, {}, { ...stored, billing: null }).customer).toBe('Hopper');
  });

  it('cashier is the known name, else the cashierRef, else a dash', () => {
    const names = { 'ann@store.test': 'Ann Archer', 'ben@store.test': '' };
    expect(ordersTableCells(sale(['cash'], { cashierRef: 'ann@store.test' }), names).cashier).toBe('Ann Archer');
    expect(ordersTableCells(sale(['cash'], { cashierRef: 'cat@store.test' }), names).cashier).toBe('cat@store.test');
    expect(ordersTableCells(sale(['cash'], { cashierRef: 'ben@store.test' }), names).cashier).toBe('ben@store.test');
    expect(ordersTableCells(sale(['cash'], { cashierRef: undefined }), names).cashier).toBe('—');
    expect(ordersTableCells(sale(['cash'], { cashierRef: 'ann@store.test' })).cashier).toBe('ann@store.test');
    expect(ordersTableCells(sale(['cash'], { cashierRef: undefined })).cashier).toBe('—');
    expect(ordersTableCells(sale(['cash'], { cashierRef: '' })).cashier).toBe('—');
  });

  it('payment lists each payment word once, in first-seen order', () => {
    expect(ordersTableCells(sale(['cash'])).payment).toBe('Cash');
    expect(ordersTableCells(sale(['cash', 'external'])).payment).toBe('Cash + Card terminal');
    expect(ordersTableCells(sale(['external', 'cash'])).payment).toBe('Card terminal + Cash');
    expect(ordersTableCells(sale(['cash', 'cash'])).payment).toBe('Cash');
    expect(ordersTableCells(sale(['cash'], { payments: [] })).payment).toBe('—');
  });

  it.each(['voided', 'failed', 'pending'] as const)('omits a %s card attempt before captured cash', (status) => {
    const card = { id: 'card', method: 'external', amountMinor: 1200, status } as const;
    const cash = { id: 'cash', method: 'cash', amountMinor: 1200, status: 'captured' } as const;
    expect(ordersTableCells(sale(['cash'], { payments: [card, cash] })).payment).toBe('Cash');
  });

  it('shows a dash for a voided payment alone and counts a payment without a status', () => {
    const card = { id: 'card', method: 'external', amountMinor: 1200 } as const;
    const voided = { ...card, status: 'voided' } as const;
    expect(ordersTableCells(sale(['external'], { payments: [voided] })).payment).toBe('—');
    expect(ordersTableCells(sale(['external'], { payments: [card] })).payment).toBe('Card terminal');
  });

  it('total is the stored totalMinor, formatted', () => {
    const order = sale();
    expect(ordersTableCells(order).total).toBe(formatMoney({ amount: order.totalMinor, currency: 'EUR' }));
  });

  it('total stays the till\'s stored figure when the store reports another or the payments differ', () => {
    const order = sale(['cash'], { serverRefs: { orderId: 'server', displayId: '42', totalMinor: 1000 } });
    const total = formatMoney({ amount: order.totalMinor, currency: 'EUR' });
    expect(ordersTableCells(order).total).toBe(total);
    expect(ordersTableCells({ ...order, payments: [{ ...order.payments[0]!, amountMinor: 5000 }] }).total).toBe(total);
  });

  it('retryable only for a refused sale the outbox can requeue', () => {
    expect(ordersTableCells(sale(['cash'], { syncStatus: 'rejected', error: { code: 'platform_error', message: 'Refused' } })).retryable)
      .toBe(true);
    expect(ordersTableCells(sale(['cash'], { syncStatus: 'rejected', error: { code: 'idempotency_mismatch', message: 'Refused' } })).retryable)
      .toBe(false);
    for (const code of ['underpaid', 'invalid_quantity']) {
      expect(ordersTableCells(sale(['cash'], { syncStatus: 'rejected', error: { code, message: 'Refused' } })).retryable).toBe(false);
    }
    expect(ordersTableCells(sale(['cash'], { syncStatus: 'applied' })).retryable).toBe(false);
    expect(ordersTableCells(sale(['cash'], { syncStatus: 'pending' })).retryable).toBe(false);
  });

  it('retryable for a pending sale the store cannot accept yet (UPDATE_UNSENDABLE), as OrdersList offers it', () => {
    expect(ordersTableCells(sale(['cash'], { syncStatus: 'pending', error: { code: UPDATE_UNSENDABLE, message: 'Not yet' } })).retryable)
      .toBe(true);
  });

  it('not retryable for a reopened sale refused with reopen_required, which needs a fresh reopen', () => {
    const refused = { syncStatus: 'rejected', error: { code: 'reopen_required', message: 'Reopen first' } } as const;
    expect(ordersTableCells(sale(['cash'], { ...refused, storeOrderId: 'order_1' })).retryable).toBe(false);
    expect(ordersTableCells(sale(['cash'], refused)).retryable).toBe(true);
  });

  it('not retryable for a sale refused tender_mismatch or overpaid', () => {
    for (const code of ['tender_mismatch', 'overpaid']) {
      expect(ordersTableCells(sale(['cash'], { syncStatus: 'rejected', error: { code, message: 'Refused' } })).retryable, code)
        .toBe(false);
    }
  });
});

const storeOrder = (id: string, placedAt = '2026-11-24T09:00:00.000Z'): StoreOrder => ({
  id, reference: id, status: 'completed', placedAt, currency: 'EUR', pricesIncludeTax: false, customer: null, lines: [], fees: [],
  shipping: [], coupons: [], taxLines: [], discountMinor: 0, discountTaxMinor: 0, taxMinor: 0, totalMinor: 0, payments: [], refunds: [],
});
const local = (order: PosOrder, storeId?: string): OrdersRow => ({ kind: 'local', key: order.id, order, ...(storeId ? { storeId } : {}) });
const store = (order: StoreOrder): OrdersRow => ({ kind: 'store', key: order.id, order });

describe('orderRefundedCell', () => {
  it.each([
    { amounts: [], expected: '' }, { amounts: [0], expected: '' },
    { amounts: [350], expected: '−€3.50' }, { amounts: [350, 200], expected: '−€5.50' },
    { amounts: [1000], expected: '−€10.00' },
  ])('formats matched local refunds $amounts as "$expected"', ({ amounts, expected }) => {
    const order = sale(['cash'], { totalMinor: 1000 });
    const refunds = amounts.map((amountMinor, index) => ({ id: String(index), amountMinor }));
    expect(orderRefundedCell({ kind: 'local', key: order.id, order, storeId: 'one', refunds })).toBe(expected);
  });

  it('shows nothing for a store row with refunds but no lines', () => {
    expect(orderRefundedCell(store({ ...storeOrder('one'), refunds: [{ id: 'r1', amountMinor: 350 }] }))).toBe('');
  });

  it('uses the matched store refunds on a till sale and shows nothing on an unsent sale', () => {
    const order = sale();
    expect(orderRefundedCell({ kind: 'local', key: order.id, order, storeId: 'one', refunds: [{ id: 'one', amountMinor: 150 }] })).toBe('−€1.50');
    expect(orderRefundedCell(local(sale(['cash'], { syncStatus: 'pending' })))).toBe('');
  });
});

describe('store order total and refund', () => {
  const pair = {
    id: 'one', name: 'Shirt', quantity: 2, subtotalMinor: 660, subtotalTaxMinor: 140,
    soldTotalMinor: 660, soldTaxMinor: 140, totalMinor: 330, taxMinor: 70, returnedQuantity: 1,
  };
  const kept = { ...pair, totalMinor: 660, taxMinor: 140, returnedQuantity: 0 };
  const partial = { ...storeOrder('one'), lines: [pair], totalMinor: 400, refunds: [{ id: 'r1', amountMinor: 400 }] };

  it.each([
    {
      name: 'full return including tax',
      order: { ...partial, totalMinor: 0, refunds: [{ id: 'r1', amountMinor: 531 }],
        lines: [{ ...pair, quantity: 1, subtotalMinor: 439, subtotalTaxMinor: 92,
          soldTotalMinor: 439, soldTaxMinor: 92, totalMinor: 0, taxMinor: 0 }] },
      total: '€5.31', refund: '−€5.31',
    },
    { name: 'one of two units returned', order: partial, total: '€8.00', refund: '−€4.00' },
    {
      name: 'goodwill refund without a return ignores line rounding',
      order: { ...partial, lines: [{ ...kept, soldTaxMinor: 141 }], totalMinor: 800, refunds: [{ id: 'r1', amountMinor: 200 }] },
      total: '€8.00', refund: '−€2.00',
    },
    {
      name: 'partial return with shipping retained',
      order: { ...partial, totalMinor: 550, shipping: [{ name: 'Post', totalMinor: 125, taxMinor: 25 }] },
      total: '€9.50', refund: '−€4.00',
    },
    {
      name: 'another line without sold figures keeps the live total and hides refunds',
      order: { ...partial, totalMinor: 1200, lines: [pair, { ...kept, id: 'two', soldTotalMinor: undefined, soldTaxMinor: undefined }] },
      total: '€12.00', refund: '',
    },
    {
      name: 'no return or refund',
      order: { ...partial, lines: [kept], totalMinor: 800, refunds: [] },
      total: '€8.00', refund: '',
    },
    {
      name: 'two refunds on a partial return',
      order: { ...partial, refunds: [{ id: 'r1', amountMinor: 400 }, { id: 'r2', amountMinor: 100 }] },
      total: '€8.00', refund: '−€5.00',
    },
  ])('$name', ({ order, total, refund }) => {
    expect(storeOrderTableCells(order).total).toBe(total);
    expect(orderRefundedCell(store(order))).toBe(refund);
  });
});

describe('storePaymentLabel', () => {
  it('uses the till kind ahead of the title or provider', () => {
    const payment = { method: 'pp_system_default', title: 'Gift card' };
    expect(storePaymentLabel({ ...payment, kind: 'cash' })).toBe('Cash');
    expect(storePaymentLabel({ ...payment, kind: 'external' })).toBe('Card terminal');
  });

  it('uses a non-empty title ahead of the provider', () => {
    expect(storePaymentLabel({ method: 'pp_system_default', title: 'Gift card' })).toBe('Gift card');
    expect(storePaymentLabel({ method: 'pp_system_default', title: '' })).toBe('Manual payment');
  });

  it.each([
    ['pp_system_default', 'Manual payment'],
    ['pp_stripe_stripe', 'Stripe'],
    ['pp_stripe-bancontact_stripe', 'Stripe Bancontact'],
    ['pp_stripe', 'pp_stripe'],
  ])('labels provider %s as %s', (method, label) => {
    expect(storePaymentLabel({ method })).toBe(label);
  });
});

describe('storeOrderTableCells', () => {
  const payment = { method: 'pp_system_default', amountMinor: 100 };
  const webOrder = { ...storeOrder('order_1'), payments: [payment] };
  const tillOrder = { ...webOrder, clientOrderId: 'local_1' };

  it('uses the customer name, then billing, shipping, email and Guest in order', () => {
    const stored = { billing: { firstName: ' Ada ', lastName: ' Lovelace ' }, shipping: { firstName: ' Grace ' } };
    const order = { ...webOrder, customer: { name: ' ', email: ' mail@store.test ' } };
    const named = { ...webOrder, customer: { name: ' Ann ' } };
    expect(storeOrderTableCells(named, undefined, undefined, {}, stored).customer).toBe('Ann');
    expect(storeOrderTableCells(order, undefined, undefined, {}, stored).customer).toBe('Ada Lovelace');
    const blank = { firstName: ' ', lastName: ' ' };
    expect(storeOrderTableCells(order, undefined, undefined, {}, { ...stored, billing: blank }).customer).toBe('Grace');
    expect(storeOrderTableCells(order, undefined, undefined, {}, { billing: blank, shipping: blank }).customer).toBe('mail@store.test');
    expect(storeOrderTableCells({ ...webOrder, customer: { email: ' ' } }).customer).toBe('Guest');
  });

  it('names a guest from the billing address when available', () => {
    const stored = { billing: { firstName: 'Ada', lastName: 'Lovelace' }, shipping: null };
    expect(storeOrderTableCells(webOrder).customer).toBe('Guest');
    expect(storeOrderTableCells(webOrder, undefined, undefined, {}, stored).customer).toBe('Ada Lovelace');
    expect(storeOrderTableCells(webOrder, undefined, undefined, {}, { billing: { lastName: ' Hopper ' }, shipping: null }).customer).toBe('Hopper');
  });

  it('storeOrderPaymentLabel uses the row kind only for a till payment without its own kind', () => {
    expect(storeOrderPaymentLabel(tillOrder, payment, ['cash'])).toBe('Cash');
    expect(storeOrderPaymentLabel(tillOrder, payment, ['external'])).toBe('Card terminal');
    expect(storeOrderPaymentLabel(tillOrder, payment, null)).toBe('Manual payment');
    expect(storeOrderPaymentLabel(tillOrder, payment, undefined)).toBe('');
    expect(storeOrderPaymentLabel(webOrder, payment, ['cash'])).toBe('Manual payment');
    for (const tillKinds of [['cash'], ['external'], null, undefined] as const) {
      expect(storeOrderPaymentLabel(tillOrder, { ...payment, kind: 'cash' }, tillKinds)).toBe('Cash');
    }
  });

  it('SPL-6: uses the tender read for a till sale', () => {
    expect(storeOrderTableCells(tillOrder, ['cash']).payment).toBe('Cash');
    expect(storeOrderTableCells(tillOrder, ['external']).payment).toBe('Card terminal');
  });
  it('names a split till payment by its tender kinds', () => {
    const tillKinds = storeOrderTillKinds({ metadata: { tally_payments: [{ method: 'cash' }, { method: 'external' }] },
      payment_collections: [{ payments: [payment] }] });
    expect(storeOrderPaymentLabel(tillOrder, payment, tillKinds)).toBe('Cash + Card terminal');
    expect(storeOrderTableCells(tillOrder, tillKinds).payment).toBe('Cash + Card terminal');
  });
  it('lists each method once across overlapping payment labels', () => {
    const payments = [payment, { ...payment, kind: 'cash' as const }];
    expect(storeOrderTableCells({ ...tillOrder, payments }, ['cash', 'external']).payment).toBe('Cash + Card terminal');
  });
  it('SPL-7: leaves the payment blank while the till kind is unknown', () => {
    expect(storeOrderTableCells(tillOrder).payment).toBe('');
  });
  it('SPL-8: ignores a till kind for a web order', () => {
    expect(storeOrderTableCells(webOrder, ['cash']).payment).toBe('Manual payment');
  });
  it('SPL-9: keeps an existing payment kind ahead of the separately read kind', () => {
    expect(storeOrderTableCells({ ...tillOrder, payments: [{ ...payment, kind: 'external' }] }, ['cash']).payment).toBe('Card terminal');
  });
  it('SPL-10: uses the store payment label when the till read finds no kind', () => {
    expect(storeOrderTableCells(tillOrder, null).payment).toBe('Manual payment');
  });

  it('lists distinct labels in first-seen order, or a dash for no payments', () => {
    const order = storeOrder('order_1');
    const payments = ['pp_stripe_stripe', 'pp_stripe_stripe', 'pp_system_default'].map((method) => ({ method, amountMinor: 100 }));
    expect(storeOrderTableCells({ ...order, payments }).payment).toBe('Stripe + Manual payment');
    expect(storeOrderTableCells(order).payment).toBe('—');
  });

  it('names a known cashier ref, shows an unknown ref as itself, and "—" for none or while unanswered', () => {
    const names = { 'ada@example.com': 'Ada Lovelace' };
    expect(storeOrderTableCells(tillOrder, ['cash'], 'ada@example.com', names).cashier).toBe('Ada Lovelace');
    expect(storeOrderTableCells(tillOrder, ['cash'], 'bob@example.com', names).cashier).toBe('bob@example.com');
    expect(storeOrderTableCells(tillOrder, ['cash'], null, names).cashier).toBe('—');
    expect(storeOrderTableCells(tillOrder, ['cash'], undefined, names).cashier).toBe('—');
  });
});

describe('orderBillingCell', () => {
  const billing = new Map<string, string | null>([['order_1', 'Nørregade 1, Copenhagen, 1165, DK'], ['order_2', null]]);
  const own = { id: 'c1', name: 'Ada', billing: { firstName: 'Ada', address1: 'Main St 5', city: 'Berlin', country: 'de' } };

  it('a till\'s sale with a stored address reads its own, even when it stands for a store order', () => {
    expect(orderBillingCell(local(sale(['cash'], { customer: own })), billing)).toBe('Main St 5, Berlin, DE');
    expect(orderBillingCell(local(sale(['cash'], { customer: own }), 'order_1'), billing)).toBe('Main St 5, Berlin, DE');
  });
  it('a till\'s sale without one reads its store order\'s, — when the store has none, empty while unanswered', () => {
    const blank = { id: 'c1', billing: { firstName: 'Ada', address1: ' ' } };
    expect(orderBillingCell(local(sale(['cash'], { customer: null }), 'order_1'), billing)).toBe('Nørregade 1, Copenhagen, 1165, DK');
    expect(orderBillingCell(local(sale(['cash'], { customer: blank }), 'order_1'), billing)).toBe('Nørregade 1, Copenhagen, 1165, DK');
    expect(orderBillingCell(local(sale(['cash'], { customer: null }), 'order_2'), billing)).toBe('—');
    expect(orderBillingCell(local(sale(['cash'], { customer: null }), 'order_3'), billing)).toBe('');
  });
  it('a store order reads the store\'s answer: the text, — for none, empty while unanswered', () => {
    expect(orderBillingCell(store(storeOrder('order_1')), billing)).toBe('Nørregade 1, Copenhagen, 1165, DK');
    expect(orderBillingCell(store(storeOrder('order_2')), billing)).toBe('—');
    expect(orderBillingCell(store(storeOrder('order_3')), billing)).toBe('');
  });
  it('an unsent sale, or one in the offline list, with no address of its own reads —', () => {
    expect(orderBillingCell(local(sale(['cash'], { customer: null })), billing)).toBe('—');
    expect(orderBillingCell(local(sale(['cash'], { customer: { id: 'c1', name: 'Ada' } })), new Map())).toBe('—');
  });
});

it('VA5: resolves each sheet address from the till first and hides shipping to the same location', () => {
  const billing = { firstName: 'Ada', city: 'Berlin' };
  const shipping = { firstName: 'Grace', city: 'Paris' };
  const addresses = new Map([['one', { billing, shipping }], ['two', { billing, shipping: { ...billing, firstName: 'Grace' } }]]);
  const customer = { id: 'c1', name: 'Ada', billing: { company: 'Engines' }, shipping: { city: 'Rome' } };
  expect(orderViewAddresses(local(sale(['cash'], { customer }), 'one'), addresses))
    .toEqual({ billing: 'Engines', shipping: 'Rome' });
  expect(orderViewAddresses(local(sale(['cash'], { customer: { ...customer, billing: { phone: '123' } } }), 'one'), addresses))
    .toEqual({ billing: 'Ada\nBerlin', shipping: 'Rome' });
  expect(orderViewAddresses(local(sale(), 'one'), addresses)).toEqual({ billing: 'Ada\nBerlin', shipping: 'Grace\nParis' });
  expect(orderViewAddresses(store(storeOrder('two')), addresses)).toEqual({ billing: 'Ada\nBerlin', shipping: undefined });
  expect(orderViewAddresses(local(sale()), addresses)).toEqual({ billing: undefined, shipping: undefined });
  expect(orderViewAddresses(store(storeOrder('missing')), addresses)).toEqual({ billing: undefined, shipping: undefined });
});

it('P5: orderPhone prefers the till billing phone and otherwise uses the store order id', () => {
  const phones = new Map<string, string | null>([['order_1', '123'], ['order_2', null]]);
  const customer = { id: 'c1', billing: { phone: ' 456 ' } };
  expect(orderPhone(local(sale(['cash'], { customer }), 'order_1'), phones)).toBe('456');
  expect(orderPhone(local(sale(['cash'], { customer: null }), 'order_1'), phones)).toBe('123');
  expect(orderPhone(store(storeOrder('order_1')), phones)).toBe('123');
  expect(orderPhone(store(storeOrder('order_2')), phones)).toBeUndefined();
});

describe('orderShippingCell', () => {
  const shipping = new Map<string, string | null>([['one', 'Store answer'], ['two', null]]);
  it('prefers the local shipping address and falls back to the linked store order', () => {
    const customer = { id: 'c1', shipping: { address1: 'Home St 2', country: 'de' } };
    expect(orderShippingCell(local(sale(['cash'], { customer }), 'one'), shipping)).toBe('Home St 2, DE');
    expect(orderShippingCell(local(sale(), 'one'), shipping)).toBe('Store answer');
    expect(orderShippingCell(local(sale()), shipping)).toBe('—');
  });
  it('shows the store answer, — for null, and nothing while unanswered', () => {
    expect(orderShippingCell(store(storeOrder('one')), shipping)).toBe('Store answer');
    expect(orderShippingCell(store(storeOrder('two')), shipping)).toBe('—');
    expect(orderShippingCell(store(storeOrder('three')), shipping)).toBe('');
  });
});

describe('orderRegisterCell', () => {
  const registers = new Map<string, string | null>([['one', 'xyz'], ['two', null]]);
  const registerLabel = (id: string) => `Till ${id}`;

  it('prefers the local register, falling back to the linked store order or —', () => {
    expect(orderRegisterCell(local(sale(['cash'], { registerId: 'abc' }), 'one'), registers, registerLabel)).toBe('Till abc');
    expect(orderRegisterCell(local(sale(), 'one'), registers, registerLabel)).toBe('Till xyz');
    expect(orderRegisterCell(local(sale()), registers, registerLabel)).toBe('—');
  });

  it('shows nothing while unread, — without a register, and the label for a known register', () => {
    expect(orderRegisterCell(store(storeOrder('three')), registers, registerLabel)).toBe('');
    expect(orderRegisterCell(store(storeOrder('two')), registers, registerLabel)).toBe('—');
    expect(orderRegisterCell(store(storeOrder('one')), registers, registerLabel)).toBe('Till xyz');
  });
});

describe('orderNoteCell', () => {
  const notes = new Map<string, string | null>([['one', 'Ring the bell'], ['two', null]]);
  it('shows the store note once it has answered, and the trimmed sale note until then', () => {
    const own = sale(['cash'], { note: ' Side door ' });
    expect(orderNoteCell(local(own, 'one'), notes)).toBe('Ring the bell');
    expect(orderNoteCell(local(own, 'two'), notes)).toBe('—');
    expect(orderNoteCell(local(own, 'three'), notes)).toBe('Side door');
    expect(orderNoteCell(local(own), notes)).toBe('Side door');
    // Sent at a version without notes: the store's "none" doesn't hide it, a note written there since does.
    expect(orderNoteCell(local({ ...own, sentVersion: 6 }, 'two'), notes)).toBe('Side door');
    expect(orderNoteCell(local({ ...own, sentVersion: 7 }, 'two'), notes)).toBe('—');
    expect(orderNoteCell(local({ ...own, sentVersion: 6 }, 'one'), notes)).toBe('Ring the bell');
    expect(orderNoteCell(local(sale(['cash'], { note: ' ' }), 'one'), notes)).toBe('Ring the bell');
    expect(orderNoteCell(local(sale(['cash'], { note: '' })), notes)).toBe('—');
    expect(orderNoteCell(local(sale()), notes)).toBe('—');
  });
  it('shows the store note, — for none, and empty while unanswered', () => {
    expect(orderNoteCell(store(storeOrder('one')), notes)).toBe('Ring the bell');
    expect(orderNoteCell(store(storeOrder('two')), notes)).toBe('—');
    expect(orderNoteCell(store(storeOrder('three')), notes)).toBe('');
  });
});

describe('orderFulfilmentText', () => {
  it.each([
    ['not_fulfilled', 'Not fulfilled'], ['partially_fulfilled', 'Partially fulfilled'], ['fulfilled', 'Fulfilled'],
    ['partially_shipped', 'Partially shipped'], ['shipped', 'Shipped'], ['partially_delivered', 'Partially delivered'],
    ['delivered', 'Delivered'], ['canceled', 'Fulfilment canceled'],
  ])('%s reads %s on a web order only', (status, text) => {
    const web = storeOrder('web');
    expect(orderFulfilmentText(web, status)).toBe(text);
    expect(orderFulfilmentText({ ...web, clientOrderId: 'other-till-sale' }, status)).toBeUndefined();
    expect(orderFulfilmentText({ ...web, status: 'canceled' }, status)).toBeUndefined();
  });

  it.each(['returned', 'constructor', '', null, undefined])('shows nothing for %s', (status) => {
    expect(orderFulfilmentText(storeOrder('web'), status)).toBeUndefined();
  });
});

describe('groupOrderRowsByDay', () => {
  const at = (...parts: [number, number, number, number, number]) => new Date(...parts).toISOString();
  const groups = (rows: OrdersRow[]) => groupOrderRowsByDay(rows).map(({ day, rows: dayRows }) => [day, dayRows.map((row) => row.key)]);

  it('puts the oldest day first when ascending', () => {
    const rows = [store(storeOrder('new', at(2026, 10, 25, 9, 0))), store(storeOrder('old', at(2026, 10, 24, 9, 0)))];
    expect(groupOrderRowsByDay(rows, 'asc').map(({ day }) => day)).toEqual(['2026-11-24', '2026-11-25']);
  });

  it('newest local day first, one group per day, each day\'s rows in the order given; an unsent sale of yesterday under today\'s rows', () => {
    const unsentYesterday = sale(['cash'], { createdAt: at(2026, 10, 24, 18, 0), syncStatus: 'pending' });
    const mineToday = sale(['cash'], { createdAt: at(2026, 10, 25, 8, 0) });
    const rows = [local(unsentYesterday), store(storeOrder('order_today_late', at(2026, 10, 25, 16, 0))), local(mineToday, 'order_9'),
      store(storeOrder('order_yesterday', at(2026, 10, 24, 9, 0))), store(storeOrder('order_today_early', at(2026, 10, 25, 7, 0))),
      store(storeOrder('order_old', at(2025, 11, 31, 12, 0)))];
    expect(groups(rows)).toEqual([
      ['2026-11-25', ['order_today_late', mineToday.id, 'order_today_early']],
      ['2026-11-24', [unsentYesterday.id, 'order_yesterday']],
      ['2025-12-31', ['order_old']],
    ]);
  });
  it('keeps the given order inside a day even when it is not by time', () => {
    const rows = [store(storeOrder('order_a', at(2026, 10, 25, 7, 0))), store(storeOrder('order_b', at(2026, 10, 25, 20, 0)))];
    expect(groups(rows)).toEqual([['2026-11-25', ['order_a', 'order_b']]]);
  });
  it('splits at local midnight: 23:59 and 00:00 are two days, 00:00 and 23:59 one', () => {
    const rows = [store(storeOrder('order_late', at(2026, 10, 24, 23, 59))), store(storeOrder('order_midnight', at(2026, 10, 25, 0, 0))),
      store(storeOrder('order_end', at(2026, 10, 25, 23, 59)))];
    expect(groups(rows)).toEqual([['2026-11-25', ['order_midnight', 'order_end']], ['2026-11-24', ['order_late']]]);
  });
  it('a row whose date cannot be read goes last, under no day; no row is dropped or repeated', () => {
    const corrupt = sale(['cash'], { createdAt: 'corrupt date' });
    const rows = [local(corrupt), store(storeOrder('order_1', at(2026, 10, 24, 9, 0))), store(storeOrder('order_2', ''))];
    expect(groups(rows)).toEqual([['2026-11-24', ['order_1']], [null, [corrupt.id, 'order_2']]]);
    expect(groupOrderRowsByDay([])).toEqual([]);
  });
});
