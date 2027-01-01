import { describe, expect, it, vi } from 'vitest';
import { formatMoney } from '@tallyui/core';
import { buildReceiptDataFromPosOrder, couponPricingBasis, createOrderBuilder, finalizeOrder, type PosOrder, type ReceiptData } from '@tallyui/pos';
import {
  canSyncOrder, LINES_REFUSAL_TEXT, orderDetailFigures, orderStatusBadge, paymentLabel, receiptDetailFigures, SALE_AHEAD_TEXT, SALE_BEFORE_2020_TEXT, syncOrder, taxLabelFor, TERMINAL_REFUSAL_TEXT, terminalRefusalText,
} from './order-detail';

function sale(): PosOrder {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 250000 } });
  builder.addLine({ productId: 'shirt', variantId: 'blue', sku: 'SHIRT-BLUE', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
  builder.addLine({ productId: 'hat', variantId: 'red', name: 'Red hat', quantity: 2, unitPrice: { amount: 800, currency: 'EUR' } });
  builder.addPayment({ method: 'cash', amountMinor: 3500 });
  return { ...finalizeOrder(builder.getSnapshot()), syncStatus: 'applied' };
}

describe('orderStatusBadge', () => {
  it('gives TallyUI\'s badge key for each Medusa status the Orders filter uses', () => {
    const order = sale();
    expect(orderStatusBadge({ ...order, syncStatus: 'applied' })).toBe('completed');
    expect(orderStatusBadge({ ...order, syncStatus: 'pending' })).toBe('pending');
    expect(orderStatusBadge({ ...order, syncStatus: 'rejected' })).toBe('cancelled');
  });

  it('reads cancelled once the store cancelled the applied sale, and only then', () => {
    const order = sale();
    expect(orderStatusBadge(order, 'canceled')).toBe('cancelled');
    for (const status of ['completed', 'pending', 'archived', undefined]) expect(orderStatusBadge(order, status)).toBe('completed');
    expect(orderStatusBadge({ ...order, syncStatus: 'pending' }, 'canceled')).toBe('pending');
    expect(orderStatusBadge({ ...order, syncStatus: 'rejected' }, 'completed')).toBe('cancelled');
  });
});

it('taxLabelFor gives the map\'s label, or Tax n% for a rate it lacks', () => {
  expect(taxLabelFor({ 250_000: 'Danish VAT 25%' }, 250_000)).toBe('Danish VAT 25%');
  expect(taxLabelFor({ 250_000: 'Danish VAT 25%' }, 88_750)).toBe('Tax 8.875%');
});

describe('orderDetailFigures', () => {
  it('L1: shows only supplied SKUs and divides the till line total by quantity', () => {
    const [shirt, hat] = orderDetailFigures(sale()).lineItems;
    expect(shirt.sku).toBe('SHIRT-BLUE');
    expect(hat).not.toHaveProperty('sku');
    expect(hat).toMatchObject({ quantity: 2, unitPrice: '€8.00', total: '€16.00' });
    expect(hat).not.toHaveProperty('originalUnitPrice');
  });

  it.each(['line', 'order'])('L2: shows the discounted price and the original after a %s discount', (kind) => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: true, getTaxRatePpm: () => 200_000 } });
    const id = builder.addLine({ productId: 'shirt', name: 'Shirt', quantity: 2,
      unitPrice: { amount: 1000, currency: 'EUR', taxInclusive: false } });
    if (kind === 'line') builder.applyLineDiscount(id, { type: 'percentage', value: 10 });
    else builder.applyOrderDiscount({ type: 'percentage', value: 10 });
    builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
    const order = finalizeOrder(builder.getSnapshot(), { capabilities: { orderCreate: 5 } });
    const figures = orderDetailFigures(order);
    expect(figures.subtotal).toBe('€24.00');
    expect(figures.discount).toBe('−€2.40');
    expect(figures.lineItems[0]).toMatchObject({ quantity: 2, unitPrice: '€10.80', originalUnitPrice: '€12.00', total: '€21.60' });
  });

  it('strikes nothing on a line without a discount that rounding puts one cent lower', () => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 200_000 } });
    const add = (name: string, quantity: number, amount: number) =>
      builder.addLine({ productId: name, name, quantity, unitPrice: { amount, currency: 'EUR', taxInclusive: true } });
    const id = add('Shirt', 4, 1623);
    add('Hat', 3, 393);
    add('Bag', 4, 1588);
    builder.applyLineDiscount(id, { type: 'percentage', value: 10 });
    builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
    const order = finalizeOrder(builder.getSnapshot(), { capabilities: { orderCreate: 5 } });
    const bag = buildReceiptDataFromPosOrder(order, { storeName: '' }).lineItems[2];
    expect([bag.lineTotalMinor, bag.displayAmountMinor]).toEqual([5293, 5294]);
    const { lineItems } = orderDetailFigures(order);
    expect(lineItems.map((line) => 'originalUnitPrice' in line)).toEqual([true, false, false]);
    expect(lineItems[2]).toMatchObject({ unitPrice: '€13.24', total: '€52.94' });
  });

  it('strikes the price of a line whose own discount is one cent', () => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: true, getTaxRatePpm: () => 200_000 } });
    const id = builder.addLine({ productId: 'pin', name: 'Pin', unitPrice: { amount: 10, currency: 'EUR' } });
    builder.applyLineDiscount(id, { type: 'percentage', value: 10 });
    builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
    const order = finalizeOrder(builder.getSnapshot(), { capabilities: { orderCreate: 5 } });
    expect(orderDetailFigures(order).lineItems[0]).toMatchObject({ unitPrice: '€0.09', originalUnitPrice: '€0.10' });
  });

  it('strikes the price of a line whose store-priced coupon takes one cent', () => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: true, getTaxRatePpm: () => 200_000 } });
    const add = (name: string, amount: number) => builder.addLine({ productId: name, name, unitPrice: { amount, currency: 'EUR' } });
    const shirt = add('Shirt', 2000);
    const bag = add('Bag', 10);
    builder.setCoupons(['TEN'], { kind: 'store-priced', basis: couponPricingBasis(builder.getSnapshot()),
      priced: new Map([['ten', { couponId: 'promo-ten', lines: [{ lineId: shirt, amountMinor: 200 }, { lineId: bag, amountMinor: 1 }] }]]) });
    builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
    const { lineItems, total } = orderDetailFigures(finalizeOrder(builder.getSnapshot(), { capabilities: { orderCreate: 6 } }));
    expect(total).toBe('€18.09');
    expect(lineItems[0]).toMatchObject({ total: '€18.00', originalUnitPrice: '€20.00' });
    expect(lineItems[1]).toMatchObject({ total: '€0.09', originalUnitPrice: '€0.10' });
  });

  it('strikes nothing on a line without a discount that rounding puts two cents lower', () => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 200_000 } });
    const add = (name: string, quantity: number, amount: number, taxInclusive: boolean) =>
      builder.addLine({ productId: name, name, quantity, unitPrice: { amount, currency: 'EUR', taxInclusive } });
    add('Shirt', 1, 2608, true);
    const pin = add('Pin', 4, 16, false);
    add('Bag', 2, 2197, true);
    add('Hat', 3, 39, true);
    builder.applyLineDiscount(pin, { type: 'fixed', value: 1 });
    builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
    const order = finalizeOrder(builder.getSnapshot(), { capabilities: { orderCreate: 5 } });
    const bag = buildReceiptDataFromPosOrder(order, { storeName: '' }).lineItems[2];
    expect([bag.lineTotalMinor, bag.displayAmountMinor]).toEqual([3661, 3663]);
    const { lineItems } = orderDetailFigures(order);
    expect(lineItems.map((line) => 'originalUnitPrice' in line)).toEqual([false, true, false, false]);
    expect(lineItems[2].total).toBe('€36.63');
  });

  it('strikes nothing on a sale without a discount when its lines have the other tax mode', () => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: true, getTaxRatePpm: () => 200_000 } });
    for (const [name, quantity, amount] of [['Shirt', 3, 1506], ['Hat', 1, 1138], ['Bag', 1, 970]] as const) {
      builder.addLine({ productId: name, name, quantity, unitPrice: { amount, currency: 'EUR', taxInclusive: false } });
    }
    builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
    const order = finalizeOrder(builder.getSnapshot(), { capabilities: { orderCreate: 5 } });
    const receipt = buildReceiptDataFromPosOrder(order, { storeName: '' });
    // Rounding alone puts the hat a cent below its display amount.
    expect(receipt.totals.discountMinor).toBe(0);
    expect([receipt.lineItems[1].lineTotalMinor, receipt.lineItems[1].displayAmountMinor]).toEqual([1365, 1366]);
    // With the sale its stored lines answer too; from the receipt alone only the missing discount does.
    for (const figures of [orderDetailFigures(order), receiptDetailFigures(receipt)]) {
      expect(figures).not.toHaveProperty('discount');
      expect(figures.lineItems.map((line) => 'originalUnitPrice' in line)).toEqual([false, false, false]);
      expect(figures.lineItems[1]).toMatchObject({ unitPrice: '€13.66', total: '€13.66' });
    }
  });

  it.each(['order', 'line'])('strikes the original price after a %s discount on a tax-exempt sale', (kind) => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 200_000 } });
    const id = builder.addLine({ productId: 'shirt', name: 'Shirt', quantity: 2, unitPrice: { amount: 1200, currency: 'EUR' } });
    if (kind === 'line') builder.applyLineDiscount(id, { type: 'fixed', value: 240 });
    else builder.applyOrderDiscount({ type: 'fixed', value: 240 });
    builder.setTaxExempt(true);
    builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
    const order = finalizeOrder(builder.getSnapshot(), { capabilities: { orderCreate: 5, taxExempt: true } });
    const before = structuredClone(order);
    const figures = orderDetailFigures(order);
    expect(figures).toMatchObject({
      lineItems: [{ quantity: 2, unitPrice: '€10.80', originalUnitPrice: '€12.00', total: '€21.60' }],
      subtotal: '€24.00', discount: '−€2.40', tax: '€0.00', total: '€21.60',
      taxLines: [{ label: 'Tax exempt', amount: '€0.00' }],
    });
    expect(order).toStrictEqual(before);
    expect(buildReceiptDataFromPosOrder(order, { storeName: '' }).totals).toMatchObject({
      subtotalMinor: 2400, discountMinor: 240, taxMinor: 0, totalMinor: 2160,
    });
  });

  it('shows no struck price on a tax-exempt sale without a discount', () => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 200_000 } });
    builder.addLine({ productId: 'shirt', name: 'Shirt', quantity: 2, unitPrice: { amount: 1200, currency: 'EUR' } });
    builder.setTaxExempt(true);
    builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
    const order = finalizeOrder(builder.getSnapshot(), { capabilities: { orderCreate: 5, taxExempt: true } });
    const [line] = orderDetailFigures(order).lineItems;
    expect(line).toMatchObject({ unitPrice: '€12.00', total: '€24.00' });
    expect(line).not.toHaveProperty('originalUnitPrice');
  });

  it('keeps the price before the discount when the receipt and order use different tax modes', () => {
    const order = sale();
    const receipt = buildReceiptDataFromPosOrder(order, { storeName: '' });
    const figures = receiptDetailFigures({
      ...receipt, totals: { ...receipt.totals, taxInclusive: true, discountMinor: 150 },
      lineItems: [{ ...receipt.lineItems[0], displayAmountMinor: 1500, lineTotalMinor: 1080 }],
    }, order);
    expect(figures.lineItems[0]).toMatchObject({ unitPrice: '€15.00', total: '€15.00' });
    expect(figures.lineItems[0]).not.toHaveProperty('originalUnitPrice');
  });

  it('L5: omits the unit price at quantity zero and shows positive or zero prices on returns', () => {
    const receipt = buildReceiptDataFromPosOrder(sale(), { storeName: '' });
    const line = receipt.lineItems[0];
    const { lineItems } = receiptDetailFigures({ ...receipt, lineItems: [
      { ...line, quantity: 0, displayAmountMinor: 0 },
      { ...line, quantity: -2, displayAmountMinor: -2400 },
      { ...line, quantity: -1, displayAmountMinor: 0, unitPriceMinor: 0 },
    ] });
    expect(lineItems[0]).not.toHaveProperty('unitPrice');
    expect(lineItems[1].unitPrice).toBe('€12.00');
    expect(lineItems[2].unitPrice).toBe(formatMoney({ amount: 0, currency: receipt.currency }));
  });

  it('takes every figure from TallyUI\'s receipt builder', () => {
    const order = sale();
    const receipt = buildReceiptDataFromPosOrder(order, { storeName: '' });
    const figures = orderDetailFigures(order);
    expect(figures.lineItems.map(({ name, quantity }) => ({ name, quantity }))).toEqual([
      { name: 'Blue shirt', quantity: 1 }, { name: 'Red hat', quantity: 2 },
    ]);
    expect(figures.lineItems.map((line) => line.total)).toEqual(
      receipt.lineItems.map((line) => formatMoney({ amount: line.displayAmountMinor, currency: 'EUR' })));
    expect(receipt.totals.taxMinor).toBeGreaterThan(0);
    expect(figures.subtotal).toBe(formatMoney({ amount: receipt.totals.subtotalMinor, currency: 'EUR' }));
    expect(figures.tax).toBe(formatMoney({ amount: receipt.totals.taxMinor, currency: 'EUR' }));
    expect(figures.total).toBe(formatMoney({ amount: receipt.totals.totalMinor, currency: 'EUR' }));
    expect(figures.total).toBe(formatMoney({ amount: order.totalMinor, currency: 'EUR' }));
    expect(figures.taxLines).toHaveLength(1);
    expect(figures.discount).toBeUndefined();
    expect(figures.shipping).toBeUndefined();
    expect(figures.fees).toBeUndefined();
  });

  it('shows each receipt tax rate, the order discount and shipping on a till sale', () => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: {
      pricesIncludeTax: false, getTaxRatePpm: (taxClass) => taxClass === 'reduced' ? 70_000 : 190_000,
    } });
    builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
    builder.addLine({ productId: 'book', name: 'Book', taxClass: 'reduced', unitPrice: { amount: 800, currency: 'EUR' } });
    builder.applyOrderDiscount({ type: 'percentage', value: 10 });
    builder.addShipping({ name: 'Courier', amountMinor: 500 });
    builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
    const order = finalizeOrder(builder.getSnapshot(), { capabilities: { orderCreate: 5 } });
    const receipt = buildReceiptDataFromPosOrder(order, { storeName: '' });
    const money = (amount: number) => formatMoney({ amount, currency: receipt.currency });
    const figures = orderDetailFigures(order);
    expect(figures.taxLines.map((line) => line.label)).toEqual(['Tax 19%', 'Tax 7%']);
    expect(orderDetailFigures(order, undefined, { 190_000: 'German VAT 19%' }).taxLines.map((line) => line.label)).toEqual(['German VAT 19%', 'Tax 7%']);
    expect(figures.taxLines.map((line) => line.amount)).toEqual(receipt.totals.taxLines.map((line) => money(line.amountMinor)));
    expect(receipt.totals.discountMinor).toBeGreaterThan(0);
    expect(figures.discount).toBe(`−${money(receipt.totals.discountMinor)}`);
    expect(figures.shipping).toBe(money(receipt.shipping[0].amountMinor));
    expect(figures.total).toBe(money(order.totalMinor));
  });

  it('marks each included tax rate on a till sale and keeps its receipt amount', () => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: {
      pricesIncludeTax: true, getTaxRatePpm: (taxClass) => taxClass === 'reduced' ? 70_000 : 190_000,
    } });
    builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount: 1190, currency: 'EUR' } });
    builder.addLine({ productId: 'book', name: 'Book', taxClass: 'reduced', unitPrice: { amount: 535, currency: 'EUR' } });
    builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
    const order = finalizeOrder(builder.getSnapshot());
    const receipt = buildReceiptDataFromPosOrder(order, { storeName: '' });
    const { taxLines } = orderDetailFigures(order);
    expect(taxLines.map((line) => line.label)).toEqual(['incl. Tax 19%', 'incl. Tax 7%']);
    expect(orderDetailFigures(order, undefined, { 70_000: 'Reduced 7%' }).taxLines.map((line) => line.label)).toEqual(['incl. Tax 19%', 'incl. Reduced 7%']);
    expect(taxLines.map((line) => line.amount)).toEqual(receipt.totals.taxLines.map((line) =>
      formatMoney({ amount: line.amountMinor, currency: receipt.currency })));
  });

  it('shows one zero Tax exempt row for a tax-exempt sale', () => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 190_000 } });
    builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
    builder.setTaxExempt(true);
    builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
    const order = finalizeOrder(builder.getSnapshot(), { capabilities: { orderCreate: 5, taxExempt: true } });
    const receipt = buildReceiptDataFromPosOrder(order, { storeName: '' });
    expect(receipt.totals.taxExempt).toBe(true);
    expect(receipt.totals.taxMinor).toBe(0);
    expect(orderDetailFigures(order)).toMatchObject({ tax: '€0.00', taxLines: [{ label: 'Tax exempt', amount: '€0.00' }] });
  });

  it('sums both shipping lines on a till sale', () => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
    builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
    builder.addShipping({ name: 'Courier', amountMinor: 500 });
    builder.addShipping({ name: 'Express', amountMinor: 250 });
    builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
    const order = finalizeOrder(builder.getSnapshot(), { capabilities: { orderCreate: 5 } });
    expect(orderDetailFigures(order).shipping).toBe(formatMoney({ amount: 750, currency: 'EUR' }));
  });

  it('shows a line discount when there is no order discount', () => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
    const lineId = builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
    builder.applyLineDiscount(lineId, { type: 'fixed', value: 150 });
    builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
    const order = finalizeOrder(builder.getSnapshot(), { capabilities: { orderCreate: 5 } });
    const receipt = buildReceiptDataFromPosOrder(order, { storeName: '' });
    expect(receipt.totals.discountMinor).toBeGreaterThan(0);
    expect(orderDetailFigures(order).discount).toBe(`−${formatMoney({ amount: receipt.totals.discountMinor, currency: receipt.currency })}`);
  });
});

describe('orderDetailFigures: fees by name and the Tax row', () => {
  function charged(fees: readonly (readonly [string, number])[], ratePpm = 0): PosOrder {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => ratePpm } });
    builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
    for (const [name, amountMinor] of fees) builder.addFee({ name, amountMinor });
    builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
    return finalizeOrder(builder.getSnapshot(), { capabilities: { orderCreate: 5 } });
  }

  // The builder stores a 0% rate line on every untaxed line and refuses a fee below zero, so these receipts are written by hand.
  const untaxed = (extra: Partial<ReceiptData> = {}): ReceiptData => {
    const receipt = buildReceiptDataFromPosOrder(charged([]), { storeName: '' });
    return { ...receipt, totals: { ...receipt.totals, taxLines: [] }, ...extra };
  };

  it('L1: names each fee in the receipt\'s order and keeps the fees total and every other figure', () => {
    expect(orderDetailFigures(charged([['Gift wrap', 250], ['Delivery', 400]], 200_000))).toEqual({
      lineItems: [{ name: 'Shirt', quantity: 1, unitPrice: '€12.00', total: '€12.00' }],
      feeLines: [{ name: 'Gift wrap', amount: '€2.50' }, { name: 'Delivery', amount: '€4.00' }],
      subtotal: '€12.00', fees: '€6.50', tax: '€3.70', total: '€22.20', taxLines: [{ label: 'Tax 20%', amount: '€3.70' }],
    });
  });

  it.each(['', '  '])('L2: calls a fee named "%s" Fees', (name) => {
    expect(receiptDetailFigures(untaxed({ fees: [{ name, amountMinor: 250 }] })).feeLines).toEqual([{ name: 'Fees', amount: '€2.50' }]);
  });

  it('L3: names two fees that cancel each other out, without a fees total', () => {
    const figures = receiptDetailFigures(untaxed({ fees: [{ name: 'Deposit', amountMinor: 500 }, { name: 'Deposit back', amountMinor: -500 }] }));
    expect(figures.feeLines).toEqual([{ name: 'Deposit', amount: '€5.00' }, { name: 'Deposit back', amount: '-€5.00' }]);
    expect(figures).not.toHaveProperty('fees');
  });

  it('L4: leaves out a fee of zero', () => {
    const none = orderDetailFigures(charged([['Gift wrap', 0]]));
    expect(none).not.toHaveProperty('feeLines');
    expect(none).not.toHaveProperty('fees');
    expect(orderDetailFigures(charged([['Gift wrap', 0], ['Delivery', 400]])).feeLines).toEqual([{ name: 'Delivery', amount: '€4.00' }]);
  });

  it('L5: has no tax on a sale without tax and without rate lines', () => {
    const figures = receiptDetailFigures(untaxed());
    expect(figures).not.toHaveProperty('tax');
    expect(figures.taxLines).toEqual([]);
  });

  it('L7/L9: keeps tax beside a zero rate line and a negative tax', () => {
    expect(orderDetailFigures(charged([]))).toMatchObject({ tax: '€0.00', taxLines: [{ label: 'Tax 0%', amount: '€0.00' }] });
    const refund = untaxed();
    expect(receiptDetailFigures({ ...refund, totals: { ...refund.totals, taxMinor: -240 } })).toMatchObject({ tax: '-€2.40', taxLines: [] });
  });
});

describe('paymentLabel', () => {
  it('uses the words TallyUI\'s OrdersList uses', () => {
    expect(paymentLabel('cash')).toBe('Cash');
    expect(paymentLabel('external')).toBe('Card terminal');
  });
});

describe('canSyncOrder / syncOrder', () => {
  const rejected = (code: string): PosOrder => ({ ...sale(), syncStatus: 'rejected', error: { code, message: 'Refused' } });
  const outbox = () => ({ flush: vi.fn(async () => {}), requeue: vi.fn(async () => 1) });

  it('offers Sync for a pending sale and a rejection the outbox resends, never for an applied sale', () => {
    expect(canSyncOrder({ ...sale(), syncStatus: 'pending' })).toBe(true);
    expect(canSyncOrder(rejected('store_configuration'))).toBe(true);
    expect(canSyncOrder(rejected('platform_error'))).toBe(true);
    expect(canSyncOrder({ syncStatus: 'rejected', error: {
      code: 'platform_error', message: 'Refused', data: { platformCode: 'TALLY_ADMIN_REJECTED' },
    } })).toBe(false);
    expect(canSyncOrder(rejected('idempotency_mismatch'))).toBe(false);
    expect(canSyncOrder(sale())).toBe(false);
  });

  it('offers Sync for a platform error but not for refused payments or lines', () => {
    expect(canSyncOrder(rejected('tender_mismatch'))).toBe(false);
    expect(canSyncOrder(rejected('overpaid'))).toBe(false);
    expect(canSyncOrder(rejected('underpaid'))).toBe(false);
    expect(canSyncOrder(rejected('invalid_quantity'))).toBe(false);
    expect(canSyncOrder(rejected('platform_error'))).toBe(true);
  });

  it('terminalRefusalText names the refused payments or lines on a rejected sale', () => {
    expect(terminalRefusalText(rejected('tender_mismatch'))).toBe(TERMINAL_REFUSAL_TEXT);
    expect(terminalRefusalText(rejected('overpaid'))).toBe(TERMINAL_REFUSAL_TEXT);
    expect(terminalRefusalText(rejected('underpaid'))).toBe(TERMINAL_REFUSAL_TEXT);
    expect(LINES_REFUSAL_TEXT).toBe("The store refused the lines on this sale, so it can't be sent again. Take it again as a new sale.");
    expect(terminalRefusalText(rejected('invalid_quantity'))).toBe(LINES_REFUSAL_TEXT);
    expect(terminalRefusalText(rejected('platform_error'))).toBeUndefined();
    expect(terminalRefusalText({ ...rejected('underpaid'), syncStatus: 'pending' })).toBeUndefined();
  });

  describe('a sale the store refuses for its time', () => {
    const outside = 'must be a time from 2020-01-01T00:00:00Z to 2026-12-31T09:00:00Z';
    const refused = (createdAt: string, message = `createdAt ${outside}; payload.createdAt ${outside}`, code = 'invalid_payload'): PosOrder =>
      ({ ...sale(), createdAt, syncStatus: 'rejected', error: { code, message } });

    it.each([['1970-01-01T00:00:00.000Z'], ['2019-12-31T23:59:59.999Z']])('dated %s says the date is before 2020', (createdAt) => {
      expect(terminalRefusalText(refused(createdAt))).toBe("The date on this sale is before 2020, so the store refused it. Check this till's date and time, then send it again.");
    });

    it.each([['2020-01-01T00:00:00.000Z'], ['2027-06-01T10:00:00.000Z']])('dated %s says the time is ahead', (createdAt) => {
      expect(terminalRefusalText(refused(createdAt))).toBe("The time on this sale is more than a day ahead of the store's clock, so the store refused it. Check this till's date and time, then send it again.");
    });

    it('goes by the time last sent: refused for 1970, then sent again two days ahead', () => {
      expect(terminalRefusalText({ ...refused('1970-01-01T00:00:00.000Z'), sendAt: '2027-01-01T09:00:00.000Z' })).toBe(SALE_AHEAD_TEXT);
      expect(terminalRefusalText({ ...refused('2027-06-01T10:00:00.000Z'), sendAt: '1970-01-01T00:00:00.000Z' })).toBe(SALE_BEFORE_2020_TEXT);
    });

    it('counts when one of several errors is the time', () => {
      const other = 'createdAt must be an RFC 3339 time with Z or an offset';
      expect(terminalRefusalText(refused('2027-06-01T10:00:00Z', `${other}; payload.createdAt ${outside}`))).toBe(SALE_AHEAD_TEXT);
      expect(terminalRefusalText(refused('2019-06-01T10:00:00Z', `payload.createdAt ${outside}; ${other}`))).toBe(SALE_BEFORE_2020_TEXT);
    });

    it('adds nothing for another error, another code, no message or a sale that is not refused', () => {
      const order = refused('2019-06-01T10:00:00Z');
      expect(terminalRefusalText(order)).toBe(SALE_BEFORE_2020_TEXT);
      expect(terminalRefusalText(refused(order.createdAt, 'createdAt must be an RFC 3339 time with Z or an offset'))).toBeUndefined();
      expect(terminalRefusalText(refused(order.createdAt, order.error!.message, 'platform_error'))).toBeUndefined();
      expect(terminalRefusalText({ ...order, error: { code: 'invalid_payload' } as PosOrder['error'] })).toBeUndefined();
      expect(terminalRefusalText({ ...order, error: undefined })).toBeUndefined();
      expect(terminalRefusalText({ ...order, syncStatus: 'pending' })).toBeUndefined();
    });
  });

  it('flushes a pending sale', async () => {
    const calls = outbox();
    await syncOrder(calls, { ...sale(), syncStatus: 'pending' });
    expect(calls.flush).toHaveBeenCalledTimes(1);
    expect(calls.requeue).not.toHaveBeenCalled();
  });

  it('requeues a rejected sale by its id', async () => {
    const calls = outbox();
    const order = rejected('store_configuration');
    await syncOrder(calls, order);
    expect(calls.requeue).toHaveBeenCalledTimes(1);
    expect(calls.requeue).toHaveBeenCalledWith([order.id]);
    expect(calls.flush).not.toHaveBeenCalled();
  });

  it('does nothing for an applied sale', async () => {
    const calls = outbox();
    await syncOrder(calls, sale());
    expect(calls.flush).not.toHaveBeenCalled();
    expect(calls.requeue).not.toHaveBeenCalled();
  });
});
