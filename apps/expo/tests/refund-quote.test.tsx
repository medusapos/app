// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import type { RefundSelection } from '@tallyui/pos';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { authHeaders } from '../lib/pos-connector';
import { parseRefundQuote, REFUND_QUOTE_DEBOUNCE_MS, REFUND_QUOTE_TIMEOUT_MS, useRefundQuote } from '../lib/refund-quote';

const session = (pluginContract: number) => ({ baseUrl: 'https://store.test', token: 'jwt', email: 'admin@store.test', capabilities: { orderCreate: 1, pluginContract } });
const base = { clientRefundId: 'refund_1', clientOrderId: 'sale_1', registerId: 'register_1', sessionId: 'session_1' };
const inputs = { session: session(28), orderId: 'order_1', base };
const selection = (selectionKey: string, quantity = 1): RefundSelection => ({
  selectionKey, lines: [{ orderLineId: 'line_1', quantity, restock: true }],
  shippingMinor: 20, adjustmentMinor: 5, cashRoundingMinor: 0, destination: 'cash',
});
const line = { orderLineId: 'line_1', quantity: 1, netMinor: 100, taxMinor: 21, stockOnly: false };
const ready = { ok: true, totalMinor: 146, lines: [{ ...line, restock: true }], roundingMinor: 0, quotedAt: '2026-12-01T10:00:00Z' };
const quoteA = { selectionKey: 'A', status: 'ready', totalMinor: 146, lines: [line] };
const refused = { ok: false, code: 'amount_mismatch', message: 'm' };
const malformed = { ok: true, totalMinor: '5', lines: [] };
const failed = { selectionKey: 'A', status: 'failed' };
const loading = { selectionKey: 'A', status: 'loading' };
const post = vi.fn<typeof fetch>();
const advance = async (ms: number) => {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', post.mockReset());
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it.each([
  ['T1 contract 27', { ...inputs, session: session(27) }],
  ['T2 no open register', { ...inputs, base: null }],
  ['T2 no session', { ...inputs, session: null }],
] as const)('%s leaves quotes off', async (_, props) => {
  const { result } = renderHook(() => useRefundQuote(props));
  act(() => { result.current.onSelectionChange(selection('A')); });
  act(() => { result.current.onRetry(); });
  await advance(1000);
  expect(post).not.toHaveBeenCalled();
  expect(result.current.quote).toBeUndefined();
});

it('T3 debounces three selections and posts only the last refund payload', async () => {
  post.mockReturnValue(new Promise(() => {}));
  const { result } = renderHook(() => useRefundQuote(inputs));
  const third = selection('C', 3);
  act(() => { result.current.onSelectionChange(selection('A')); });
  await advance(100);
  act(() => { result.current.onSelectionChange(selection('B', 2)); });
  await advance(100);
  act(() => { result.current.onSelectionChange(third); });
  expect(result.current.quote).toEqual({ selectionKey: 'C', status: 'loading' });
  await advance(249);
  expect(post).not.toHaveBeenCalled();
  await advance(1);
  expect(post).toHaveBeenCalledTimes(1);
  const [url, options] = post.mock.calls[0];
  expect(url).toBe('https://store.test/tally/v1/orders/order_1/refund-quote');
  expect(options?.method).toBe('POST');
  expect(options?.headers).toEqual({ ...authHeaders('jwt'), 'content-type': 'application/json' });
  expect(JSON.parse(String(options?.body))).toStrictEqual({
    ...base, orderId: 'order_1', lines: third.lines, shippingMinor: 20, adjustmentMinor: 5,
    totalMinor: 0, destination: 'cash', reason: 'Refund quote', createdAt: expect.any(String),
  });
  expect(result.current.quote).toEqual({ selectionKey: 'C', status: 'loading' });
});

it('T4 maps ready lines and includes tax only when taxOf returns it', async () => {
  expect(parseRefundQuote(ready, 'A')).toStrictEqual(quoteA);
  expect(parseRefundQuote(ready, 'A', () => undefined)).toStrictEqual(quoteA);
  const tax = { taxMinor: 21 };
  const taxOf = vi.fn(() => tax);
  post.mockResolvedValue(Response.json(ready));
  const { result } = renderHook(() => useRefundQuote({ ...inputs, taxOf }));
  act(() => { result.current.onSelectionChange(selection('A')); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  expect(taxOf).toHaveBeenCalledExactlyOnceWith([line], selection('A'));
  expect(result.current.quote).toStrictEqual({ ...quoteA, tax });
});

it('T5 returns the store refusal message and caches the refusal', async () => {
  post.mockResolvedValue(Response.json(refused));
  const { result } = renderHook(() => useRefundQuote(inputs));
  act(() => { result.current.onSelectionChange(selection('A')); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  expect(result.current.quote).toEqual({ selectionKey: 'A', status: 'refused', message: 'm' });
  act(() => { result.current.onSelectionChange(selection('A')); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  expect(post).toHaveBeenCalledTimes(1);
  expect(result.current.quote?.status).toBe('refused');
});

it.each([
  ['HTTP 500', async () => Response.json(ready, { status: 500 })],
  ['network error', async () => { throw new Error('offline'); }],
  ['malformed total', async () => Response.json(malformed)],
  ['invalid payload', async () => Response.json({ code: 'invalid_payload', message: 'invalid' }, { status: 400 })],
  ['unreadable JSON', async () => new Response('{')],
] as const)('T6 reports %s as failed without caching it', async (_, respond) => {
  post.mockImplementationOnce(respond).mockResolvedValueOnce(Response.json(ready));
  const { result } = renderHook(() => useRefundQuote(inputs));
  act(() => { result.current.onSelectionChange(selection('A')); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  expect(result.current.quote).toEqual(failed);
  act(() => { result.current.onSelectionChange(selection('A')); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  expect(post).toHaveBeenCalledTimes(2);
  expect(result.current.quote).toEqual(quoteA);
});

it('T6 parseRefundQuote rejects missing, error and malformed bodies', () => {
  for (const body of [undefined, null, { status: 500 }, new Error('offline'), malformed, { ok: false },
    { ...ready, totalMinor: -1 }, { ...ready, totalMinor: Number.MAX_SAFE_INTEGER + 1 }, { ...ready, lines: {} }]) {
    expect(parseRefundQuote(body, 'A')).toEqual(failed);
  }
  for (const invalid of [null, { ...line, orderLineId: 1 }, { ...line, quantity: 1.5 }, { ...line, netMinor: '100' },
    { ...line, taxMinor: Number.MAX_SAFE_INTEGER + 1 }, { ...line, stockOnly: 0 }]) {
    expect(parseRefundQuote({ ...ready, lines: [line, invalid] }, 'A')).toEqual(failed);
  }
});

it('T7 aborts the older request and drops its late answer', async () => {
  let resolveFirst!: (response: Response) => void;
  post.mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve; })).mockResolvedValueOnce(Response.json(ready));
  const { result } = renderHook(() => useRefundQuote(inputs));
  act(() => { result.current.onSelectionChange(selection('A', 2)); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  const signal = post.mock.calls[0][1]?.signal;
  expect(signal?.aborted).toBe(false);
  act(() => { result.current.onSelectionChange(selection('B')); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  expect(signal?.aborted).toBe(true);
  const quoteB = { ...quoteA, selectionKey: 'B' };
  expect(result.current.quote).toEqual(quoteB);
  await act(async () => { resolveFirst(Response.json(refused)); });
  expect(result.current.quote).toEqual(quoteB);
});

it('T8 aborts and fails an unanswered request exactly ten seconds after sending', async () => {
  post.mockReturnValue(new Promise(() => {}));
  const { result } = renderHook(() => useRefundQuote(inputs));
  act(() => { result.current.onSelectionChange(selection('A')); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  const signal = post.mock.calls[0][1]?.signal;
  expect(REFUND_QUOTE_TIMEOUT_MS).toBe(10_000);
  await advance(REFUND_QUOTE_TIMEOUT_MS - 1);
  expect(signal?.aborted).toBe(false);
  expect(result.current.quote).toEqual(loading);
  await advance(1);
  expect(signal?.aborted).toBe(true);
  expect(result.current.quote).toEqual(failed);
});

it('T9 retries a timeout immediately and can requote a cached answer', async () => {
  post.mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce(Response.json(ready))
    .mockResolvedValueOnce(Response.json({ ...ready, totalMinor: 147 }));
  const { result } = renderHook(() => useRefundQuote(inputs));
  act(() => { result.current.onSelectionChange(selection('A')); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS + REFUND_QUOTE_TIMEOUT_MS);
  expect(result.current.quote).toEqual(failed);
  act(() => { result.current.onRetry(); });
  expect(post).toHaveBeenCalledTimes(2);
  expect(result.current.quote).toEqual(loading);
  await advance(0);
  expect(result.current.quote).toEqual(quoteA);
  act(() => { result.current.onRetry(); });
  expect(post).toHaveBeenCalledTimes(3);
  await advance(0);
  expect(result.current.quote).toEqual({ ...quoteA, totalMinor: 147 });
});

it('T10 reuses A after B until resetKey clears the cache and latest selection', async () => {
  post.mockResolvedValueOnce(Response.json(ready)).mockResolvedValueOnce(Response.json(refused))
    .mockResolvedValueOnce(Response.json(ready));
  const renderQuote = vi.fn();
  const { result, rerender } = renderHook((resetKey: number) => {
    const hook = useRefundQuote({ ...inputs, resetKey });
    renderQuote(hook.quote);
    return hook;
  }, { initialProps: 1 });
  act(() => { result.current.onSelectionChange(selection('A')); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  expect(result.current.quote).toEqual(quoteA);
  act(() => { result.current.onSelectionChange(selection('B', 2)); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  expect(result.current.quote?.status).toBe('refused');
  act(() => { result.current.onSelectionChange(selection('A')); });
  expect(result.current.quote).toEqual(quoteA);
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  expect(post).toHaveBeenCalledTimes(2);
  renderQuote.mockClear();
  rerender(2);
  expect(renderQuote).toHaveBeenNthCalledWith(1, undefined);
  expect(result.current.quote).toBeUndefined();
  act(() => { result.current.onRetry(); });
  expect(post).toHaveBeenCalledTimes(2);
  act(() => { result.current.onSelectionChange(selection('A')); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  expect(post).toHaveBeenCalledTimes(3);
  expect(result.current.quote).toEqual(quoteA);
});

it('T11 aborts an in-flight request on unmount', async () => {
  post.mockReturnValue(new Promise(() => {}));
  const { result, unmount } = renderHook(() => useRefundQuote(inputs));
  act(() => { result.current.onSelectionChange(selection('A')); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  const signal = post.mock.calls[0][1]?.signal;
  expect(signal?.aborted).toBe(false);
  unmount();
  expect(signal?.aborted).toBe(true);
});

it('T12 keeps both callbacks stable when taxOf changes and uses the latest taxOf', async () => {
  post.mockResolvedValue(Response.json(ready));
  const { result, rerender } = renderHook((taxMinor) => useRefundQuote({ ...inputs, taxOf: () => ({ taxMinor }) }),
    { initialProps: 20 });
  const { onSelectionChange, onRetry } = result.current;
  act(() => { onSelectionChange(selection('A')); });
  rerender(21);
  expect(result.current.onSelectionChange).toBe(onSelectionChange);
  expect(result.current.onRetry).toBe(onRetry);
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  expect(result.current.quote?.tax).toEqual({ taxMinor: 21 });
});
