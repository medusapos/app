import { describe, expect, it } from 'vitest';
import type { StoreOrder, StoreOrderLine } from '@tallyui/core';
import { buildReopenCart, reopenLeftOut, requestReopen, takeReopen } from './reopen-order';

const line = (name: string, quantity: number, variantId?: string): StoreOrderLine =>
  ({ id: `line_${name}`, name, quantity, variantId, subtotalMinor: 0, subtotalTaxMinor: 0, totalMinor: 0, taxMinor: 0 });
const order = (lines: StoreOrderLine[], customer: StoreOrder['customer'] = null): StoreOrder => ({
  id: 'order_1', reference: '1001', status: 'completed', placedAt: '2026-11-24T09:00:00.000Z', currency: 'EUR',
  pricesIncludeTax: false, customer, lines, fees: [], shipping: [], coupons: [], taxLines: [], discountMinor: 0,
  discountTaxMinor: 0, taxMinor: 0, totalMinor: 0, payments: [], refunds: [],
});
// The catalogue's entries by variant id; the reopen takes them as they are, prices and all.
const catalogue = new Map([['blue', { variant: { id: 'blue' } }], ['red', { variant: { id: 'red' } }]]);
const lookup = (variantId: string) => catalogue.get(variantId);

it('drops a reopen taken by another store and returns a matching request only once', () => {
  const placed = order([line('Red hat', 1, 'red')]);
  requestReopen(placed, 'https://a.test');
  expect(takeReopen('https://b.test')).toBeNull();
  expect(takeReopen('https://a.test')).toBeNull();
  requestReopen(placed, 'https://a.test');
  expect(takeReopen('https://a.test')).toBe(placed);
  expect(takeReopen('https://a.test')).toBeNull();
});

const coupon = (code: string) => ({ code, discountMinor: 100, discountTaxMinor: 0 });
const shipping = (totalMinor: number) => [{ name: 'Post', totalMinor, taxMinor: 0 }];
it.each<[string, Partial<StoreOrder>, string | null]>([
  ['no extras', {}, null],
  ['a discount without a coupon', { discountMinor: 100 }, "Order #1001 had a discount. It isn't on this new sale."],
  ['one coupon', { discountMinor: 100, coupons: [coupon('SAVE10')] }, "Order #1001 had a discount (SAVE10). It isn't on this new sale."],
  ['two coupons and no discount amount', { coupons: [coupon('SAVE10'), coupon('SPRING')] }, "Order #1001 had a discount (SAVE10, SPRING). It isn't on this new sale."],
  ['free shipping', { shipping: shipping(0) }, null],
  ['shipping', { shipping: shipping(500) }, "Order #1001 had shipping. It isn't on this new sale."],
  ['a discount and shipping', { discountMinor: 100, shipping: shipping(500) }, "Order #1001 had a discount and shipping. They aren't on this new sale."],
])('says what a reopened sale leaves behind: %s', (_name, extras, text) => {
  expect(reopenLeftOut({ ...order([]), ...extras })).toBe(text);
});

describe('buildReopenCart', () => {
  const taxIds = [{ type: 'eu_vat', value: 'DE123456789', country: 'DE' }];
  const customer = { id: 'ada', name: 'Ada Lovelace' };
  const taxedOrder = order([], { ...customer, taxIds });

  it('copies customer tax IDs when enabled', () => {
    expect(buildReopenCart(taxedOrder, lookup, { taxIds: true })).toStrictEqual({ lines: [], customer: { ...customer, taxIds } });
  });

  it('omits customer tax IDs by default', () => {
    expect(buildReopenCart(taxedOrder, lookup)).toStrictEqual({ lines: [], customer });
  });

  it('keeps an order with tax IDs but no customer id a guest', () => {
    expect(buildReopenCart(order([], { taxIds }), lookup, { taxIds: true })).toStrictEqual({ lines: [], customer: null });
  });

  it("builds the order's lines with their quantities and its customer, from the catalogue", () => {
    const placed = order([line('Red hat', 3, 'red'), line('Blue shirt', 1, 'blue')],
      { id: 'ada', name: 'Ada Lovelace', email: 'ada@example.test' });
    const expected = {
      lines: [{ entry: catalogue.get('red'), quantity: 3 }, { entry: catalogue.get('blue'), quantity: 1 }],
      customer: { id: 'ada', name: 'Ada Lovelace', email: 'ada@example.test' },
    };
    expect(buildReopenCart(placed, lookup)).toStrictEqual(expected);
    const billingAddress = { city: 'Copenhagen', postcode: '1050' };
    expect(buildReopenCart({ ...placed, billingAddress }, lookup)).toStrictEqual({
      ...expected, customer: { ...expected.customer, billing: billingAddress },
    });
  });

  it('keeps a shipping-only address without adding a billing key', () => {
    const customer = { id: 'ada', name: 'Ada Lovelace', email: 'ada@example.test' };
    const shippingAddress = { city: 'Aarhus', postcode: '8000' };
    const placed = order([line('Red hat', 1, 'red')], customer);
    expect(buildReopenCart({ ...placed, shippingAddress }, lookup)).toStrictEqual({
      lines: [{ entry: catalogue.get('red'), quantity: 1 }], customer: { ...customer, shipping: shippingAddress },
    });
  });

  it('keeps both order addresses only when the customer has an id', () => {
    const guest = { name: 'Ada Lovelace', email: 'ada@example.test' };
    const customer = { ...guest, id: 'ada' };
    const billingAddress = { city: 'Copenhagen', postcode: '1050' };
    const shippingAddress = { city: 'Aarhus', postcode: '8000' };
    const placed = { ...order([line('Red hat', 1, 'red')], guest), billingAddress, shippingAddress };
    const lines = [{ entry: catalogue.get('red'), quantity: 1 }];
    expect(buildReopenCart(placed, lookup)).toStrictEqual({ lines, customer: null });
    expect(buildReopenCart({ ...placed, customer }, lookup)).toStrictEqual({
      lines, customer: { ...customer, billing: billingAddress, shipping: shippingAddress },
    });
  });

  describe('till orders', () => {
    const customer = { id: 'ada', name: 'Ada Lovelace' };
    const billingAddress = { city: 'Copenhagen', postcode: '1050' };
    const placed = { ...order([line('Red hat', 1, 'red')], customer), clientOrderId: 'till_1', billingAddress };
    const lines = [{ entry: catalogue.get('red'), quantity: 1 }];

    it('keeps distinct billing but not store shipping', () => {
      const shippingAddress = { city: 'Copenhagen', postcode: '2100' };
      expect(buildReopenCart({ ...placed, shippingAddress }, lookup)).toStrictEqual({ lines, customer: { ...customer, billing: billingAddress } });
    });

    it('omits both addresses when billing matches store shipping regardless of key order', () => {
      const shippingAddress = { postcode: '1050', city: 'Copenhagen' };
      expect(buildReopenCart({ ...placed, shippingAddress }, lookup)).toStrictEqual({ lines, customer });
    });

    it('keeps billing when shipping is absent', () => {
      expect(buildReopenCart(placed, lookup)).toStrictEqual({ lines, customer: { ...customer, billing: billingAddress } });
    });
  });

  it('refuses an order whose variant is no longer in the catalogue, naming the line', () => {
    const placed = order([line('Blue shirt', 1, 'blue'), line('Old scarf', 2, 'gone'), line('Older cap', 1, 'gone2')]);
    expect(buildReopenCart(placed, lookup)).toBe('Can\'t reopen: "Old scarf" is no longer for sale.');
  });

  it('refuses a custom line without a variant', () => {
    expect(buildReopenCart(order([line('Blue shirt', 1, 'blue'), line('Gift wrap', 1)]), lookup))
      .toBe('Can\'t reopen: "Gift wrap" is no longer for sale.');
  });

  it('a guest order builds no customer', () => {
    expect(buildReopenCart(order([line('Blue shirt', 2, 'blue')]), lookup))
      .toEqual({ lines: [{ entry: catalogue.get('blue'), quantity: 2 }], customer: null });
  });
});
