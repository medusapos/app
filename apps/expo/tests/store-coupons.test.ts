import { expect, it, vi } from 'vitest';
import { authHeaders } from '../lib/pos-connector';
import { readCouponListing, readCouponPage, readStoreCoupons } from '../lib/store-coupons';

const session = { baseUrl: 'https://store.test', token: 'jwt' };
const coupon = { code: 'TEN', label: null, type: 'percentage', value: 10, currency: null, endsAt: null };
const body = { coupons: [coupon], limit: 100, truncated: true };
const reply = (data: unknown, status = 200) => vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(data), { status }));

it('does not request a list on plugin contract 7', async () => {
  const fetchImpl = reply(body);
  expect(await readStoreCoupons(session, 7, 'EUR', fetchImpl)).toBeNull();
  expect(fetchImpl).not.toHaveBeenCalled();
});

it.each([403, 404, 500])('returns null on HTTP %i', async status => {
  expect(await readStoreCoupons(session, 8, 'EUR', reply(body, status))).toBeNull();
  expect(await readCouponListing(session, 17, reply(body, status))).toBeNull();
  expect(await readCouponPage(session, 33, firstPage, reply(body, status))).toBeNull();
});

it('rejects all three coupon reads when the session has ended', async () => {
  const error = { name: 'ConnectorUnauthorizedError', code: 'unauthorized', status: 401 };
  await expect(readStoreCoupons(session, 8, 'EUR', reply(body, 401))).rejects.toMatchObject(error);
  await expect(readCouponListing(session, 17, reply(body, 401))).rejects.toMatchObject(error);
  await expect(readCouponPage(session, 33, firstPage, reply(body, 401))).rejects.toMatchObject(error);
});

it('returns null on a network error', async () => {
  expect(await readStoreCoupons(session, 8, 'EUR', vi.fn<typeof fetch>().mockRejectedValue(new Error('offline')))).toBeNull();
});

it('aborts the fetch and returns null on timeout', async () => {
  let finish!: (response: Response) => void;
  const pending = vi.fn<typeof fetch>().mockReturnValue(new Promise<Response>(resolve => { finish = resolve; }));
  const result = readStoreCoupons(session, 8, 'EUR', pending, 20);
  const signal = pending.mock.calls[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  expect(await result).toBeNull();
  expect(signal?.aborted).toBe(true);
  finish(new Response(null, { status: 401 }));
  expect(await result).toBeNull();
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

const firstPage = { q: '', offset: 0 };
const page = { ...body, coupons: [listed], count: 150, offset: 0 };

it('A1 readCouponPage skips the request below contract 33', async () => {
  const fetchImpl = reply(page);
  expect(await readCouponPage(session, 32, firstPage, fetchImpl)).toBeNull();
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('A2 readCouponPage requests 100 codes and sends only a nonblank trimmed, encoded query', async () => {
  const blank = reply(page);
  await readCouponPage(session, 33, { q: '   ', offset: 0 }, blank);
  expect(blank).toHaveBeenCalledExactlyOnceWith('https://store.test/tally/v1/promotions?all=true&limit=100&offset=0', expect.anything());
  const search = reply({ ...page, offset: 100 });
  await readCouponPage(session, 33, { q: ' A & B+ ', offset: 100 }, search);
  expect(search).toHaveBeenCalledExactlyOnceWith('https://store.test/tally/v1/promotions?all=true&limit=100&offset=100&q=A%20%26%20B%2B', expect.anything());
});

it('A3 readCouponPage keeps the page metadata and only valid listing rows', async () => {
  const fetchImpl = reply({ ...page, offset: 100, coupons: [coupon, listed, { ...listed, usage: {} }, { ...listed, value: '10' }] });
  expect(await readCouponPage(session, 34, { q: '', offset: 100 }, fetchImpl))
    .toStrictEqual({ coupons: [listed], count: 150, offset: 100, nextOffset: 104, truncated: true });
});

it('S1 readCouponPage advances past all three raw rows even when one is malformed', async () => {
  const second = { ...listed, id: 'promo_2', code: 'SECOND' };
  const fetchImpl = reply({ ...page, offset: 100, coupons: [listed, coupon, second] });
  const result = await readCouponPage(session, 33, { q: '', offset: 100 }, fetchImpl);
  expect(result?.coupons).toStrictEqual([listed, second]);
  expect(result?.nextOffset).toBe(103);
});

it.each([{ count: undefined }, { count: -1 }, { count: 1.5 }, { offset: undefined }, { offset: -1 }, { offset: 0.1 },
  { limit: undefined }, { truncated: 0 }, { coupons: null }])('A4 readCouponPage rejects a bad envelope %j', async fields => {
  expect(await readCouponPage(session, 33, firstPage, reply({ ...page, ...fields }))).toBeNull();
});

it('A4 readCouponPage returns null on HTTP failure, throw or timeout', async () => {
  expect(await readCouponPage(session, 33, firstPage, reply(page, 500))).toBeNull();
  const offline = vi.fn<typeof fetch>(() => { throw new Error('offline'); });
  expect(await readCouponPage(session, 33, firstPage, offline)).toBeNull();
  const pending = vi.fn<typeof fetch>().mockReturnValue(new Promise<Response>(() => {}));
  expect(await readCouponPage(session, 33, firstPage, pending, 20)).toBeNull();
});
