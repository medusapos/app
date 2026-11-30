import { afterEach, expect, it, vi } from 'vitest';
import { readEditProducts } from './product-edit-permission';
import { authHeaders } from './pos-connector';

const session = { baseUrl: 'https://store.test', token: 'jwt' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const answering = (response: Response) => vi.fn<typeof fetch>().mockResolvedValue(response);

afterEach(() => { vi.useRealTimers(); });

it('below contract 12 answers false without a request', async () => {
  const fetchMock = answering(json({ permissions: { editProducts: true } }));
  await expect(readEditProducts(session, 11, fetchMock)).resolves.toBe(false);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('at contract 12 reads GET /tally/v1/permissions once with the bearer header', async () => {
  const fetchMock = answering(json({ permissions: { editProducts: true } }));
  await expect(readEditProducts(session, 12, fetchMock)).resolves.toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe('https://store.test/tally/v1/permissions');
  expect(init?.method).toBe('GET');
  expect(init?.headers).toEqual(authHeaders('jwt'));
  expect(JSON.stringify(init?.headers)).toContain('Bearer jwt');
});

it.each([
  ['editProducts: false', () => answering(json({ permissions: { editProducts: false } }))],
  ['HTTP 403', () => answering(json({ message: 'forbidden' }, 403))],
  ['a network rejection', () => vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Failed to fetch'))],
  ['a body without permissions', () => answering(json({ editProducts: true }))],
])('answers false for %s', async (_case, fetchMock) => {
  await expect(readEditProducts(session, 12, fetchMock())).resolves.toBe(false);
});

it('answers false and aborts the request when the store does not answer within timeoutMs', async () => {
  vi.useFakeTimers();
  let signal: AbortSignal | undefined;
  const fetchMock = vi.fn<typeof fetch>((_input, init) => { signal = init?.signal ?? undefined; return new Promise<Response>(() => {}); });
  const read = readEditProducts(session, 12, fetchMock, 1000);
  await vi.advanceTimersByTimeAsync(1000);
  await expect(read).resolves.toBe(false);
  expect(signal?.aborted).toBe(true);
});
