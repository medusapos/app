import { afterEach, expect, it, vi } from 'vitest';
import { readEditOrders } from '../lib/order-edit-permission';

const session = { baseUrl: 'https://store.test', token: 'jwt' };
const answer = (permissions: object, status = 200) =>
  vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ permissions }), { status }));

afterEach(() => { vi.useRealTimers(); });

it('E1 skips the request below contract 31', async () => {
  const fetch = answer({ editOrders: true });
  expect(await readEditOrders(session, 30, fetch)).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

it('E2 allows order editing at contract 31 with editOrders', async () => {
  expect(await readEditOrders(session, 31, answer({ editProducts: true, editOrders: true }))).toBe(true);
});

it.each([
  ['E3 editOrders is false', () => answer({ editProducts: true, editOrders: false })],
  ['E4 editOrders is missing', () => answer({ editProducts: true })],
  ['E5 HTTP 403', () => answer({ editOrders: true }, 403)],
  ['E6 fetch throws', () => vi.fn<typeof fetch>(() => { throw new TypeError('Failed to fetch'); })],
])('%s denies editing', async (_case, fetch) => {
  expect(await readEditOrders(session, 31, fetch())).toBe(false);
});

it('E7 aborts and denies editing after five seconds', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise<Response>(() => {}));
  const read = readEditOrders(session, 31, fetch);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await read).toBe(false);
  expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
});

it('E8 sends GET to the permissions route with the session bearer token', async () => {
  const fetch = answer({ editOrders: true });
  await readEditOrders(session, 31, fetch);
  expect(fetch).toHaveBeenCalledExactlyOnceWith('https://store.test/tally/v1/permissions',
    expect.objectContaining({ method: 'GET', headers: expect.objectContaining({ Authorization: 'Bearer jwt' }) }));
});
