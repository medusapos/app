import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LIMIT_MESSAGE, limitFetch, READ_LIMIT_MS, readFetch } from './limited-fetch';

const url = 'https://store.test/admin/orders';
const unhandled = vi.fn();
beforeEach(() => { vi.useFakeTimers(); process.on('unhandledRejection', unhandled); });
afterEach(() => {
  process.off('unhandledRejection', unhandled);
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks();
});

const never = () => vi.fn<typeof fetch>(() => new Promise(() => {}));
const signalOf = (fetchImpl: ReturnType<typeof never>) => fetchImpl.mock.calls[0][1]!.signal!;
/** What a request came to, or 'waiting' while it is still out. */
function outcome(request: Promise<unknown>) {
  const seen = { value: 'waiting' as unknown };
  request.then((value) => { seen.value = value; }, (error) => { seen.value = error; });
  return seen;
}
/** Answers with headers at once; as a real fetch, its body breaks off only when the signal does. */
const endless = () => vi.fn<typeof fetch>(async (_input, init) => new Response(new ReadableStream({
  start(controller) {
    controller.enqueue(new TextEncoder().encode('{"orders":['));
    init!.signal!.addEventListener('abort', () => controller.error(init!.signal!.reason));
  },
})));

it('L1: a fetch that never settles and ignores its signal rejects at 30 seconds, not before', async () => {
  expect(READ_LIMIT_MS).toBe(30_000);
  const seen = outcome(limitFetch(never())(url));
  await vi.advanceTimersByTimeAsync(29_900);
  expect(seen.value).toBe('waiting');
  await vi.advanceTimersByTimeAsync(100);
  expect(seen.value).toEqual(new Error(LIMIT_MESSAGE));
});

it("L2: the limit aborts the request's signal and leaves the caller's alone", async () => {
  const fetchImpl = never(), caller = new AbortController();
  const removed = vi.spyOn(caller.signal, 'removeEventListener');
  outcome(limitFetch(fetchImpl)(url, { method: 'GET', signal: caller.signal }));
  expect(fetchImpl).toHaveBeenCalledWith(url, { method: 'GET', signal: expect.any(AbortSignal) });
  await vi.advanceTimersByTimeAsync(29_900);
  expect(signalOf(fetchImpl).aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(100);
  expect(signalOf(fetchImpl).aborted).toBe(true);
  expect(caller.signal.aborted).toBe(false);
  expect(removed).toHaveBeenCalled();
});

it('L3: a body that never ends rejects at 30 seconds from the call', async () => {
  const response = await limitFetch(endless())(url);
  const seen = outcome(response.text());
  await vi.advanceTimersByTimeAsync(29_900);
  expect(seen.value).toBe('waiting');
  await vi.advanceTimersByTimeAsync(100);
  expect(seen.value).toEqual(new Error(LIMIT_MESSAGE));
});

it.each(['before the call', 'before the headers', 'after the headers'])("L4: the caller's abort %s ends the request at once", async (when) => {
  const caller = new AbortController(), reason = new Error('left the screen');
  // As a real fetch: rejects with its signal's reason, also when that was aborted before the call.
  const waiting = vi.fn<typeof fetch>((_input, init) => new Promise((_resolve, reject) => {
    if (init!.signal!.aborted) reject(init!.signal!.reason);
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
  }));
  const fetchImpl = when === 'after the headers' ? endless() : waiting;
  if (when === 'before the call') caller.abort(reason);
  const request = limitFetch(fetchImpl)(url, { signal: caller.signal });
  const seen = outcome(when === 'after the headers' ? (await request).text() : request);
  if (when !== 'before the call') caller.abort(reason);
  expect(signalOf(fetchImpl).aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(seen.value).toBe(reason);
  expect(vi.getTimerCount()).toBe(0);
});

it('L5: an ordinary answer arrives untouched and nothing rejects at 30 seconds', async () => {
  const answer = Response.json({ orders: [1] });
  const response = await limitFetch(async () => answer)(url);
  expect(response).toBe(answer);
  expect(await response.json()).toEqual({ orders: [1] });
  await vi.advanceTimersByTimeAsync(READ_LIMIT_MS);
  vi.useRealTimers();
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  expect(unhandled).not.toHaveBeenCalled();
});

it('L6: a rejected fetch passes on its own error and leaves no timer', async () => {
  const failure = new TypeError('Failed to fetch');
  await expect(limitFetch(async () => { throw failure; })(url)).rejects.toBe(failure);
  expect(vi.getTimerCount()).toBe(0);
});

it('L7: the shared fetch uses the global one of the moment', async () => {
  const answer = Response.json({});
  const replaced = vi.fn<typeof fetch>(async () => answer);
  vi.stubGlobal('fetch', replaced);
  expect(await readFetch(url)).toBe(answer);
  expect(replaced).toHaveBeenCalledOnce();
});

const interrupted: typeof fetch = async (_input, init) => {
  const response = new Response();
  response.json = response.text = () => new Promise<never>((_, reject) => {
    init!.signal!.addEventListener('abort', () => reject(new DOMException('The user aborted a request.', 'AbortError')));
  });
  return response;
};

it.each(['json', 'text'] as const)('L8: a %s read cut short by the limit reports the time limit', async (method) => {
  const response = await limitFetch(interrupted)(url);
  await vi.advanceTimersByTimeAsync(100);
  const seen = outcome(response[method]());
  await vi.advanceTimersByTimeAsync(READ_LIMIT_MS - 101);
  expect(seen.value).toBe('waiting');
  await vi.advanceTimersByTimeAsync(1);
  expect(seen.value).toEqual(new Error(LIMIT_MESSAGE));
});

it('L9: a body read that ignores the signal still ends at 30 seconds', async () => {
  const answer = new Response();
  answer.json = () => new Promise(() => {});
  const response = await limitFetch(async () => answer)(url);
  const seen = outcome(response.json());
  await vi.advanceTimersByTimeAsync(READ_LIMIT_MS - 1);
  expect(seen.value).toBe('waiting');
  await vi.advanceTimersByTimeAsync(1);
  expect(seen.value).toEqual(new Error(LIMIT_MESSAGE));
});

it("L10: the caller stopping a body read leaves the browser's error intact", async () => {
  const caller = new AbortController();
  const response = await limitFetch(interrupted)(url, { signal: caller.signal });
  const read = response.json();
  caller.abort(new Error('left the screen'));
  await expect(read).rejects.toMatchObject({ name: 'AbortError', message: 'The user aborted a request.' });
});

it('L11: invalid JSON and a broken connection keep their own errors', async () => {
  const invalid = await limitFetch(async () => new Response('{'))(url);
  await expect(invalid.json()).rejects.toBeInstanceOf(SyntaxError);
  const failure = new TypeError('Connection lost');
  const broken = await limitFetch(async () => new Response(new ReadableStream({
    start(controller) { controller.error(failure); },
  })))(url);
  await expect(broken.text()).rejects.toBe(failure);
});

it('L12: a complete answer can still be read after 30 seconds', async () => {
  const response = await limitFetch(async () => Response.json({ orders: [1] }))(url);
  await vi.advanceTimersByTimeAsync(READ_LIMIT_MS + 1);
  await expect(response.json()).resolves.toEqual({ orders: [1] });
});

it.each(['json', 'text'] as const)('L13: a late %s read of a body cut short by the limit reports the time limit', async (method) => {
  const response = await limitFetch(async (_input, init) => new Response(new ReadableStream({
    start(controller) {
      init!.signal!.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')));
    },
  })))(url);
  await vi.advanceTimersByTimeAsync(READ_LIMIT_MS + 1);
  await expect(response[method]()).rejects.toEqual(new Error(LIMIT_MESSAGE));
});
