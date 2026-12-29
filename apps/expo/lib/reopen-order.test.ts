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
const till = { clientOrderId: 'till_1' };
const charge = (name: string, totalMinor: number) => ({ name, totalMinor, taxMinor: 0 });
const fee = (name: string, totalMinor = 200): StoreOrderLine => ({ ...line(name, 1), totalMinor });
const typedIn = (name: string): StoreOrderLine => ({ ...fee(name), clientLineId: `till_${name}` });
const shipping = (totalMinor: number) => [{ name: 'Post', totalMinor, taxMinor: 0 }];
it.each<[string, Partial<StoreOrder>, string | null]>([
  ['no extras', {}, null],
  ['a discount without a coupon', { discountMinor: 100 }, "Order #1001 had a discount. It isn't on this new sale."],
  ['one coupon', { discountMinor: 100, coupons: [coupon('SAVE10')] }, "Order #1001 had a discount (SAVE10). It isn't on this new sale."],
  ['two coupons and no discount amount', { coupons: [coupon('SAVE10'), coupon('SPRING')] }, "Order #1001 had a discount (SAVE10, SPRING). It isn't on this new sale."],
  ['free shipping', { shipping: shipping(0) }, null],
  ['shipping', { shipping: shipping(500) }, "Order #1001 had shipping. It isn't on this new sale."],
  ['a discount and shipping', { discountMinor: 100, shipping: shipping(500) }, "Order #1001 had a discount and shipping. They aren't on this new sale."],
  ['a fee', { ...till, lines: [fee('Gift wrap')] }, "Order #1001 had a fee (Gift wrap). It isn't on this new sale."],
  ['fee lines and store fees, in order, the same name twice', { ...till, lines: [fee('Gift wrap'), line('Red hat', 1, 'red'), fee('Deposit')], fees: [charge('Gift wrap', 200)] },
    "Order #1001 had fees (Gift wrap, Deposit, Gift wrap). They aren't on this new sale."],
  ['a negative fee', { ...till, fees: [charge('Goodwill', -300)] }, "Order #1001 had a fee (Goodwill). It isn't on this new sale."],
  ['a fee of 0', { ...till, lines: [fee('Free wrap', 0)], fees: [charge('Nothing', 0)] }, null],
  ['a fee of 0 beside another', { ...till, lines: [fee('Free wrap', 0), fee('Gift wrap')] }, "Order #1001 had a fee (Gift wrap). It isn't on this new sale."],
  ['a discount and a fee', { ...till, discountMinor: 100, lines: [fee('Gift wrap')] }, "Order #1001 had a discount and a fee (Gift wrap). They aren't on this new sale."],
  ['a fee and shipping', { ...till, lines: [fee('Gift wrap')], shipping: shipping(500) }, "Order #1001 had a fee (Gift wrap) and shipping. They aren't on this new sale."],
  ['all three', { ...till, coupons: [coupon('SUMMER')], lines: [fee('Gift wrap')], shipping: shipping(500) },
    "Order #1001 had a discount (SUMMER), a fee (Gift wrap) and shipping. They aren't on this new sale."],
  ["a typed-in product, which isn't a fee", { ...till, lines: [typedIn('Engraving')] }, null],
  ["a web order's line without a variant", { lines: [fee('Gift wrap')], fees: [charge('Handling', 200)] }, null],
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

  const red = line('Red hat', 3, 'red');
  const blue = line('Blue shirt', 1, 'blue');
  const products = { lines: [{ entry: catalogue.get('red'), quantity: 3 }, { entry: catalogue.get('blue'), quantity: 1 }], customer: null };
  const typedInRefusal = 'Can\'t reopen: "Engraving" was typed in at the till, so it can\'t be added again.';
  const goneRefusal = 'Can\'t reopen: "Old scarf" is no longer for sale.';
  const noProducts = "Can't reopen: this order has no products.";
  const gone = line('Old scarf', 1, 'gone');
  it.each<[string, Partial<StoreOrder>, unknown]>([
    ['R1 a fee line stays behind', { ...till, lines: [red, fee('Gift wrap'), blue] }, products],
    ['R2 store fees stay behind', { ...till, lines: [red, blue], fees: [charge('Gift wrap', 200)] }, products],
    ['R3 a typed-in product refuses', { ...till, lines: [red, typedIn('Engraving')] }, typedInRefusal],
    ['R4 a variant no longer sold refuses', { ...till, lines: [red, gone] }, goneRefusal],
    ["R5 a web order's line without a variant refuses", { lines: [red, line('Old scarf', 1)] }, goneRefusal],
    ['R6 only fee lines', { ...till, lines: [fee('Gift wrap')] }, noProducts],
    ['R6 only store fees', { ...till, fees: [charge('Gift wrap', 200)] }, noProducts],
    ['R7 nothing at all', till, { lines: [], customer: null }],
    ['R8 a fee before a refused line', { ...till, lines: [fee('Gift wrap'), gone, typedIn('Engraving')] }, goneRefusal],
    ['R8 a fee after a refused line', { ...till, lines: [typedIn('Engraving'), gone, fee('Gift wrap')] }, typedInRefusal],
  ])('%s', (_name, extras, expected) => {
    expect(buildReopenCart({ ...order([]), ...extras }, lookup)).toStrictEqual(expected);
  });

  it('a guest order builds no customer', () => {
    expect(buildReopenCart(order([line('Blue shirt', 2, 'blue')]), lookup))
      .toEqual({ lines: [{ entry: catalogue.get('blue'), quantity: 2 }], customer: null });
  });
});
