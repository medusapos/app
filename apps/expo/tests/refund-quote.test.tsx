// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { useEffect, useLayoutEffect, useState } from 'react';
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

it('T5 shows the refund permission message for HTTP 403 without exposing store policy keys', async () => {
  post.mockResolvedValueOnce(Response.json({
    type: 'not_allowed', message: 'Insufficient permissions. Required policies: tally_pos:use',
  }, { status: 403 }));
  const { result } = renderHook(() => useRefundQuote(inputs));
  act(() => { result.current.onSelectionChange(selection('A')); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  expect(result.current.quote).toEqual({
    selectionKey: 'A', status: 'refused',
    message: "You don't have permission to refund orders. An administrator can grant it in Medusa Admin.",
  });
});

it('T5 asks again when returning to a selection refused with HTTP 403', async () => {
  post.mockResolvedValueOnce(new Response(null, { status: 403 })).mockResolvedValueOnce(Response.json(refused))
    .mockResolvedValueOnce(Response.json(ready));
  const { result } = renderHook(() => useRefundQuote(inputs));
  act(() => { result.current.onSelectionChange(selection('A')); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  expect(result.current.quote?.status).toBe('refused');
  act(() => { result.current.onSelectionChange(selection('B', 2)); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  act(() => { result.current.onSelectionChange(selection('A')); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  expect(post).toHaveBeenCalledTimes(3);
  expect(result.current.quote).toEqual(quoteA);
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
    { ...line, netMinor: -1 }, { ...line, taxMinor: -1 },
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

it('T12 clears the quote on token refresh and debounces the same selection with the new token', async () => {
  post.mockResolvedValueOnce(Response.json(ready)).mockResolvedValueOnce(Response.json(ready));
  const renderQuote = vi.fn();
  const { result, rerender } = renderHook((token: string) => {
    const hook = useRefundQuote({ ...inputs, session: { ...inputs.session, token } });
    renderQuote(hook.quote);
    return hook;
  }, { initialProps: 'jwt' });
  const first = selection('A');
  act(() => { result.current.onSelectionChange(first); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  expect(result.current.quote).toEqual(quoteA);
  renderQuote.mockClear();
  rerender('refreshed');
  expect(renderQuote).toHaveBeenNthCalledWith(1, undefined);
  await advance(REFUND_QUOTE_DEBOUNCE_MS - 1);
  expect(post).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(post).toHaveBeenCalledTimes(2);
  const options = post.mock.calls[1][1];
  expect(options?.headers).toEqual({ ...authHeaders('refreshed'), 'content-type': 'application/json' });
  expect(JSON.parse(String(options?.body))).toMatchObject({ lines: first.lines, shippingMinor: 20, adjustmentMinor: 5 });
  expect(result.current.quote).toEqual(quoteA);
});

it('T13 remembers the latest selection while the register loads', async () => {
  post.mockResolvedValueOnce(Response.json(ready));
  const { result, rerender } = renderHook((register: typeof base | null) =>
    useRefundQuote({ ...inputs, base: register }), { initialProps: null as typeof base | null });
  act(() => { result.current.onSelectionChange(selection('B', 2)); });
  act(() => { result.current.onSelectionChange(selection('A')); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  expect(post).not.toHaveBeenCalled();
  expect(result.current.quote).toBeUndefined();
  rerender(base);
  await advance(REFUND_QUOTE_DEBOUNCE_MS - 1);
  expect(post).not.toHaveBeenCalled();
  await advance(1);
  expect(post).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(post.mock.calls[0][1]?.body))).toMatchObject({ ...base, lines: selection('A').lines });
  expect(result.current.quote).toEqual(quoteA);
});

it('T14 ignores empty selections and cancels pending and in-flight work even with cash rounding', async () => {
  let resolveFirst!: (response: Response) => void;
  post.mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve; }));
  const { result } = renderHook(() => useRefundQuote(inputs));
  const empty = { ...selection('empty'), lines: [], shippingMinor: 0, adjustmentMinor: 0 };
  act(() => { result.current.onSelectionChange(empty); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  expect(post).not.toHaveBeenCalled();
  expect(result.current.quote).toBeUndefined();
  act(() => { result.current.onSelectionChange(selection('A')); });
  act(() => { result.current.onSelectionChange(empty); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  expect(post).not.toHaveBeenCalled();
  act(() => { result.current.onSelectionChange(selection('A')); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  const signal = post.mock.calls[0][1]?.signal;
  expect(signal?.aborted).toBe(false);
  act(() => { result.current.onSelectionChange({ ...empty, selectionKey: 'rounded', cashRoundingMinor: 1 }); });
  expect(signal?.aborted).toBe(true);
  expect(result.current.quote).toBeUndefined();
  await act(async () => { resolveFirst(Response.json(ready)); });
  act(() => { result.current.onRetry(); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  expect(post).toHaveBeenCalledTimes(1);
  expect(result.current.quote).toBeUndefined();
});

it.each([[20, 0], [0, 5]])('T15 posts no lines with shipping %i and adjustment %i', async (shippingMinor, adjustmentMinor) => {
  post.mockResolvedValueOnce(Response.json({ ...ready, lines: [], totalMinor: shippingMinor + adjustmentMinor }));
  const { result } = renderHook(() => useRefundQuote(inputs));
  const only = { ...selection('A'), lines: [], shippingMinor, adjustmentMinor };
  act(() => { result.current.onSelectionChange(only); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  expect(post).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(post.mock.calls[0][1]?.body))).toMatchObject({ lines: [], shippingMinor, adjustmentMinor });
});

it.each(['answer', 'timeout'])('T16 drops an old %s between reset and passive cleanup', async kind => {
  let respond!: (response: Response) => void;
  post.mockReturnValueOnce(new Promise(resolve => { respond = resolve; }));
  let flushed!: () => void;
  const effects = new Promise<void>(resolve => { flushed = resolve; });
  const taxOf = vi.fn(() => undefined);
  const { result, rerender } = renderHook(() => {
    const [resetKey, setResetKey] = useState(1);
    const hook = useRefundQuote({ ...inputs, resetKey, taxOf });
    useLayoutEffect(() => {
      if (resetKey !== 2) return;
      if (kind === 'answer') respond(Response.json(ready));
      else vi.advanceTimersByTime(REFUND_QUOTE_TIMEOUT_MS);
    }, [resetKey]);
    useEffect(() => { if (resetKey === 2) flushed(); }, [resetKey]);
    return { ...hook, setResetKey };
  });
  act(() => { result.current.onSelectionChange(selection('A')); });
  await advance(REFUND_QUOTE_DEBOUNCE_MS);
  // RTL's rerender flushes passive effects synchronously. Let React schedule the reset
  // so the answer's microtasks run after the commit and before the cleanup.
  result.current.setResetKey(2);
  await effects;
  rerender();
  await advance(REFUND_QUOTE_TIMEOUT_MS);
  if (kind === 'answer') expect(taxOf).toHaveBeenCalledOnce();
  expect(result.current.quote).toBeUndefined();
});

it('T17 keeps both callbacks stable when taxOf changes and uses the latest taxOf', async () => {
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
