import { describe, expect, it, vi } from 'vitest';
import { createOrderBuilder, finalizeOrder, type PosOrder, type ReopenRefusal } from '@tallyui/pos';
import { registerTillReopen, reopensWithoutCoupons, requestTillReopen, resumeTillSale, tillReopenable, tillReopenText,
  refusedStillSold, retriesReopen, saleVariantGone, tillVariantGone, unknownVariantIds } from '../lib/till-reopen';

const builder = createOrderBuilder({ currency: 'EUR', taxContext: { getTaxRatePpm: () => 0, pricesIncludeTax: false } });
builder.addLine({ productId: 'item', name: 'Item', unitPrice: { amount: 100, currency: 'EUR' } });
builder.addPayment({ method: 'cash', amountMinor: 100 });
const order: PosOrder = { ...finalizeOrder(builder.getSnapshot()), syncStatus: 'rejected', error: { code: 'unknown_variant', message: 'Refused' } };

it('not_ready without a handler', async () => {
  await expect(requestTillReopen(order)).rejects.toEqual({ reason: 'not_ready' });
  await expect(resumeTillSale(order.id)).rejects.toEqual({ reason: 'not_ready' });
});

it('a later registration replaces the first and survives its unregister', async () => {
  const first = { reopen: vi.fn(), resume: vi.fn() }, second = { reopen: vi.fn(), resume: vi.fn() };
  const stale = registerTillReopen(first), clear = registerTillReopen(second);
  try {
    stale();
    await requestTillReopen(order, { withoutCoupons: true });
    await resumeTillSale(order.id);
    expect(second.reopen).toHaveBeenCalledExactlyOnceWith(order, { withoutCoupons: true });
    expect(second.resume).toHaveBeenCalledExactlyOnceWith(order.id);
    expect(first.reopen).not.toHaveBeenCalled();
  } finally { clear(); }
  await expect(requestTillReopen(order)).rejects.toEqual({ reason: 'not_ready' });
});

it('parses only the plugin refusal prefix', () => {
  expect(unknownVariantIds('Unknown variants: variant_a, variant_b')).toEqual(['variant_a', 'variant_b']);
  expect(unknownVariantIds('Variant was removed')).toBeNull();
  expect(unknownVariantIds(undefined)).toBeNull();
});

it('lists only parsed unknown_variant ids the catalogue still sells', () => {
  const message = 'Unknown variants: gone, sold';
  const refused = { ...order, error: { code: 'unknown_variant', message } };
  expect(refusedStillSold(refused, (id) => id === 'sold')).toEqual(['sold']);
  expect(refusedStillSold(refused, () => false)).toEqual([]);
  expect(refusedStillSold(order, () => true)).toEqual([]);
  expect(refusedStillSold({ ...order, error: { code: 'coupon_invalid', message } }, () => true)).toEqual([]);
});
it('keeps Reopen for retryable catalogue refusals', () => {
  for (const reason of ['not_ready', 'checking_catalogue', 'catalogue_unchecked'] as const) expect(retriesReopen(reason)).toBe(true);
  for (const reason of ['session_closed', 'switch_refused'] as const) expect(retriesReopen(reason)).toBe(false);
});

describe('tillVariantGone', () => {
  const sells = (id: string) => id === 'sold';
  const listed = tillVariantGone({ sells, refusedIds: ['gone', 'sold'], synced: false });
  it('listed and not sold', () => expect(listed('product', 'gone')).toBe(true));
  it('listed but sold', () => expect(listed('product', 'sold')).toBe(false));
  it('not listed', () => expect(listed('gone', 'other')).toBe(false));
  it('matches a simple product by product id', () => expect(listed('gone')).toBe(true));
  it('without a list needs a synced catalogue that no longer sells it', () => {
    const synced = tillVariantGone({ sells, refusedIds: null, synced: true });
    expect(synced('product', 'gone')).toBe(true);
    expect(synced('product', 'sold')).toBe(false);
    expect(tillVariantGone({ sells, refusedIds: null, synced: false })('gone')).toBe(false);
  });
});

describe('saleVariantGone', () => {
  const sells = (id: string) => id === 'sold';
  it('not loaded returns undefined', () => expect(saleVariantGone({ loaded: false, sells })).toBeUndefined());
  const lookup = saleVariantGone({ loaded: true, sells })!;
  it('a sold variant is not gone', () => expect(lookup('product', 'sold')).toBe(false));
  it('a variant the catalogue does not sell is gone', () => expect(lookup('sold', 'other')).toBe(true));
  it('looks up a simple product by its product id', () => {
    expect(lookup('sold')).toBe(false);
    expect(lookup('other')).toBe(true);
  });
});

it('names each refusal and uses a generic sentence for unknown reasons', () => {
  const reasons: ReopenRefusal[] = ['not_found', 'store_order', 'not_rejected', 'code_not_reopenable', 'already_replaced',
    'session_closed', 'coupon_carry_inexact', 'carried_draft_exists', 'paid_back'];
  const generic = "This sale can't be reopened here.";
  for (const reason of reasons) { expect(tillReopenText({ reason })).toMatch(/\.$/); expect(tillReopenText({ reason })).not.toBe(generic); }
  expect(tillReopenText({ reason: 'toString' as ReopenRefusal })).toBe(generic);
  expect(tillReopenText({ reason: 'switch_refused', message: 'Busy' })).toBe('Busy');
  expect(tillReopenText({ reason: 'not_ready' })).toBe('The till is still loading its catalogue. Try again in a moment.');
});

it('explains why a discarded draft cannot be reopened', () => {
  expect(tillReopenText({ reason: 'discarded_draft' })).toBe('This sale was parked and then discarded with a manager approval. It stays on the register report; start a new sale instead.');
});

it('explains why a sale with a returned item cannot be reopened', () => {
  expect(tillReopenText({ reason: 'returned_line' })).toBe("This sale holds a returned item, so it can't be reopened here.");
});

it('offers explicit coupon dropping for coupon_invalid and only coupon-bearing unknown_variant sales', () => {
  const coupons = [{ code: 'ten', couponId: '1', discountMinor: 10, discountTaxMinor: 0 }];
  expect(reopensWithoutCoupons(order)).toBe(false);
  expect(reopensWithoutCoupons({ ...order, coupons })).toBe(true);
  expect(reopensWithoutCoupons({ ...order, error: { code: 'coupon_invalid', message: '' } })).toBe(true);
  expect(reopensWithoutCoupons({ ...order, coupons, error: { code: 'total_mismatch', message: '' } })).toBe(false);
});

it('reopens only an eligible refused till sale that has not been reopened', () => {
  for (const code of ['unknown_variant', 'coupon_invalid', 'total_mismatch']) expect(tillReopenable({ ...order, error: { code, message: '' } })).toBe(true);
  for (const extra of [{ syncStatus: 'pending' }, { syncStatus: 'applied' }, { error: undefined }, { error: { code: 'platform_error', message: '' } },
    { storeOrderId: 'placed' }, { reopenedAt: order.createdAt }] satisfies Partial<PosOrder>[]) expect(tillReopenable({ ...order, ...extra })).toBe(false);
});
