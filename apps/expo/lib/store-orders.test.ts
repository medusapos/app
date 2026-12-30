import { describe, expect, it } from 'vitest';
import type { StoreOrder } from '@tallyui/core';
import { createOrderBuilder, finalizeOrder, type PosOrder } from '@tallyui/pos';
import { mergeOrderRows, storeOrderDetailFigures, storeOrderStatus, withSoldFigures } from './store-orders';

function sale(createdAt: string, syncStatus: PosOrder['syncStatus'] = 'applied'): PosOrder {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
  builder.addPayment({ method: 'cash', amountMinor: 1200 });
  return { ...finalizeOrder(builder.getSnapshot()), createdAt, syncStatus };
}

function storeOrder(id: string, extra: Partial<StoreOrder> = {}): StoreOrder {
  return {
    id, reference: id.replace('order_', ''), status: 'completed', placedAt: '2026-11-24T09:00:00.000Z', currency: 'EUR',
    pricesIncludeTax: false, customer: null, lines: [], fees: [], shipping: [], coupons: [], taxLines: [],
    discountMinor: 0, discountTaxMinor: 0, taxMinor: 0, totalMinor: 0, payments: [], refunds: [], ...extra,
  };
}

describe('mergeOrderRows', () => {
  it('lists the unsent sales newest first, then the store orders in the store\'s order', () => {
    const older = sale('2026-11-24T08:00:00.000Z', 'pending');
    const newer = sale('2026-11-24T10:00:00.000Z', 'pending');
    const rows = mergeOrderRows([older, newer], [older, newer], [storeOrder('order_2'), storeOrder('order_1')]);
    expect(rows.map((row) => [row.kind, row.key])).toEqual([
      ['local', newer.id], ['local', older.id], ['store', 'order_2'], ['store', 'order_1'],
    ]);
  });

  it('a store order the till created renders as the till\'s sale, keyed by its id, once', () => {
    const mine = sale('2026-11-24T08:00:00.000Z');
    const refunds = [{ id: 'refund_1', amountMinor: 150 }];
    const rows = mergeOrderRows([], [mine], [storeOrder('order_9', { clientOrderId: mine.id, status: 'canceled', refunds }), storeOrder('order_8')]);
    expect(rows).toEqual([{ kind: 'local', key: mine.id, order: mine, storeId: 'order_9', storeStatus: 'canceled', refunds },
      { kind: 'store', key: 'order_8', order: storeOrder('order_8') }]);
  });

  it('an unsent sale the store already lists stays one row, the till\'s, where the unsent sales are', () => {
    const pending = sale('2026-11-24T08:00:00.000Z', 'pending');
    const rows = mergeOrderRows([pending], [pending], [storeOrder('order_7'), storeOrder('order_9', { clientOrderId: pending.id })]);
    expect(rows.map((row) => row.key)).toEqual([pending.id, 'order_7']);
    // Listed where the unsent sales are, it is not the store's row and names no store order.
    expect(rows[0]).toEqual({ kind: 'local', key: pending.id, order: pending });
    expect(rows[0]).not.toHaveProperty('refunds');
    expect(rows[0]).not.toHaveProperty('storeStatus');
  });

  it('a store order whose clientOrderId names no sale on this till is the store\'s row', () => {
    const rows = mergeOrderRows([], [], [storeOrder('order_5', { clientOrderId: 'another-till' })]);
    expect(rows).toEqual([{ kind: 'store', key: 'order_5', order: storeOrder('order_5', { clientOrderId: 'another-till' }) }]);
  });

  it('an order on two loaded pages is listed once', () => {
    expect(mergeOrderRows([], [], [storeOrder('order_1'), storeOrder('order_1')]).map((row) => row.key)).toEqual(['order_1']);
  });
});

describe('storeOrderStatus', () => {
  it.each([
    ['completed', 'completed'], ['pending', 'pending'], ['canceled', 'canceled'], ['requires_action', 'on-hold'],
    ['draft', 'pending'], ['archived', 'completed'], ['something_new', 'pending'], ['constructor', 'pending'],
  ])('Medusa\'s %s shows as %s', (status, badge) => {
    expect(storeOrderStatus(status)).toBe(badge);
  });
});

describe('storeOrderDetailFigures', () => {
  it('adds an image only to the line with a matching Medusa id', () => {
    const order = storeOrder('order_1', { lines: [
      { id: 'l1', name: 'Hat', quantity: 1, subtotalMinor: 500, subtotalTaxMinor: 0, totalMinor: 500, taxMinor: 0 },
      { id: 'l2', name: 'Shirt', quantity: 1, subtotalMinor: 1200, subtotalTaxMinor: 0, totalMinor: 1200, taxMinor: 0 },
    ], totalMinor: 1700 });
    const imageUrl = 'https://store.test/shirt.jpg';
    const { lineItems } = storeOrderDetailFigures(order, new Map([['l2', imageUrl]]));
    expect(lineItems[0]).not.toHaveProperty('imageUrl');
    expect(lineItems[1]).toMatchObject({ name: 'Shirt', imageUrl });
  });

  it.each([
    { pricesIncludeTax: true, unitPrice: '€10.80', originalUnitPrice: '€12.00', total: '€21.60' },
    { pricesIncludeTax: false, unitPrice: '€9.00', originalUnitPrice: '€10.00', total: '€18.00' },
  ])('L3: shows the discounted store price and original with pricesIncludeTax=$pricesIncludeTax', ({ pricesIncludeTax, unitPrice, originalUnitPrice, total }) => {
    const order = storeOrder('order_1', {
      pricesIncludeTax,
      lines: [{ id: 'l1', name: 'Shirt', quantity: 2, subtotalMinor: 2000, subtotalTaxMinor: 400, totalMinor: 1800, taxMinor: 360 }],
      discountMinor: 200, discountTaxMinor: 40, taxMinor: 360, totalMinor: 2160,
    });
    expect(storeOrderDetailFigures(order).lineItems[0]).toMatchObject({ unitPrice, originalUnitPrice, total });
  });

  it('strikes the original price and keeps the totals on a discounted tax-exempt store order', () => {
    const order = storeOrder('order_1', {
      taxExempt: true,
      lines: [{ id: 'l1', name: 'Shirt', quantity: 2, subtotalMinor: 2400, subtotalTaxMinor: 0, totalMinor: 2160, taxMinor: 0 }],
      discountMinor: 240, taxMinor: 0, totalMinor: 2160,
    });
    expect(storeOrderDetailFigures(order)).toMatchObject({
      lineItems: [{ quantity: 2, unitPrice: '€10.80', originalUnitPrice: '€12.00', total: '€21.60' }],
      subtotal: '€24.00', discount: '−€2.40', tax: '€0.00', total: '€21.60',
      taxLines: [{ label: 'Tax exempt', amount: '€0.00' }],
    });
  });

  it('shows zero and the original price when the discount makes a line free', () => {
    const order = storeOrder('order_1', {
      lines: [{ id: 'l1', name: 'Shirt', quantity: 2, subtotalMinor: 2000, subtotalTaxMinor: 0, totalMinor: 0, taxMinor: 0 }],
      discountMinor: 2000,
    });
    expect(storeOrderDetailFigures(order).lineItems[0]).toMatchObject({ unitPrice: '€0.00', originalUnitPrice: '€10.00', total: '€0.00' });
  });

  it.each([[1000, '€3.33'], [1001, '€3.34']] as const)('L4: rounds a store total of %i minor units divided by three', (amount, unitPrice) => {
    const order = storeOrder('order_1', {
      lines: [{ id: 'l1', name: 'Shirt', quantity: 3, subtotalMinor: amount, subtotalTaxMinor: 0, totalMinor: amount, taxMinor: 0 }],
      totalMinor: amount,
    });
    expect(storeOrderDetailFigures(order).lineItems[0].unitPrice).toBe(unitPrice);
  });

  it('formats the receipt builder\'s figures, with Discount and Shipping only when the order has them', () => {
    const plain = storeOrder('order_1', {
      lines: [{ id: 'l1', name: 'Blue shirt', quantity: 2, subtotalMinor: 2400, subtotalTaxMinor: 0, totalMinor: 2400, taxMinor: 0 }],
      totalMinor: 2400,
    });
    expect(storeOrderDetailFigures(plain)).toEqual({
      lineItems: [{ name: 'Blue shirt', quantity: 2, unitPrice: '€12.00', total: '€24.00' }], subtotal: '€24.00', total: '€24.00', taxLines: [],
    });
    expect(storeOrderDetailFigures(plain)).not.toHaveProperty('tax');
    const full = storeOrder('order_2', {
      lines: [{ id: 'l1', name: 'Blue shirt', quantity: 1, subtotalMinor: 1200, subtotalTaxMinor: 240, totalMinor: 1000, taxMinor: 200 }],
      shipping: [{ name: 'Courier', totalMinor: 500, taxMinor: 100 }],
      taxLines: [{ label: 'VAT 20%', ratePpm: 200_000, amountMinor: 300 }], taxMinor: 300, totalMinor: 1800,
    });
    expect(storeOrderDetailFigures(full)).toMatchObject({
      subtotal: '€12.00', discount: '−€2.00', shipping: '€5.00', tax: '€3.00', total: '€18.00',
      taxLines: [{ label: 'VAT 20%', amount: '€3.00' }],
    });
  });

  it('marks the store tax label when the price includes tax', () => {
    const order = storeOrder('order_4', {
      pricesIncludeTax: true,
      lines: [{ id: 'l1', name: 'Blue shirt', quantity: 1, subtotalMinor: 1000, subtotalTaxMinor: 200, totalMinor: 1000, taxMinor: 200 }],
      taxLines: [{ label: 'VAT 20%', ratePpm: 200_000, amountMinor: 200 }], taxMinor: 200, totalMinor: 1200,
    });
    expect(storeOrderDetailFigures(order).taxLines).toEqual([{ label: 'incl. VAT 20%', amount: '€2.00' }]);
  });

  it('shows each named tax with its rate and amount without changing the order labels', () => {
    const order = storeOrder('order_5', {
      taxLines: [
        { label: 'US', ratePpm: 100_000, amountMinor: 100 },
        { label: 'US AL', ratePpm: 20_000, amountMinor: 20 },
      ], taxMinor: 120, totalMinor: 1120,
    });
    expect(storeOrderDetailFigures(order).taxLines).toEqual([
      { label: 'US 10%', amount: '€1.00' },
      { label: 'US AL 2%', amount: '€0.20' },
    ]);
    expect(order.taxLines.map((line) => line.label)).toEqual(['US', 'US AL']);
  });

  it('keeps decimal places in the store tax rate', () => {
    const order = storeOrder('order_6', {
      taxLines: [{ label: 'US NY', ratePpm: 88_750, amountMinor: 71 }], taxMinor: 71, totalMinor: 871,
    });
    expect(storeOrderDetailFigures(order).taxLines).toEqual([{ label: 'US NY 8.875%', amount: '€0.71' }]);
  });

  it('puts incl. before the tax name and rate when prices include tax', () => {
    const order = storeOrder('order_7', {
      pricesIncludeTax: true,
      taxLines: [{ label: 'US', ratePpm: 100_000, amountMinor: 100 }], taxMinor: 100, totalMinor: 1100,
    });
    expect(storeOrderDetailFigures(order).taxLines).toEqual([{ label: 'incl. US 10%', amount: '€1.00' }]);
  });

  it('keeps the Tax exempt label for an exempt store order', () => {
    const order = storeOrder('order_8', {
      taxExempt: true, taxLines: [{ label: 'US', ratePpm: 100_000, amountMinor: 0 }],
    });
    expect(storeOrderDetailFigures(order).taxLines).toEqual([{ label: 'Tax exempt', amount: '€0.00' }]);
  });

  it('L7: keeps the Tax row beside a store rate line of zero', () => {
    const figures = storeOrderDetailFigures(storeOrder('order_9', { taxLines: [{ label: 'Zero rated', ratePpm: 0, amountMinor: 0 }] }));
    expect(figures.tax).toBe('€0.00');
    expect(figures.taxLines).toEqual([{ label: 'Zero rated 0%', amount: '€0.00' }]);
  });

  it('L9: keeps a negative tax', () => {
    const figures = storeOrderDetailFigures(storeOrder('order_10', { taxMinor: -240, totalMinor: -1440 }));
    expect(figures).toMatchObject({ tax: '-€2.40', taxLines: [] });
  });

  it('names each store fee and keeps one fees row for them all', () => {
    const order = storeOrder('order_3', {
      fees: [{ name: 'Handling', totalMinor: 150, taxMinor: 0 }, { name: 'Gift wrap', totalMinor: 75, taxMinor: 0 }],
      totalMinor: 225,
    });
    const figures = storeOrderDetailFigures(order);
    expect(figures.feeLines).toEqual([{ name: 'Handling', amount: '€1.50' }, { name: 'Gift wrap', amount: '€0.75' }]);
    expect(figures.fees).toBe('€2.25');
  });

  it('leaves the fees row out when the fees come to zero, keeps free shipping and a negative fee', () => {
    const figures = (feeMinor: number) => storeOrderDetailFigures(storeOrder('order_5', {
      fees: [{ name: 'Gift wrap', totalMinor: feeMinor, taxMinor: 0 }], shipping: [{ name: 'Courier', totalMinor: 0, taxMinor: 0 }],
      totalMinor: feeMinor,
    }));
    expect(figures(0).fees).toBeUndefined();
    expect(figures(0).shipping).toBe('€0.00');
    expect(figures(-150).fees).toBe('-€1.50');
  });
});

describe('withSoldFigures', () => {
  type Line = StoreOrder['lines'][number];
  const rate = { code: 'DK25', ratePpm: 250_000 };
  // One product line as Medusa gives it: its totals and tax cover the units not returned. Tax is 25 % of the net.
  const live = (id: string, quantity: number, unitNet: number, returned = 0): Line => {
    const net = (quantity - returned) * unitNet;
    return { id, name: id, quantity, subtotalMinor: net, subtotalTaxMinor: net / 4, totalMinor: net, taxMinor: net / 4, taxLines: [{ ...rate, amountMinor: net / 4 }] };
  };
  // The same line in the reread (contract 7): the sold figures beside the live ones, its tax rows the sold tax.
  const sold = (id: string, quantity: number, unitNet: number, returned = 0): Line => {
    const net = quantity * unitNet;
    return { ...live(id, quantity, unitNet, returned), soldTotalMinor: net, soldTaxMinor: net / 4, returnedQuantity: returned, taxLines: [{ ...rate, amountMinor: net / 4 }] };
  };
  // The order around them: live totals, and payments that keep the full captured amount.
  const around = (lines: Line[], paidMinor: number, extra: Partial<StoreOrder> = {}) => {
    const net = lines.reduce((sum, line) => sum + line.totalMinor, 0);
    const taxMinor = lines.reduce((sum, line) => sum + line.taxMinor, 0);
    return storeOrder('order_1', { lines, taxLines: [{ label: 'VAT', ...rate, amountMinor: taxMinor }], taxMinor, totalMinor: net + taxMinor,
      payments: [{ method: 'pp_system_default', amountMinor: paidMinor }], ...extra });
  };
  const figures = (order: StoreOrder, reread?: StoreOrder | null, fromThisCopy?: boolean) => storeOrderDetailFigures(withSoldFigures(order, reread, fromThisCopy));
  const listed = around([live('hat', 3, 200, 1)], 750);
  const reread = around([sold('hat', 3, 200, 1)], 750);
  // With the tax added, a line shows its net and the Tax row stands beside it, as on every store order.
  const asSold = { lineItems: [{ quantity: 3, total: '€6.00' }], subtotal: '€6.00', tax: '€1.50', total: '€7.50', taxLines: [{ label: 'VAT 25%', amount: '€1.50' }] };
  const asLive = { lineItems: [{ quantity: 3, total: '€4.00' }], subtotal: '€4.00', tax: '€1.00', total: '€5.00', taxLines: [{ label: 'VAT 25%', amount: '€1.00' }] };

  it('row 1: one of three returned, tax added, shows as sold', () => {
    expect(figures(listed, reread)).toMatchObject(asSold);
  });

  it('row 2: one of three returned, tax in the price, shows as sold', () => {
    const inPrice = { pricesIncludeTax: true };
    const order = around([live('hat', 3, 160, 1)], 600, inPrice);
    expect(figures(order)).toMatchObject({ lineItems: [{ total: '€4.00' }], tax: '€0.80', total: '€4.00' });
    expect(figures(order, around([sold('hat', 3, 160, 1)], 600, inPrice))).toMatchObject({
      lineItems: [{ quantity: 3, total: '€6.00' }], tax: '€1.20', total: '€6.00', taxLines: [{ label: 'incl. VAT 25%', amount: '€1.20' }] });
  });

  it('row 3: all three returned shows as sold', () => {
    const order = around([live('hat', 3, 200, 3)], 750);
    expect(figures(order)).toMatchObject({ lineItems: [{ total: '€0.00' }], total: '€0.00' });
    expect(figures(order, around([sold('hat', 3, 200, 3)], 750))).toMatchObject(asSold);
  });

  it('row 4: the returned line shows as sold and the untouched one is unchanged, in the order of the list copy', () => {
    const order = around([live('hat', 3, 200, 1), live('mug', 1, 1000)], 2000);
    expect(figures(order, around([sold('mug', 1, 1000), sold('hat', 3, 200, 1)], 2000))).toMatchObject({
      lineItems: [{ name: 'hat', quantity: 3, total: '€6.00' }, { name: 'mug', quantity: 1, total: '€10.00' }],
      tax: '€4.00', total: '€20.00', taxLines: [{ amount: '€4.00' }] });
  });

  it.each([['row 5: no reread', null], ['row 5: a reread not asked for', undefined], ["row 6: another order's reread", { ...reread, id: 'order_2' }],
    ['a reread without sold figures', { ...listed, status: 'canceled' }]])('%s gives the same order and its live figures', (_, read) => {
    expect(withSoldFigures(listed, read)).toBe(listed);
    expect(figures(listed, read)).toMatchObject(asLive);
  });

  it('row 7: an order without a return keeps its figures, discount and coupon', () => {
    const cut = (line: Line): Line => ({ ...line, subtotalMinor: 1200, subtotalTaxMinor: 300 });
    const discount = { discountMinor: 200, discountTaxMinor: 50, coupons: [{ code: 'SAVE', discountMinor: 200, discountTaxMinor: 50 }] };
    const order = around([cut(live('hat', 1, 1000))], 1250, discount);
    const read = around([cut(sold('hat', 1, 1000))], 1250, discount);
    expect(figures(order, read)).toEqual(storeOrderDetailFigures(order));
    expect(figures(order, read)).toMatchObject({ lineItems: [{ originalUnitPrice: '€12.00', total: '€10.00' }], discount: '−€2.00', tax: '€2.50', total: '€12.50' });
    expect(withSoldFigures(order, read).coupons).toEqual(discount.coupons);
  });

  it("row 8: an exchange, whose payments are not the sum of what was sold, keeps the store's figures", () => {
    // 1 of 3 hats (€2.50) went back for a €5.00 mug: €7.50 and then €2.50 paid, €12.50 sold in all.
    const order = around([live('hat', 3, 200, 1), live('mug', 1, 400)], 1000);
    const read = around([sold('hat', 3, 200, 1), sold('mug', 1, 400)], 1000);
    expect(figures(order, read)).toEqual(storeOrderDetailFigures(order));
    expect(figures(order, read)).toMatchObject({ lineItems: [{ total: '€4.00' }, { total: '€4.00' }], total: '€10.00' });
  });

  it('3 hats became 5 since the reread: the total of the 5, before and after the new reread', () => {
    const order = around([live('hat', 5, 200, 1)], 750);
    expect(withSoldFigures(order, reread)).toBe(order);
    expect(figures(order, reread).total).toBe('€10.00');
    // €7.50 paid is not the €12.50 sold, so the store's figures stay.
    expect(figures(order, around([sold('hat', 5, 200, 1)], 750)).total).toBe('€10.00');
  });

  it('returned once more since the reread: the list copy itself, then as sold with the new reread', () => {
    const order = around([live('hat', 3, 200, 2)], 750);
    expect(withSoldFigures(order, reread)).toBe(order);
    expect(figures(order, around([sold('hat', 3, 200, 2)], 750))).toMatchObject(asSold);
  });

  const mug = live('mug', 1, 400);
  const hat = live('hat', 3, 200, 1);
  it.each([
    ['another price', [live('hat', 3, 300, 1)], [sold('hat', 3, 200, 1)]],
    ['a line added', [hat, mug], [sold('hat', 3, 200, 1)]],
    ['a line removed', [hat], [sold('hat', 3, 200, 1), sold('mug', 1, 400)]],
    ['a line replaced by another', [hat, mug], [sold('hat', 3, 200, 1), sold('pin', 1, 400)]],
    ['another quantity at the same total', [{ ...hat, quantity: 4 }], [sold('hat', 3, 200, 1)]],
    ['another tax at the same total', [{ ...hat, taxMinor: 60 }], [sold('hat', 3, 200, 1)]],
  ])('%s since the reread: the list copy itself', (_, lines, readLines) => {
    const order = around(lines, 750);
    expect(withSoldFigures(order, around(readLines, 750))).toBe(order);
  });

  const hats = (returned: number, quantity = 3, unitNet = 200) => around([live('hat', quantity, unitNet, returned)], 750);
  const reads = (returned: number, quantity = 3, unitNet = 200) => around([sold('hat', quantity, unitNet, returned)], 750);
  it.each([
    ['1: both 1 returned, read from this copy', hats(1), reads(1), true, '€7.50'],
    ['2: 1 returned, the read from this copy has 2', hats(1), reads(2), true, '€7.50'],
    ['4: both 2 returned, read from an earlier copy', hats(2), reads(2), false, '€7.50'],
    ['5: 0 returned, the read from this copy has 1', hats(0), reads(1), true, '€7.50'],
  ])('age row %s: as sold', (_, order, read, fromThisCopy, total) => {
    expect(withSoldFigures(order, read, fromThisCopy).lines[0]).toEqual({ ...order.lines[0], soldTotalMinor: 600, soldTaxMinor: 150,
      returnedQuantity: read.lines[0].returnedQuantity, taxLines: read.lines[0].taxLines });
    expect(figures(order, read, fromThisCopy)).toMatchObject({ ...asSold, total });
  });

  it.each([
    ['3: 2 returned, the read from an earlier copy has 1', hats(2), reads(1), false, '€2.50'],
    ['6: 5 hats after an edit, the read from an earlier copy has 3', hats(0, 5), reads(0), false, '€12.50'],
    ['7: 3 hats, the read from this copy has 5 after an edit', hats(0), reads(0, 5), true, '€7.50'],
    ['8: another price after an edit, read from an earlier copy', hats(0, 3, 300), reads(0), false, '€11.25'],
    ['9: a line added after this copy was listed', hats(1), around([sold('hat', 3, 200, 1), sold('mug', 1, 400)], 750), true, '€5.00'],
    ['10: a line taken off after this copy was listed', around([live('hat', 3, 200, 1), live('mug', 1, 400)], 750), reads(1), true, '€10.00'],
  ])('age row %s: the list copy itself', (_, order, read, fromThisCopy, total) => {
    expect(withSoldFigures(order, read, fromThisCopy)).toBe(order);
    expect(figures(order, read, fromThisCopy).total).toBe(total);
  });

  it('takes only the sold figures and tax rows, writes no undefined, and changes neither order', () => {
    const order = around([live('hat', 3, 200, 1), live('mug', 1, 400)], 1250);
    const { taxLines: _, ...bare } = live('mug', 1, 400);
    const read = around([{ ...sold('hat', 3, 200, 1), name: 'Renamed' }, bare], 9, { status: 'canceled', totalMinor: 1, refunds: [{ id: 'ref_1', amountMinor: 250 }] });
    const before = structuredClone([order, read]);
    expect(withSoldFigures(order, read)).toStrictEqual({ ...order, lines: [sold('hat', 3, 200, 1), order.lines[1]] });
    expect([order, read]).toStrictEqual(before);
  });
});
