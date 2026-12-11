import { describe, expect, it } from 'vitest';
import { couponCodesFromOrdersPage } from './store-order-coupons';

describe('couponCodesFromOrdersPage (A8 stopgap, TallyUI#1674)', () => {
  it("gives the matching order's codes in the route's order and ignores another order's", () => {
    const body = { orders: [
      { id: 'order_2', coupons: [{ code: 'other', discountMinor: 50, discountTaxMinor: 0 }] },
      { id: 'order_1', coupons: [{ code: 'save1', discountMinor: 100, discountTaxMinor: 0 }, { code: 'vip', discountMinor: 5, discountTaxMinor: 1 }] },
    ] };
    expect(couponCodesFromOrdersPage(body, 'order_1')).toEqual(['save1', 'vip']);
    expect(couponCodesFromOrdersPage(body, 'order_3')).toEqual([]);
  });

  it('gives [] for a malformed body without throwing', () => {
    for (const body of [null, 'x', {}, { orders: {} }, { orders: [null, 'order_1'] }, { orders: [{ id: 'order_1', coupons: 'save1' }] }])
      expect(couponCodesFromOrdersPage(body, 'order_1')).toEqual([]);
    expect(couponCodesFromOrdersPage({ orders: [{ id: 'order_1', coupons: [null, 'save1', { code: 7 }, { code: '' }, { code: 'ok' }] }] }, 'order_1'))
      .toEqual(['ok']);
  });
});
