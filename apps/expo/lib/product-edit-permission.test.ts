import { afterEach, expect, it, vi } from 'vitest';
import { readEditProducts, readProductPermissions } from './product-edit-permission';
import { authHeaders } from './pos-connector';

const session = { baseUrl: 'https://store.test', token: 'jwt' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const answering = (response: Response) => vi.fn<typeof fetch>().mockResolvedValue(response);

afterEach(() => { vi.useRealTimers(); });

it.each([
  [32, { editProducts: false, editVariants: true }, 200, 'denied', 'allowed'],
  [31, { editProducts: false, editVariants: true }, 200, 'denied', 'unknown'],
  [32, { editProducts: true }, 200, 'allowed', 'unknown'],
  [32, { editProducts: true, editVariants: true }, 500, 'unknown', 'unknown'],
] as const)('reads the price and variant permissions once at contract %i with %j and HTTP %i', async (contract, permissions, status, editProducts, editVariants) => {
  const fetchMock = answering(json({ permissions }, status));
  await expect(readProductPermissions(session, contract, fetchMock)).resolves.toEqual({ editProducts, editVariants, editProductDetails: 'unknown' });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it.each([
  ['contract 35', 35, true, 200, ['allowed', 'denied', 'unknown']],
  ['true', 36, true, 200, ['allowed', 'denied', 'allowed']],
  ['false', 36, false, 200, ['allowed', 'denied', 'denied']],
  ['a missing key', 36, undefined, 200, ['allowed', 'denied', 'unknown']],
  ['HTTP 500', 36, true, 500, ['unknown', 'unknown', 'unknown']],
  ['a failed request', 36, true, 0, ['unknown', 'unknown', 'unknown']],
] as const)('reads the product details permission with the other two for %s', async (_case, contract, editProductDetails, status, expected) => {
  const fetchMock = status === 0 ? vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Failed to fetch'))
    : answering(json({ permissions: { editProducts: true, editVariants: false, editProductDetails } }, status));
  const [editProducts, editVariants, details] = expected;
  await expect(readProductPermissions(session, contract, fetchMock)).resolves.toEqual({ editProducts, editVariants, editProductDetails: details });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('below contract 12 answers unknown without a request', async () => {
  const fetchMock = answering(json({ permissions: { editProducts: true } }));
  await expect(readEditProducts(session, 11, fetchMock)).resolves.toBe('unknown');
  expect(fetchMock).not.toHaveBeenCalled();
});

it('at contract 12 reads GET /tally/v1/permissions once with the bearer header', async () => {
  const fetchMock = answering(json({ permissions: { editProducts: true } }));
  await expect(readEditProducts(session, 12, fetchMock)).resolves.toBe('allowed');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe('https://store.test/tally/v1/permissions');
  expect(init?.method).toBe('GET');
  expect(init?.headers).toEqual(authHeaders('jwt'));
  expect(JSON.stringify(init?.headers)).toContain('Bearer jwt');
});

it('answers denied for an explicit false on HTTP 200', async () => {
  const fetchMock = answering(json({ permissions: { editProducts: false } }));
  await expect(readEditProducts(session, 12, fetchMock)).resolves.toBe('denied');
});

it.each([
  ['HTTP 201', () => answering(json({ permissions: { editProducts: false } }, 201))],
  ['HTTP 500', () => answering(json({ permissions: { editProducts: true } }, 500))],
  ['HTTP 403', () => answering(json({ message: 'forbidden' }, 403))],
  ['a thrown fetch', () => vi.fn<typeof fetch>(() => { throw new TypeError('Failed to fetch'); })],
  ['a network rejection', () => vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Failed to fetch'))],
  ['a missing field', () => answering(json({ permissions: {} }))],
  ['a body without permissions', () => answering(json({ editProducts: true }))],
])('answers unknown for %s', async (_case, fetchMock) => {
  await expect(readEditProducts(session, 12, fetchMock())).resolves.toBe('unknown');
});

it('answers unknown and aborts the request when the store does not answer within timeoutMs', async () => {
  vi.useFakeTimers();
  let signal: AbortSignal | undefined;
  const fetchMock = vi.fn<typeof fetch>((_input, init) => { signal = init?.signal ?? undefined; return new Promise<Response>(() => {}); });
  const read = readEditProducts(session, 12, fetchMock, 1000);
  await vi.advanceTimersByTimeAsync(1000);
  await expect(read).resolves.toBe('unknown');
  expect(signal?.aborted).toBe(true);
});
