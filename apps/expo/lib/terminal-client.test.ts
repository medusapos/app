import type { PaymentMethodDescriptor } from '@tallyui/core';
import { createServerTerminalDriver, PaymentStateUnknownError, type PaymentDriver } from '@tallyui/pos';
import { describe, expect, it, vi } from 'vitest';
import { storePaymentMethods } from './card-payments';
import { createTerminalClient, fetchTerminalReaders } from './terminal-client';

vi.mock('./pos-connector', () => ({ authHeaders: (token: string) => ({ authorization: `Bearer ${token}` }) }));

const session = { baseUrl: 'https://store.example', token: 'tok' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
type Call = { method: string; path: string; query: Record<string, string>; body: unknown; headers: Record<string, string> };

// A fake store: `answer` sees each call in turn and gives its Response; every call is recorded.
function fakeStore(answer: (call: Call, calls: Call[]) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const call: Call = {
      method: init?.method ?? 'GET', path: url.pathname, query: Object.fromEntries(url.searchParams),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined, headers: (init?.headers ?? {}) as Record<string, string>,
    };
    calls.push(call);
    return answer(call, calls);
  });
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

// Polls without waiting: each timer fires on the next microtask.
const timers = { setTimeout: (fn: () => void) => { void Promise.resolve().then(fn); return 0; }, clearTimeout: () => {} };
const reader = { id: 'tmr_1', label: 'Front counter', transport: 'network' as const };
const card = storePaymentMethods(null, {
  contract: 22, terminal: { provider: 'stripe', currency: ['eur'] }, currency: 'EUR',
  readers: { readers: [{ id: 'tmr_1', label: 'Front counter', status: 'online', default: true }], defaultReader: 'tmr_1', lockToDefault: false },
}).find((method) => method.kind === 'card') as PaymentMethodDescriptor;
const leg = { legId: '0193c6c4-6a8e-7cc0-9a51-1d1c4b1e0001', amountMinor: 500, currency: 'EUR', method: card, transport: 'network' as const, handoff: null, tipEligibleMinor: null };

async function connectedDriver(fetchImpl: typeof fetch): Promise<PaymentDriver> {
  const driver = createServerTerminalDriver({ provider: 'stripe', client: createTerminalClient(session, fetchImpl), timers });
  await driver.connect?.(reader, null);
  return driver;
}

describe('createTerminalClient', () => {
  it('collect returns 401/403/426 as refusals the driver holds as unknown, not no-hold codes; status, find and cancel still throw', async () => {
    const ref = { clientPaymentId: 'c1', paymentIntentId: 'pi_1' };
    for (const status of [401, 403, 426]) {
      const client = createTerminalClient(session, fakeStore(() => new Response(null, { status })).fetchImpl);
      await expect(client.collect({ clientPaymentId: 'c1', amountMinor: 500, currency: 'eur', readerId: 'tmr_1' }))
        .resolves.toEqual({ ok: false, code: `http_${status}`, retryable: false });
      await expect(client.status(ref)).rejects.toThrow(`HTTP ${status}`);
      await expect(client.find!(ref.clientPaymentId)).rejects.toThrow(`HTTP ${status}`);
      await expect(client.cancel(ref)).rejects.toThrow(`HTTP ${status}`);
    }
  });

  it('sends collect and cancel as JSON posts and status and find as queries, with the session token and the protocol header', async () => {
    const { calls, fetchImpl } = fakeStore(() => json({ ok: true, paymentIntentId: 'pi_1', state: 'pending' }));
    const client = createTerminalClient(session, fetchImpl);
    await client.collect({ clientPaymentId: 'c1', amountMinor: 500, currency: 'eur', readerId: 'tmr_1' });
    await client.status({ clientPaymentId: 'c1', paymentIntentId: 'pi_1' });
    await client.find!('c1');
    await client.cancel({ clientPaymentId: 'c1', paymentIntentId: 'pi_1' });
    expect(calls.map(({ method, path, query, body }) => ({ method, path, query, body }))).toEqual([
      { method: 'POST', path: '/tally/v1/terminal/collect', query: {}, body: { clientPaymentId: 'c1', amountMinor: 500, currency: 'eur', readerId: 'tmr_1' } },
      { method: 'GET', path: '/tally/v1/terminal/status', query: { clientPaymentId: 'c1', paymentIntentId: 'pi_1' }, body: undefined },
      { method: 'GET', path: '/tally/v1/terminal/find', query: { clientPaymentId: 'c1' }, body: undefined },
      { method: 'POST', path: '/tally/v1/terminal/cancel', query: {}, body: { clientPaymentId: 'c1', paymentIntentId: 'pi_1' } },
    ]);
    for (const call of calls) expect(call.headers).toMatchObject({ authorization: 'Bearer tok', 'X-Tally-Protocol': '1' });
  });

  it('a 5xx throws, a 200 refusal is returned', async () => {
    const refusal = { ok: false, code: 'reader_busy', retryable: true };
    const answers = [json({ message: 'boom' }, 503), json(refusal), json({ hello: 'world' })];
    const { fetchImpl } = fakeStore(() => answers.shift() as Response);
    const client = createTerminalClient(session, fetchImpl);
    const request = { clientPaymentId: 'c1', amountMinor: 500, currency: 'eur', readerId: 'tmr_1' };
    await expect(client.collect(request)).rejects.toThrow(/503/);
    await expect(client.collect(request)).resolves.toEqual(refusal);
    await expect(client.collect(request)).rejects.toThrow(/no terminal answer/);
    const offline = createTerminalClient(session, (async () => { throw new TypeError('Failed to fetch'); }) as unknown as typeof fetch);
    await expect(offline.status({ clientPaymentId: 'c1', paymentIntentId: 'pi_1' })).rejects.toThrow('Failed to fetch');
  });

  it('find throws when an old store has no route', async () => {
    const client = createTerminalClient(session, fakeStore(() => json({ code: 'not_found' }, 404)).fetchImpl);
    await expect(client.find!(leg.legId)).rejects.toThrow('HTTP 404');
  });
});

describe("TU's server driver over the client", () => {
  const restoredLeg = { ...leg, providerRefs: {} };

  it('declares lookup capability', async () => {
    const driver = await connectedDriver(fakeStore(() => json({})).fetchImpl);
    expect(driver.capabilities.lookup).toBe(true);
  });

  it.each([
    ['missing route', 404, { code: 'not_found' }, false],
    ['unknown_payment for an old leg', 200, { ok: false, code: 'unknown_payment' }, true],
  ] as const)('settle without an intent: %s', async (_label, status, body, notFound) => {
    const { calls, fetchImpl } = fakeStore(() => json(body, status));
    const driver = await connectedDriver(fetchImpl);
    const result = driver.settle!(restoredLeg);
    await expect(result).rejects.toBeInstanceOf(PaymentStateUnknownError);
    await expect(result).rejects.toMatchObject({ notFound });
    expect(calls[0]).toMatchObject({ path: '/tally/v1/terminal/find', query: { clientPaymentId: leg.legId } });
  });

  it('settles an authorized leg without an intent using only the find answer', async () => {
    const { calls, fetchImpl } = fakeStore(() => json({ ok: true, paymentIntentId: 'pi_7', state: 'authorized', amountMinor: 450 }));
    const driver = await connectedDriver(fetchImpl);
    await expect(driver.settle!(restoredLeg)).resolves.toMatchObject({ providerRefs: { paymentIntentId: 'pi_7' }, amountMinor: 450 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ path: '/tally/v1/terminal/find', query: { clientPaymentId: leg.legId } });
  });

  it('a card sale collects on the connected reader and captures on authorized', async () => {
    const states = ['pending', 'pending', 'authorized'];
    const { calls, fetchImpl } = fakeStore(() => json({ ok: true, paymentIntentId: 'pi_1', state: states.shift() }));
    const result = await (await connectedDriver(fetchImpl)).collect(leg);
    expect(result).toMatchObject({ outcome: 'captured', providerRefs: { paymentIntentId: 'pi_1' }, amountMinor: 500 });
    expect(calls[0].body).toEqual({ clientPaymentId: leg.legId, amountMinor: 500, currency: 'EUR', readerId: 'tmr_1' });
    expect(calls.map((call) => call.path.split('/').pop())).toEqual(['collect', 'status', 'status']);
  });

  it("TU's server driver over the client: cancel releases the leg", async () => {
    let driver: PaymentDriver | undefined;
    let cancelled = false;
    const { calls, fetchImpl } = fakeStore((call, all) => {
      if (call.path.endsWith('/cancel')) { cancelled = true; return json({ ok: true, paymentIntentId: 'pi_9', state: 'cancelled' }); }
      // The cashier presses Cancel while the reader waits for the card (the second status poll).
      if (call.path.endsWith('/status') && all.filter((each) => each.path.endsWith('/status')).length === 2) void driver?.cancel?.();
      return json({ ok: true, paymentIntentId: 'pi_9', state: cancelled ? 'cancelled' : 'pending' });
    });
    driver = await connectedDriver(fetchImpl);
    const result = await driver.collect(leg);
    expect(result).toMatchObject({ outcome: 'cancelled', amountMinor: null });
    expect(calls.find((call) => call.path.endsWith('/cancel'))).toMatchObject({
      method: 'POST', body: { clientPaymentId: leg.legId, paymentIntentId: 'pi_9' },
    });
  });

  it("TU's server driver over the client: a decline declines the leg", async () => {
    const answers = [{ ok: true, paymentIntentId: 'pi_2', state: 'pending' },
      { ok: true, paymentIntentId: 'pi_2', state: 'declined', failureReason: 'insufficient_funds' }];
    const { fetchImpl } = fakeStore(() => json(answers.shift()));
    const result = await (await connectedDriver(fetchImpl)).collect(leg);
    expect(result).toMatchObject({ outcome: 'declined', failureReason: 'insufficient_funds', amountMinor: null });
  });

  it.each([401, 403, 426])('holds the leg as unknown when collect answers HTTP %i', async (status) => {
    const { calls, fetchImpl } = fakeStore(() => new Response(null, { status }));
    await expect((await connectedDriver(fetchImpl)).collect(leg)).rejects.toBeInstanceOf(PaymentStateUnknownError);
    expect(calls.map((call) => call.path)).toEqual(['/tally/v1/terminal/collect']);
  });

  it('holds the leg as unknown after exhausting store_unavailable collect retries', async () => {
    const { calls, fetchImpl } = fakeStore(() => json({ ok: false, code: 'store_unavailable', retryable: true }));
    await expect((await connectedDriver(fetchImpl)).collect(leg)).rejects.toBeInstanceOf(PaymentStateUnknownError);
    expect(calls.map((call) => call.path)).toEqual(Array(3).fill('/tally/v1/terminal/collect'));
  });

  it.each(['reader_offline', 'stripe_refused'])('a %s refusal declines with no status call', async (code) => {
    const { calls, fetchImpl } = fakeStore(() => json({ ok: false, code }));
    const result = await (await connectedDriver(fetchImpl)).collect(leg);
    expect(result).toMatchObject({ outcome: 'declined', failureReason: code, providerRefs: {} });
    expect(calls.map((call) => call.path)).toEqual(['/tally/v1/terminal/collect']);
  });
});

describe('fetchTerminalReaders', () => {
  it.each([
    ['never answers', () => new Promise<Response>(() => {})],
    ['never finishes the answer', async (_input: RequestInfo | URL, init?: RequestInit) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"readers":['));
        init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
      },
    }))],
  ] as const)('returns null after 30 seconds when the store %s', async (_what, fetchImpl) => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', fetchImpl);
      const answer = vi.fn();
      void fetchTerminalReaders(session).then(answer);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(answer).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(answer).toHaveBeenCalledExactlyOnceWith(null);
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });

  it("reads the store's readers, dropping one with no string id", async () => {
    const { calls, fetchImpl } = fakeStore(() => json({
      readers: [{ id: 'tmr_1', label: 'Front', status: 'online', default: true }, { label: 'No id', status: 'online' },
        { id: 'tmr_2', label: 'Back', status: 'offline', default: false }],
      defaultReader: 'tmr_1', lockToDefault: true,
    }));
    expect(await fetchTerminalReaders(session, fetchImpl)).toEqual({
      readers: [{ id: 'tmr_1', label: 'Front', status: 'online', default: true }, { id: 'tmr_2', label: 'Back', status: 'offline', default: false }],
      defaultReader: 'tmr_1', lockToDefault: true,
    });
    expect(calls[0]).toMatchObject({ method: 'GET', path: '/tally/v1/terminal/readers' });
  });

  it.each([
    ['a 5xx', () => json({}, 500)],
    ['a refusal body', () => json({ ok: false, code: 'store_configuration' })],
    ['a network error', () => { throw new TypeError('Failed to fetch'); }],
  ])('is null on %s', async (_name, answer) => {
    expect(await fetchTerminalReaders(session, fakeStore(answer).fetchImpl)).toBeNull();
  });
});
