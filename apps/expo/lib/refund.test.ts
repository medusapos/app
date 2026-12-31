import { describe, expect, it } from 'vitest';
import type { PaymentMethodKind, StoreOrder, StoreOrderLine } from '@tallyui/core';
import { priceRefund, refundableLines, type PosOrder } from '@tallyui/pos';
import type { RefundFormValue } from '@tallyui/components';
import { paymentLabel } from './order-detail';
import { ownPaymentRemainderPlan, refundFormInput, refundRequest, refundVersion, storeOrderTenders } from './refund';

// 0.99 ex 19% splits the plugin's way (net = round(gross − tax)): net 99, tax 19, 1.18 a line.
const line = (id: string, extra: Partial<StoreOrderLine> = {}): StoreOrderLine => ({
  id, clientLineId: `client-${id}`, name: `Item ${id}`, quantity: 1, subtotalMinor: 99, subtotalTaxMinor: 19, totalMinor: 99, taxMinor: 19,
  soldTotalMinor: extra.totalMinor ?? 99, soldTaxMinor: extra.taxMinor ?? 19, ...extra,
});
const threeLines = () => [line('a'), line('b'), line('c')];
function order(extra: Partial<StoreOrder> & { paid: number }): StoreOrder {
  const { paid, ...rest } = extra;
  return {
    id: 'order_1', reference: '1001', clientOrderId: 'sale-1', status: 'completed', placedAt: '2026-11-24T10:00:00Z', currency: 'EUR',
    pricesIncludeTax: false, customer: null, lines: threeLines(), fees: [], shipping: [], coupons: [], taxLines: [], discountMinor: 0,
    discountTaxMinor: 0, taxMinor: 57, totalMinor: paid, payments: [{ method: 'cash', amountMinor: paid }], refunds: [], ...rest,
  };
}
const cash: PosOrder['payments'] = [{ id: 'p1', method: 'cash', amountMinor: 353 }];
const card: PosOrder['payments'] = [{ id: 'p1', method: 'external', methodId: 'pp_card', amountMinor: 353 }];

const earlierLine = (orderLineId: string) => ({ orderLineId, quantity: 1, netMinor: 99, taxMinor: 19 });
const firstRefund = { id: 'r1', amountMinor: 118, lines: [earlierLine('a')] };
const formValue: RefundFormValue = {
  lines: threeLines().map(({ id }) => ({ orderLineId: id, quantity: 1, restock: true })),
  shippingMinor: 0, adjustmentMinor: -1, totalMinor: 353, destination: 'cash', reason: 'Returned',
};

describe('refundFormInput', () => {
  it('offers the signed difference between the payment and the three line shares', () => {
    const input = refundFormInput(order({ paid: 353 }), cash);
    expect(input).toMatchObject({ offered: true, remainderShareMinor: -1, orderTotalMinor: 353, refundedMinor: 0 });
    expect(input.offered && input.lines).toEqual(threeLines());
    expect(refundFormInput(order({ paid: 355 }), cash)).toMatchObject({ offered: true, remainderShareMinor: 1 });
  });

  it('subtracts earlier line money before assigning the remainder to the remaining lines', () => {
    expect(refundFormInput(order({ paid: 353, refunds: [firstRefund] }), cash)).toMatchObject({
      offered: true, refundedMinor: 118, remainderShareMinor: -1, refunds: [{ lines: firstRefund.lines }],
    });
    const second = { id: 'r2', amountMinor: 118, lines: [earlierLine('b')] };
    expect(refundFormInput(order({ paid: 353, refunds: [firstRefund, second] }), cash))
      .toMatchObject({ offered: true, refundedMinor: 236, remainderShareMinor: -1 });
  });

  it('prices the remaining units of a partially refunded line', () => {
    const lines = [line('a', { quantity: 3, totalMinor: 297, taxMinor: 57 })];
    const double = { id: 'r1', amountMinor: 236, lines: [{ orderLineId: 'a', quantity: 2, netMinor: 198, taxMinor: 38 }] };
    for (const refunds of [[], [double], [firstRefund, { ...firstRefund, id: 'r2' }]]) {
      expect(refundFormInput(order({ paid: 353, lines, refunds }), cash)).toMatchObject({ offered: true, remainderShareMinor: -1 });
    }
  });

  it('refuses drift greater than one minor unit per line', () => {
    expect(refundFormInput(order({ paid: 360 }), cash)).toEqual({ offered: false, reason: 'money_drift' });
  });

  it('drops a negative difference unless the net or the largest gross line’s tax covers it', () => {
    const shipping = [{ name: 'Courier', totalMinor: 100, taxMinor: 0 }];
    const lines = ['a', 'b'].map(id => line(id, { totalMinor: 1, taxMinor: 0 }));
    expect(refundFormInput(order({ paid: 100, lines, shipping }), cash)).toMatchObject({ offered: true, remainderShareMinor: 0 });
    expect(refundFormInput(order({ paid: 101, lines: [line('a', { totalMinor: 0, taxMinor: 2 })], shipping }), cash))
      .toMatchObject({ offered: true, remainderShareMinor: -1 });
  });

  it('excludes both kinds of fees from the remainder and the form lines', () => {
    const lines = [...threeLines(), line('fee', { clientLineId: undefined, totalMinor: 50, taxMinor: 0 })];
    const fees = [{ name: 'Bag fee', totalMinor: 20, taxMinor: 0 }];
    const input = refundFormInput(order({ paid: 423, lines, fees }), cash);
    expect(input).toMatchObject({ offered: true, remainderShareMinor: -1 });
    expect(input.offered && input.lines).toEqual(threeLines());
  });

  it('reduces available shipping only by earlier amounts beyond the refunded lines', () => {
    const sale = { paid: 853, shipping: [{ name: 'Courier', totalMinor: 500, taxMinor: 0 }] };
    expect(refundFormInput(order(sale), cash)).toMatchObject({ offered: true, refundableShippingMinor: 500 });
    expect(refundFormInput(order({ ...sale, refunds: [{ ...firstRefund, amountMinor: 618 }] }), cash))
      .toMatchObject({ offered: true, refundableShippingMinor: 0 });
    expect(refundFormInput(order({ ...sale, refunds: [firstRefund] }), cash)).toMatchObject({ offered: true, refundableShippingMinor: 500 });
  });

  it('refuses an earlier refund whose lines are unknown', () => {
    expect(refundFormInput(order({ paid: 353, refunds: [{ id: 'r1', amountMinor: 353 }] }), cash))
      .toEqual({ offered: false, reason: 'lines_unknown' });
  });

  it('refuses canceled, unpaid, unreadable and fully refunded sales', () => {
    expect(refundFormInput(order({ paid: 353, status: 'canceled' }), cash)).toEqual({ offered: false, reason: 'canceled' });
    expect(refundFormInput(order({ paid: 353, payments: [] }), cash)).toEqual({ offered: false, reason: 'no_payment' });
    expect(refundFormInput(order({ paid: 353, needsPayment: true }), cash)).toEqual({ offered: false, reason: 'no_payment' });
    expect(refundFormInput(order({ paid: 353, needsPayment: false }), cash).offered).toBe(true);
    expect(refundFormInput(order({ paid: 353, paymentRecordUnreadable: true }), cash)).toEqual({ offered: false, reason: 'no_payment' });
    const refunds = [{ id: 'r1', amountMinor: 353, lines: threeLines().map(({ id }) => earlierLine(id)) }];
    expect(refundFormInput(order({ paid: 353, refunds }), cash)).toEqual({ offered: false, reason: 'refunded' });
  });

  it('omits the original method for cash and names each non-cash method once', () => {
    const sale = order({ paid: 353 });
    expect(refundFormInput(sale, cash)).not.toHaveProperty('originalMethod');
    for (const tenders of [card, [...cash, ...card, ...card]]) {
      expect(refundFormInput(sale, tenders)).toMatchObject({ offered: true, originalMethod: { title: paymentLabel('external'), available: true } });
    }
  });
});

describe('refundFormInput sold figures (#636)', () => {
  const tillRefund = (netMinor: number, taxMinor: number) => ({ id: 'r1', amountMinor: netMinor + taxMinor,
    lines: [{ orderLineId: 'a', quantity: 1, netMinor, taxMinor }] });
  const shrunk = line('a', { quantity: 2, totalMinor: 250, taxMinor: 0, soldTotalMinor: 500, soldTaxMinor: 0, returnedQuantity: 1 });
  const half = tillRefund(250, 0);
  const first = tillRefund(33, 6);
  const thirds = (returnedQuantity: number) => line('a', { quantity: 3, soldTotalMinor: 100, soldTaxMinor: 19, returnedQuantity,
    totalMinor: [100, 67, 33][returnedQuantity], taxMinor: [19, 13, 6][returnedQuantity] });
  const extra = { lines: [{ orderLineId: 'a', quantity: 1 }] };
  const take = (quantity: number) => [{ orderLineId: 'a', quantity, restock: true }];

  it('S1: prices the remaining half from the sold figures without counting the till return twice', () => {
    expect(refundFormInput(order({ paid: 500, lines: [shrunk], refunds: [half] }), cash))
      .toMatchObject({ offered: true, remainderShareMinor: 0, refunds: [{ lines: half.lines }] });
  });

  it('S2: refuses when any product line lacks either sold figure', () => {
    for (const missing of [{ soldTotalMinor: undefined }, { soldTaxMinor: undefined }, { soldTotalMinor: undefined, soldTaxMinor: undefined }]) {
      const lines = [line('b', { totalMinor: 0, taxMinor: 0 }), { ...shrunk, ...missing }];
      expect(refundFormInput(order({ paid: 500, lines, refunds: [half] }), cash)).toEqual({ offered: false, reason: 'sold_unknown' });
    }
  });

  it('S3: an admin return advances the sold-price shares but is not till refund money', () => {
    const input = refundFormInput(order({ paid: 119, lines: [thirds(1)] }), cash);
    expect(input).toMatchObject({ offered: true, refundedMinor: 0, remainderShareMinor: 0, refunds: [extra] });
    expect(input.offered && refundableLines(input.lines, input.refunds)).toMatchObject([{ refundableQuantity: 2 }]);
    expect(input.offered && priceRefund(input.lines, input.refunds, take(2)).totalMinor).toBe(80);
  });

  it.each([['S4', 1], ['S5', 0]] as const)('%s: the last two units qualify for rounding after a till refund (returnedQuantity %i)', (_, returned) => {
    for (const paid of [119, 118]) {
      const input = refundFormInput(order({ paid, lines: [thirds(returned)], refunds: [first] }), cash);
      expect(input).toMatchObject({ offered: true, remainderShareMinor: paid - 119, refunds: [{ lines: first.lines }] });
      expect(input.offered && refundableLines(input.lines, input.refunds)).toMatchObject([{ refundableQuantity: 2 }]);
      expect(input.offered && priceRefund(input.lines, input.refunds, take(2)).totalMinor).toBe(80);
    }
  });

  it('S6: counts only the extra admin return and does not charge its money to shipping', () => {
    for (const shippingMinor of [0, 500]) {
      const input = refundFormInput(order({ paid: 119 + shippingMinor, lines: [thirds(2)], refunds: [first],
        shipping: shippingMinor ? [{ name: 'Courier', totalMinor: shippingMinor, taxMinor: 0 }] : [] }), cash);
      expect(input).toMatchObject({ offered: true, refunds: [{ lines: first.lines }, extra], refundedMinor: 39,
        remainderShareMinor: 0, refundableShippingMinor: shippingMinor });
      expect(input.offered && refundableLines(input.lines, input.refunds)).toMatchObject([{ refundableQuantity: 1 }]);
      expect(input.offered && priceRefund(input.lines, input.refunds, take(1)).totalMinor).toBe(39);
    }
  });

  it('S7: taking both available units after an admin return leaves the request unchanged', () => {
    const input = refundFormInput(order({ paid: 119, lines: [thirds(1)] }), cash);
    const value = { ...formValue, lines: take(2), totalMinor: 80, adjustmentMinor: 0 };
    expect(input.offered && refundRequest(value, input)).toBe(value);
  });
});

describe('refundRequest', () => {
  it('removes the remainder from the adjustment but keeps the form total', () => {
    const input = refundFormInput(order({ paid: 353 }), cash);
    expect(input.offered && refundRequest(formValue, input)).toEqual({ ...formValue, adjustmentMinor: 0, totalMinor: 353 });
  });

  it('only removes the share when every remaining line is taken', () => {
    const input = refundFormInput(order({ paid: 353, refunds: [firstRefund] }), cash);
    const both = { ...formValue, lines: formValue.lines.slice(1), totalMinor: 235 };
    const onlyB = { ...both, lines: both.lines.slice(0, 1), adjustmentMinor: 0, totalMinor: 118 };
    expect(input.offered && refundRequest(onlyB, input)).toBe(onlyB);
    expect(input.offered && refundRequest(both, input)).toEqual({ ...both, adjustmentMinor: 0 });
  });

  it('preserves a partial request and an emptying request with no share', () => {
    const input = refundFormInput(order({ paid: 353 }), cash);
    const partial = { ...formValue, lines: formValue.lines.slice(0, 2), adjustmentMinor: 0, totalMinor: 236 };
    expect(input.offered && refundRequest(partial, input)).toBe(partial);
    const exact = refundFormInput(order({ paid: 354 }), cash);
    expect(exact.offered && refundRequest(formValue, exact)).toEqual(formValue);
  });
});

describe('cash rounding on the emptying refund', () => {
  const rounded = (minor: number) => ({ refundVersion: 2 as const, cashRoundings: [{ paymentId: 'p1', minor }] });
  const exact = { ...formValue, adjustmentMinor: 0, totalMinor: 354 };

  it.each([[2, 10, 2], [3, 11, 2], [1, 10, 1], [2, 9, 1]])('orderRefund %i and contract %i select v%i', (orderRefund, pluginContract, version) => {
    expect(refundVersion({ orderCreate: 7, orderRefund, pluginContract })).toBe(version);
  });

  it('contract 9 keeps v1 and ignores local rounding even when orderRefund is 2', () => {
    const version = refundVersion({ orderCreate: 7, orderRefund: 2, pluginContract: 9 });
    const input = refundFormInput(order({ paid: 354 }), cash, { ...rounded(2), refundVersion: version });
    expect(input).toMatchObject({ offered: true, refundVersion: 1, saleRoundingMinor: 0, orderTotalMinor: 354 });
    expect(input.offered && refundRequest(exact, input)).toStrictEqual(exact);
  });

  it('hands back the rounding when a second till refund takes the rest', () => {
    const input = refundFormInput(order({ paid: 354, refunds: [firstRefund] }), cash, rounded(2));
    const rest = { ...exact, lines: exact.lines.slice(1), totalMinor: 238 };
    expect(input.offered && refundRequest({ ...rest, cashRoundingMinor: 2 }, input)).toStrictEqual({ ...rest, cashRoundingMinor: 2 });
    const partial = { ...exact, lines: exact.lines.slice(1, 2), totalMinor: 118 };
    expect(input.offered && refundRequest({ ...partial, cashRoundingMinor: 2 }, input)).toStrictEqual(partial);
  });

  it.each([[2, 1, 355], [0, -1, 353]])('sends only the sale rounding (%i), not the combined form share (%i)', (rounding, share, totalMinor) => {
    const input = refundFormInput(order({ paid: 353 }), cash, rounding ? rounded(rounding) : { refundVersion: 2 });
    expect(input.offered && input.remainderShareMinor + input.saleRoundingMinor).toBe(share);
    const value = { ...exact, totalMinor, cashRoundingMinor: share };
    expect(input.offered && refundRequest(value, input)).toStrictEqual({ ...exact, totalMinor, ...(rounding ? { cashRoundingMinor: rounding } : {}) });
  });

  it('preserves goodwill separately from the sale rounding', () => {
    const input = refundFormInput(order({ paid: 404, shipping: [{ name: 'Courier', totalMinor: 50, taxMinor: 0 }] }), cash, rounded(2));
    const value = { ...exact, adjustmentMinor: 50, totalMinor: 406, cashRoundingMinor: 2 };
    expect(input.offered && refundRequest(value, input)).toStrictEqual(value);
  });

  it('returns the cash leg rounding even to the original method', () => {
    const tenders = [{ ...cash[0], amountMinor: 154 }, { ...card[0], id: 'p2', amountMinor: 200 }];
    const input = refundFormInput(order({ paid: 354 }), tenders, rounded(2));
    const value = { ...exact, totalMinor: 356, destination: 'original_method' as const, cashRoundingMinor: 2 };
    expect(input.offered && refundRequest(value, input)).toStrictEqual(value);
  });

  it('withholds rounding when an admin return accounts for part of the sale', () => {
    const input = refundFormInput(order({ paid: 354, lines: [line('a', { returnedQuantity: 1 }), line('b'), line('c')] }), cash, rounded(2));
    const rest = { ...exact, lines: exact.lines.slice(1), totalMinor: 236 };
    expect(input).toMatchObject({ offered: true, saleRoundingMinor: 0, orderTotalMinor: 354 });
    expect(input.offered && refundRequest(rest, input)).toStrictEqual(rest);
  });

  it.each([[3, 3], [0, 0], [1.5, 2]])('prefers a safe integer store rounding (%i) over the local sum', (store, expected) => {
    const cashRoundings = [{ paymentId: 'p1', minor: 1 }, { paymentId: 'p2', minor: 1 }];
    const input = refundFormInput(order({ paid: 354, cashRoundingMinor: store }), cash, { refundVersion: 2, cashRoundings });
    const value = { ...exact, totalMinor: exact.totalMinor + expected };
    expect(input).toMatchObject({ offered: true, saleRoundingMinor: expected });
    expect(input.offered && refundRequest(value, input)).toStrictEqual({ ...value, ...(expected ? { cashRoundingMinor: expected } : {}) });
  });

  it.each([[2, 356], [-2, 354]])('rounding %i leaves the form cap at %i', (minor, cap) => {
    expect(refundFormInput(order({ paid: 354 }), cash, rounded(minor))).toMatchObject({ offered: true, orderTotalMinor: cap });
  });
});

describe('own-payment refunds of a same-channel web order (ae13)', () => {
  // A web order: Medusa's item lines carry no clientLineId, and the payment is the store's own.
  const web = (extra: Partial<StoreOrder> & { paid: number }) => order({ clientOrderId: undefined,
    lines: threeLines().map(({ clientLineId: _client, ...item }) => item), ...extra });
  const own = { refundVersion: 2 as const, ownPayment: true };

  it('own-payment remainder plan: none / form / refuse', () => {
    expect(ownPaymentRemainderPlan(0)).toEqual({ kind: 'none' });
    expect(ownPaymentRemainderPlan(0, false)).toEqual({ kind: 'none' });
    expect(ownPaymentRemainderPlan(-1, true)).toEqual({ kind: 'form', remainderShareMinor: -1 });
    expect(ownPaymentRemainderPlan(1, true)).toEqual({ kind: 'form', remainderShareMinor: 1 });
    expect(ownPaymentRemainderPlan(-1, false)).toEqual({ kind: 'refuse' });
  });

  it('a share that lands on tax plans like any other: form -1 / refuse', () => {
    // Net 0, tax 1 on three lines, paid 2: no net covers -1, so the share is on the largest gross line's tax (plugin price.ts:150-155).
    const lines = threeLines().map(({ clientLineId: _client, ...item }) => ({ ...item, totalMinor: 0, taxMinor: 1, soldTotalMinor: 0, soldTaxMinor: 1 }));
    const input = refundFormInput(web({ paid: 2, lines }), card, own);
    expect(input).toMatchObject({ offered: true, remainderShareMinor: -1 });
    expect(ownPaymentRemainderPlan(input.offered ? input.remainderShareMinor : 0, true)).toEqual({ kind: 'form', remainderShareMinor: -1 });
    expect(ownPaymentRemainderPlan(input.offered ? input.remainderShareMinor : 0, false)).toEqual({ kind: 'refuse' });
  });

  it('offers Medusa item lines, its own payment only, and no till rounding', () => {
    // The title names the order's payments, so these say what they were; a payment the store gives no name has none.
    const external = { method: 'pp_card', kind: 'external' as const, amountMinor: 353 };
    const input = refundFormInput(web({ paid: 353, cashRoundingMinor: 2, payments: [external] }), card, { ...own, roundingUnknown: true });
    expect(input).toMatchObject({ offered: true, ownPayment: true, saleRoundingMinor: 0, orderTotalMinor: 353, remainderShareMinor: -1,
      originalMethod: { title: paymentLabel('external'), available: true, only: true } });
    expect(input.offered && input.lines.map(({ id }) => id)).toEqual(['a', 'b', 'c']);
    // Cash is named too: the order's own payment is the only destination, whatever it was.
    expect(refundFormInput(web({ paid: 353, payments: [{ ...external, kind: 'cash', amountMinor: 100 }, { ...external, amountMinor: 253 }] }), [...cash, ...card], own))
      .toMatchObject({ originalMethod: { title: `${paymentLabel('cash')}, ${paymentLabel('external')}`, only: true } });
    expect(refundFormInput(web({ paid: 353, payments: [{ method: '', amountMinor: 353 }] }), [], own)).toMatchObject({ originalMethod: { title: 'its payment', only: true } });
    // The same order without ownPayment is a till sale with no till lines: no line is offered.
    expect(refundFormInput(web({ paid: 353 }), card, { refundVersion: 2 })).toMatchObject({ offered: true, lines: [], ownPayment: false });
  });

  it.each<[string, string[], PaymentMethodKind[] | undefined, string]>([
    ['U6', ['pp_stripe_stripe'], ['cash'], 'Stripe'],
    ['U7', ['pp_system_default'], undefined, 'Manual payment'],
    ['U8', ['pp_stripe_stripe', 'pp_stripe_stripe'], undefined, 'Stripe'],
  ])('%s: a web order paid with %j (till kinds %j) names %s', (_, methods, tillKinds, title) => {
    const sale = web({ paid: 353, payments: methods.map((method, index) => ({ method, amountMinor: index ? 253 : methods.length > 1 ? 100 : 353 })) });
    const input = refundFormInput(sale, storeOrderTenders(sale, tillKinds), own);
    expect(input.offered && input.originalMethod).toEqual({ title, available: true, only: true });
  });

  // The newer payment is listed first; Medusa's ids sort by when they were made.
  it.each([
    ['N1', 41, 'pay_01B', 'pay_01A', 'Stripe'],
    ['N2, contract 40', 40, 'pay_01B', 'pay_01A', 'Manual payment, Stripe'],
    ['N2, no contract', undefined, 'pay_01B', 'pay_01A', 'Manual payment, Stripe'],
    ['N3', 41, undefined, 'pay_01A', 'Manual payment, Stripe'],
    ['N4', 41, 'pay_01B', '01A', 'Manual payment, Stripe'],
  ])('%s: contract %s with payments %s and %s names %s', (_, pluginContract, newer, older, title) => {
    const payments = [{ id: newer, method: 'pp_system_default', amountMinor: 253 }, { id: older, method: 'pp_stripe_stripe', amountMinor: 100 }];
    const sale = web({ paid: 353, payments: [...payments] });
    const input = refundFormInput(sale, storeOrderTenders(sale), { ...own, pluginContract });
    expect(input.offered && input.originalMethod).toEqual({ title, available: true, only: true });
    expect(sale.payments).toEqual(payments);
  });

  it('keeps every other refusal', () => {
    expect(refundFormInput(web({ paid: 353, refunds: [{ id: 'r1', amountMinor: 100 }] }), card, own)).toEqual({ offered: false, reason: 'lines_unknown' });
    expect(refundFormInput(web({ paid: 360 }), card, own)).toEqual({ offered: false, reason: 'money_drift' });
    expect(refundFormInput(web({ paid: 353, status: 'canceled' }), card, own)).toEqual({ offered: false, reason: 'canceled' });
  });

  it('sends the form value unchanged: the total already carries the share', () => {
    const input = refundFormInput(web({ paid: 353 }), card, own);
    if (!input.offered) throw new Error('not offered');
    const value = { ...formValue, adjustmentMinor: 0, destination: 'original_method' as const };
    expect(refundRequest(value, input)).toBe(value);
  });
});

describe("another till's sale: the kinds the till recorded decide the destinations", () => {
  const single = [{ id: 'pay_1', method: 'pp_system_default', amountMinor: 353 }];
  const two = [{ ...single[0], amountMinor: 100 }, { ...single[0], id: 'pay_2', amountMinor: 253 }];
  const terminal = { title: 'Card terminal', available: true };
  it.each<[string, StoreOrder['payments'], PaymentMethodKind[] | null | undefined, typeof terminal | undefined]>([
    ['U1', single, ['cash'], undefined],
    ['U2', single, ['external'], terminal],
    ['U3', single, ['cash', 'external'], terminal],
    ['U4 null', single, null, terminal],
    ['U4 undefined', single, undefined, terminal],
    ['U4 empty', single, [], terminal],
    ['U5', two, ['cash'], terminal],
    ['U9', [{ ...single[0], kind: 'external' }], ['cash'], terminal],
  ])('%s', (_, payments, tillKinds, originalMethod) => {
    const sale = order({ paid: 353, payments });
    const input = refundFormInput(sale, storeOrderTenders(sale, tillKinds));
    expect(input.offered).toBe(true);
    expect(input.offered && input.originalMethod).toEqual(originalMethod);
  });

  it('a web order is never till cash', () => {
    const sale = order({ paid: 353, payments: single, clientOrderId: undefined });
    expect(storeOrderTenders(sale, ['cash'])).toMatchObject([{ method: 'external' }]);
  });
});
