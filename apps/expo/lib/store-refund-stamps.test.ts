// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import type { StoreOrder } from '@tallyui/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { refundStampsFromOrder, useStoreRefundStamps, userNamesFromUsers } from './store-refund-stamps';

const createdAt = '2026-12-01T10:00:00.000Z';
const refund = { id: 'ref_1', created_at: createdAt, created_by: 'user_1' };
const detail = (...refunds: unknown[]) => ({ order: { payment_collections: [{ payments: [{ refunds }] }] } });
const users = { users: [{ id: 'user_1', first_name: ' Ada ', last_name: ' Lane ', email: 'ada@example.test' },
  { id: 'user_2', first_name: ' ', email: 'till@example.test' }] };
const session = { baseUrl: 'https://store.test', token: 'token', email: 'ada@example.test' };
const order = (...ids: string[]): StoreOrder => ({ id: 'order_1', reference: '1001', status: 'completed', placedAt: createdAt,
  currency: 'EUR', pricesIncludeTax: false, customer: null, fees: [], lines: [], shipping: [], coupons: [], taxLines: [],
  discountMinor: 0, discountTaxMinor: 0, taxMinor: 0, totalMinor: 100, payments: [], refunds: ids.map(id => ({ id, amountMinor: 50 })) });
const ok = (body: unknown) => ({ ok: true, json: async () => body });

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('refundStampsFromOrder', () => {
  it('keys dated refunds by id across collections and payments', () => {
    expect(refundStampsFromOrder({ order: { payment_collections: [...detail(refund).order.payment_collections,
      { payments: [null, { refunds: [{ id: 'ref_2', created_at: createdAt }] }] }] } }))
      .toEqual(new Map([['ref_1', { createdAt, createdBy: 'user_1' }], ['ref_2', { createdAt }]]));
  });
  it('skips missing or malformed fields and non-object bodies', () => {
    for (const body of [null, 'bad', {}, { order: { payment_collections: [null, { payments: {} }] } },
      detail({}, null, { created_at: createdAt }, { id: 'ref_1' }, { ...refund, created_at: 'bad' })]) {
      expect(refundStampsFromOrder(body)).toEqual(new Map());
    }
  });
});

describe('userNamesFromUsers', () => {
  it('prefers the trimmed name to email, and uses email when the name is blank', () => {
    expect(userNamesFromUsers(users)).toEqual(new Map([['user_1', 'Ada Lane'], ['user_2', 'till@example.test']]));
  });
  it('skips missing or malformed fields and non-object bodies', () => {
    for (const body of [false, null, {}, { users: [null, { id: 'user_1', email: 123 }, { first_name: 'Ada' }] }]) {
      expect(userNamesFromUsers(body)).toEqual(new Map());
    }
  });
});

describe('useStoreRefundStamps', () => {
  it('reads the refund dates, then the names of distinct authors', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(ok(detail(refund, { ...refund, id: 'ref_2' }))).mockResolvedValueOnce(ok(users));
    vi.stubGlobal('fetch', fetch);
    const { result } = renderHook(() => useStoreRefundStamps(session, order('ref_1', 'ref_2')));
    await waitFor(() => expect(result.current).toEqual(new Map(['ref_1', 'ref_2'].map(id => [id, { createdAt, by: 'Ada Lane' }]))));
    expect(fetch).toHaveBeenCalledTimes(2);
    const first = new URL(fetch.mock.calls[0][0]), second = new URL(fetch.mock.calls[1][0]);
    expect(first.pathname).toBe('/admin/orders/order_1');
    expect(first.searchParams.get('fields')).toBe('id,payment_collections.payments.refunds.id,payment_collections.payments.refunds.created_at,payment_collections.payments.refunds.created_by');
    expect(second.pathname).toBe('/admin/users');
    expect([...second.searchParams]).toEqual([['id[]', 'user_1'], ['fields', 'id,first_name,last_name,email'], ['limit', '1']]);
  });
  it.each(['offline', 'non-ok'])('keeps dates when the users read is %s', async failure => {
    const fetch = vi.fn().mockResolvedValueOnce(ok(detail(refund)));
    if (failure === 'offline') fetch.mockRejectedValueOnce(new Error('offline'));
    else fetch.mockResolvedValueOnce({ ok: false });
    vi.stubGlobal('fetch', fetch);
    const { result } = renderHook(() => useStoreRefundStamps(session, order('ref_1')));
    await waitFor(() => expect(result.current).toEqual(new Map([['ref_1', { createdAt }]])));
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('skips orders without refunds and rereads when refund ids change, without looking up absent authors', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(ok(detail({ id: 'ref_1', created_at: createdAt })))
      .mockResolvedValueOnce(ok(detail({ id: 'ref_2', created_at: createdAt })));
    vi.stubGlobal('fetch', fetch);
    const { result, rerender } = renderHook(current => useStoreRefundStamps(session, current), { initialProps: order() });
    expect(fetch).not.toHaveBeenCalled();
    rerender(order('ref_1'));
    await waitFor(() => expect(result.current.has('ref_1')).toBe(true));
    rerender(order('ref_2'));
    await waitFor(() => expect(result.current).toEqual(new Map([['ref_2', { createdAt }]])));
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
