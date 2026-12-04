import { expect, it, vi } from 'vitest';
import { authHeaders } from '../lib/pos-connector';
import { readCouponListing, readStoreCoupons } from '../lib/store-coupons';

const session = { baseUrl: 'https://store.test', token: 'jwt' };
const coupon = { code: 'TEN', label: null, type: 'percentage', value: 10, currency: null, endsAt: null };
const body = { coupons: [coupon], limit: 100, truncated: true };
const reply = (data: unknown, status = 200) => vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(data), { status }));

it('does not request a list on plugin contract 7', async () => {
  const fetchImpl = reply(body);
  expect(await readStoreCoupons(session, 7, 'EUR', fetchImpl)).toBeNull();
  expect(fetchImpl).not.toHaveBeenCalled();
});

it.each([404, 500])('returns null on HTTP %i', async status => {
  expect(await readStoreCoupons(session, 8, 'EUR', reply(body, status))).toBeNull();
});

it('returns null on a network error', async () => {
  expect(await readStoreCoupons(session, 8, 'EUR', vi.fn<typeof fetch>().mockRejectedValue(new Error('offline')))).toBeNull();
});

it('aborts the fetch and returns null on timeout', async () => {
  const pending = vi.fn<typeof fetch>().mockReturnValue(new Promise<Response>(() => {}));
  const result = readStoreCoupons(session, 8, 'EUR', pending, 20);
  const signal = pending.mock.calls[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  expect(await result).toBeNull();
  expect(signal?.aborted).toBe(true);
});

it('requests the currency with staff auth and returns the coupons and truncation flag', async () => {
  const fetchImpl = reply(body);
  expect(await readStoreCoupons(session, 8, 'EUR', fetchImpl)).toEqual({ coupons: [coupon], truncated: true });
  expect(fetchImpl).toHaveBeenCalledExactlyOnceWith('https://store.test/tally/v1/promotions?currency=EUR',
    { method: 'GET', headers: authHeaders('jwt'), signal: expect.any(AbortSignal) });
});

it('drops a coupon with the wrong value type and keeps the valid coupon', async () => {
  expect(await readStoreCoupons(session, 8, 'EUR', reply({ ...body, coupons: [coupon, { ...coupon, value: '10' }] })))
    .toEqual({ coupons: [coupon], truncated: true });
});

it('returns null when coupons is not an array', async () => {
  expect(await readStoreCoupons(session, 8, 'EUR', reply({ ...body, coupons: coupon }))).toBeNull();
});

it('accepts extra response and coupon fields without returning them', async () => {
  const fetchImpl = reply({ ...body, total: 1, coupons: [{ ...coupon, colour: 'red' }] });
  expect(await readStoreCoupons(session, 8, 'EUR', fetchImpl)).toStrictEqual({ coupons: [coupon], truncated: true });
});

const listed = { ...coupon, id: 'promo_1', status: 'draft', startsAt: '2027-01-01T00:00:00Z', usage: { used: 1, limit: 100 }, usable: false };

it('readCouponListing asks for all=true on contract 17 and returns each code with id, status, startsAt, usage and usable', async () => {
  const fetchImpl = reply({ ...body, coupons: [{ ...listed, extra: true, usage: { ...listed.usage, extra: true } }] });
  expect(await readCouponListing(session, 17, fetchImpl)).toStrictEqual({ coupons: [listed], truncated: true });
  expect(fetchImpl).toHaveBeenCalledExactlyOnceWith('https://store.test/tally/v1/promotions?all=true',
    { method: 'GET', headers: authHeaders('jwt'), signal: expect.any(AbortSignal) });
});

it('readCouponListing reads the till list on contracts 8 to 16 as usable active codes without id or usage', async () => {
  const fetchImpl = reply(body);
  expect(await readCouponListing(session, 16, fetchImpl)).toStrictEqual({ truncated: true,
    coupons: [{ ...coupon, id: null, status: 'active', startsAt: null, usage: null, usable: true }] });
  expect(fetchImpl).toHaveBeenCalledExactlyOnceWith('https://store.test/tally/v1/promotions', expect.anything());
});

it('readCouponListing returns null below contract 8 without a request', async () => {
  const fetchImpl = reply(body);
  expect(await readCouponListing(session, 7, fetchImpl)).toBeNull();
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('readCouponListing drops a row with an unknown status, a bad usage or no id and keeps the valid row', async () => {
  const invalid = [{ status: 'archived' }, { usage: { used: '1', limit: null } }, { usage: { used: 1 } }, { id: undefined },
    { startsAt: 0 }, { usable: null }, { value: '10' }].map(fields => ({ ...listed, ...fields }));
  expect(await readCouponListing(session, 17, reply({ ...body, coupons: [...invalid, listed] }))).toStrictEqual({ coupons: [listed], truncated: true });
});

it('readCouponListing returns null on HTTP 500 and on a timeout', async () => {
  expect(await readCouponListing(session, 17, reply(body, 500))).toBeNull();
  const pending = vi.fn<typeof fetch>().mockReturnValue(new Promise<Response>(() => {}));
  expect(await readCouponListing(session, 17, pending, 20)).toBeNull();
  expect(pending.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
});
