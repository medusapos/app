import { describe, expect, it } from 'vitest';
import type { StoreOrder } from '@tallyui/core';
import type { PosOrder } from '@tallyui/pos';
import { filterOrders, medusaOrderStatus, orderFilterOptions, orderRowFilterStatus, ordersScreenFilterFields } from './order-filters';

function order(overrides: Partial<PosOrder> = {}): PosOrder {
  return {
    id: 'local-order', createdAt: '2026-11-10T12:00:00.000Z', syncStatus: 'applied',
    customer: null, lines: [{ name: 'Blue shirt', sku: 'SHIRT-BLUE' }], payments: [{ method: 'cash' }],
    ...overrides,
  } as PosOrder;
}

describe('orderRowFilterStatus', () => {
  it.each([['applied', 'completed'], ['pending', 'pending'], ['rejected', 'canceled']] as const)(
    'maps a local %s sale to %s', (syncStatus, expected) => {
      expect(orderRowFilterStatus({ kind: 'local', key: 'local', order: order({ syncStatus }) })).toBe(expected);
    });

  it.each([['completed', 'completed'], ['pending', 'pending'], ['canceled', 'canceled'],
    ['archived', undefined], ['requires_action', 'requires_action']] as const)('maps store status %s to %s', (status, expected) => {
    expect(orderRowFilterStatus({ kind: 'store', key: 'store', order: { status } as StoreOrder })).toBe(expected);
  });

  it.each([['applied', 'canceled', 'canceled'], ['applied', 'completed', 'completed'], ['applied', 'pending', 'completed'],
    ['applied', 'archived', 'completed'], ['applied', undefined, 'completed'], ['pending', 'canceled', 'pending'],
    ['rejected', 'completed', 'canceled']] as const)('maps a local %s sale the store holds as %s to %s', (syncStatus, storeStatus, expected) => {
    expect(medusaOrderStatus(order({ syncStatus }), storeStatus)).toBe(expected);
    expect(orderRowFilterStatus({ kind: 'local', key: 'local', order: order({ syncStatus }), storeStatus })).toBe(expected);
  });
});

describe('order filters', () => {
  it('maps sync statuses to Medusa order statuses', () => {
    expect(medusaOrderStatus(order({ syncStatus: 'applied' }))).toBe('completed');
    expect(medusaOrderStatus(order({ syncStatus: 'pending' }))).toBe('pending');
    expect(medusaOrderStatus(order({ syncStatus: 'rejected' }))).toBe('canceled');
  });

  it('filters till sales by sync status and matches none for On hold', () => {
    const applied = order();
    const pending = order({ id: 'pending', syncStatus: 'pending' });
    const rejected = order({ id: 'rejected', syncStatus: 'rejected' });
    const orders = [pending, applied, rejected];
    expect(filterOrders(orders, '', { status: 'completed' }, 'UTC')).toEqual([applied]);
    expect(filterOrders(orders, '', { status: 'canceled' }, 'UTC')).toEqual([rejected]);
    expect(filterOrders(orders, '', { status: 'requires_action' }, 'UTC')).toEqual([]);
  });

  it('keeps card payments including split cash and card orders', () => {
    const cash = order();
    const card = order({ id: 'card', payments: [{ id: 'card', method: 'external', amountMinor: 1000 }] });
    const split = order({ id: 'split', payments: [
      { id: 'cash', method: 'cash', amountMinor: 500 },
      { id: 'card', method: 'external', amountMinor: 500 },
    ] });
    expect(filterOrders([cash, card, split], '', { paymentMethod: 'external' }, 'UTC')).toEqual([card, split]);
  });

  it('keeps only the selected customer\'s orders', () => {
    const selected = order({ customer: { id: 'customer-a', name: 'Alice' } });
    const other = order({ id: 'other', customer: { id: 'customer-b', name: 'Alice' } });
    expect(filterOrders([other, selected, order()], '', { customerId: 'customer-a' }, 'UTC')).toEqual([selected]);
  });

  it('keeps only the selected register\'s orders', () => {
    const mine = order({ registerId: 'till-a' });
    const other = order({ id: 'other', registerId: 'till-b' });
    expect(filterOrders([other, mine], '', { registerId: 'till-a' }, 'UTC')).toEqual([mine]);
  });

  it('searches order references, customer details and lines, ignoring case and surrounding whitespace', () => {
    const matching = order({
      customer: { id: 'customer-a', name: 'Alice Smith', email: 'alice@example.test' },
      serverRefs: { orderId: 'server-order', displayId: '1042', totalMinor: 1000 },
    });
    const other = order({ id: 'other', lines: [] });
    const orders = [other, matching];
    for (const search of ['1042', ' #1042 ', 'aLiCe SmItH', 'shirt-blue', 'LOCAL-ORDER', 'EXAMPLE.TEST', 'blue shirt']) {
      expect(filterOrders(orders, search, {}, 'UTC')).toEqual([matching]);
    }
    expect(filterOrders(orders, 'missing', {}, 'UTC')).toEqual([]);
    expect(filterOrders(orders, '##1042', {}, 'UTC')).toEqual([matching]);
    expect(filterOrders(orders, 'Alice – shirt', {}, 'UTC')).toEqual([matching]);
    expect(filterOrders(orders, '(shirt)', {}, 'UTC')).toEqual([matching]);
    expect(filterOrders(orders, '   ', {}, 'UTC')).toEqual(orders);
  });

  it('searches local billing and shipping phones as written and as digits', () => {
    const billing = order({ id: 'billing', customer: { billing: { phone: '(04) 1234 5678' } } });
    const shipping = order({ id: 'shipping', customer: { shipping: { phone: '+61 412-345-678' } } });
    const orders = [billing, shipping];
    expect(filterOrders(orders, '(04)', {}, 'UTC')).toEqual([billing]);
    expect(filterOrders(orders, '412-345-678', {}, 'UTC')).toEqual([shipping]);
    expect(filterOrders(orders, '0412', {}, 'UTC')).toEqual([billing]);
    expect(filterOrders(orders, '412345', {}, 'UTC')).toEqual(orders);
    expect(filterOrders(orders, '61412345678', {}, 'UTC')).toEqual([shipping]);
    expect(filterOrders(orders, '#0412', {}, 'UTC')).toEqual([]);
    const spaced = order({ customer: { shipping: { phone: '+61 412 345 678' } } });
    expect(filterOrders([spaced], '0412', {}, 'UTC')).toEqual([]);
  });

  it('searches billing and shipping names and companies but excludes streets and cities', () => {
    const sale = order({
      customer: {
        name: 'Ada Lovelace',
        billing: { company: 'Analytical Engines', address1: '12 Oxford Street' },
        shipping: { firstName: 'Grace', lastName: 'Hopper', company: 'Navy Yard', city: 'Boston' },
      },
    });
    const orders = [order(), order({ customer: { name: 'Ada Lovelace' } }), sale];
    for (const search of ['analytical', 'hopper', 'navy ada']) {
      expect(filterOrders(orders, search, {}, 'UTC')).toEqual([sale]);
    }
    expect(filterOrders(orders, 'oxford', {}, 'UTC')).toEqual([]);
    expect(filterOrders(orders, 'boston', {}, 'UTC')).toEqual([]);
  });

  it('matches a customer and an item in either order and requires both', () => {
    const sale = order({ customer: { id: 'ada', name: 'Ada Lovelace' } });
    expect(filterOrders([sale], '"Lovelace"', {}, 'UTC')).toEqual([sale]);
    expect(filterOrders([sale], 'Ada,', {}, 'UTC')).toEqual([sale]);
    expect(filterOrders([sale], 'lovelace shirt', {}, 'UTC')).toEqual([sale]);
    expect(filterOrders([sale], 'shirt lovelace', {}, 'UTC')).toEqual([sale]);
    expect(filterOrders([sale], 'lovelace hat', {}, 'UTC')).toEqual([]);
    expect(filterOrders([sale], 'smith shirt', {}, 'UTC')).toEqual([]);
  });

  it('keeps punctuation inside an email address or SKU', () => {
    const sale = order({
      customer: { email: 'ada@store.test' },
      lines: [{ ...order().lines[0], sku: 'K-2' }],
    });
    expect(filterOrders([sale], 'ada@store.test', {}, 'UTC')).toEqual([sale]);
    expect(filterOrders([sale], 'k-2', {}, 'UTC')).toEqual([sale]);
  });

  it('drops a leading # from each word and finds nothing for # alone', () => {
    const sale = order({
      serverRefs: { orderId: 'server-order', displayId: '1024', totalMinor: 1000 },
      lines: [{ ...order().lines[0], name: 'Coffee mug', sku: 'C-1' }],
    });
    expect(filterOrders([sale], '#1024 mug', {}, 'UTC')).toEqual([sale]);
    expect(filterOrders([sale], 'mug #1024', {}, 'UTC')).toEqual([sale]);
    expect(filterOrders([sale], '#', {}, 'UTC')).toEqual([]);
    expect(filterOrders([sale], '...', {}, 'UTC')).toEqual([]);
  });

  it('includes both boundary days of a UTC date range and excludes the next day', () => {
    const first = order({ id: 'first', createdAt: '2026-11-10T00:00:00.000Z' });
    const last = order({ id: 'last', createdAt: '2026-11-11T23:59:59.999Z' });
    const after = order({ id: 'after', createdAt: '2026-11-12T00:00:00.000Z' });
    expect(filterOrders([first, after, last], '', {
      dateRange: { from: '2026-11-10', to: '2026-11-11' },
    }, 'UTC')).toEqual([first, last]);
  });

  it('combines criteria with AND and preserves order without criteria', () => {
    const selected = order({ customer: { id: 'customer-a' } });
    const pending = order({ id: 'pending', customer: { id: 'customer-a' }, syncStatus: 'pending' });
    const other = order({ id: 'other', customer: { id: 'customer-b' } });
    const orders = [other, pending, selected];
    expect(filterOrders(orders, '', { status: 'completed', customerId: 'customer-a' }, 'UTC')).toEqual([selected]);
    expect(filterOrders(orders, '', {}, 'UTC')).toEqual(orders);
    expect(filterOrders(orders, '', {
      cashierId: 'ignored', storeId: 'ignored', createdVia: 'ignored',
    }, 'UTC')).toEqual(orders);
  });

  it('keeps only sales without a customer id or email for the guest filter', () => {
    const guest = order();
    const identified = order({ customer: { id: 'cus_1' } });
    const emailed = order({ customer: { email: 'buyer@example.test' } });
    expect(filterOrders([guest, identified, emailed], '', { customerId: 'guest' }, 'UTC')).toEqual([guest]);
  });

  it('offers present payments, distinct sorted customer labels and all Medusa statuses', () => {
    const named = order({ customer: { id: 'named', name: 'Zoe', email: 'unused@example.test' } });
    const emailed = order({ customer: { id: 'emailed', email: 'amy@example.test' },
      payments: [{ id: 'card', method: 'external', amountMinor: 1000 }] });
    const idOnly = order({ customer: { id: 'customer-b' } });
    const noId = order({ customer: { name: 'Skipped' } });
    const cashOption = { value: 'cash', label: 'Cash', kind: 'cash' };
    const cardOption = { value: 'external', label: 'Card terminal', kind: 'card' };
    const status = [
      { value: 'completed', label: 'Completed' },
      { value: 'pending', label: 'Pending' },
      { value: 'requires_action', label: 'On hold' },
      { value: 'canceled', label: 'Cancelled' },
    ];
    expect(orderFilterOptions([emailed, named, idOnly, named, noId, order()])).toEqual({
      status,
      paymentMethod: [cashOption, cardOption],
      customer: [
        { value: 'emailed', label: 'amy@example.test', email: 'amy@example.test' },
        { value: 'customer-b', label: 'customer-b' },
        { value: 'named', label: 'Zoe', email: 'unused@example.test' },
      ],
    });
    expect(orderFilterOptions([named]).paymentMethod).toEqual([cashOption]);
    expect(orderFilterOptions([emailed]).paymentMethod).toEqual([cardOption]);
    expect(orderFilterOptions([])).toEqual({ status, paymentMethod: [], customer: [] });
  });

  it('keeps the first label and takes the first available email from later orders', () => {
    const first = order({ customer: { id: 'ada', name: 'Ada' } });
    const later = order({ customer: { id: 'ada', name: 'Ada Lovelace', email: 'ada@example.test' } });
    const last = order({ customer: { id: 'ada', email: 'other@example.test' } });
    expect(orderFilterOptions([first, later, last]).customer).toEqual([
      { value: 'ada', label: 'Ada', email: 'ada@example.test' },
    ]);
  });
});

describe('ordersScreenFilterFields', () => {
  it('shows the fields the connector advertises, in the bar\'s order, and none without the capability', () => {
    expect(ordersScreenFilterFields(['status', 'customerId', 'dateRange'])).toEqual(['status', 'customerId', 'dateRange']);
    expect(ordersScreenFilterFields(['dateRange', 'paymentMethod', 'customerId', 'status']))
      .toEqual(['status', 'paymentMethod', 'customerId', 'dateRange']);
    expect(ordersScreenFilterFields(['status', 'cashierId', 'registerId', 'storeId', 'createdVia'])).toEqual(['status', 'registerId']);
    expect(ordersScreenFilterFields(undefined)).toEqual([]);
  });
});
