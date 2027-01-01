// @vitest-environment jsdom
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useOrderOutbox, type UseOrderOutboxResult } from '@tallyui/pos';
import { OutboxProvider, useOutboxContext, useSessionOutbox } from '../lib/outbox-context';
import type { Session } from '../lib/session';

// A stand-in for TallyUI's outbox, whose `savesInFlight` (#163) each test sets.
vi.mock('@tallyui/pos', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tallyui/pos')>(), useOrderOutbox: vi.fn(),
}));
const setSavesHold = vi.fn();
const reportNoPosAccess = vi.fn();
vi.mock('../lib/session-context', () => ({ useSession: () => ({ session: null, setSavesHold, reportNoPosAccess }) }));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('useSessionOutbox order.create version', () => {
  const session: Session = { baseUrl: 'https://store.test', email: 'test@example.com', token: 'token',
    capabilities: { orderCreate: 4 } };
  beforeEach(() => vi.mocked(useOrderOutbox).mockReturnValue({ orders: null } as UseOrderOutboxResult));

  it('passes getMaxOrderCreateVersion, which reads the current session\'s orderCreate capability (#147)', () => {
    const view = renderHook(({ session }) => useSessionOutbox(session, 'register-1'),
      { initialProps: { session: session as Session | null } });
    const getMaxOrderCreateVersion = vi.mocked(useOrderOutbox).mock.calls[0][0].getMaxOrderCreateVersion!;
    expect(getMaxOrderCreateVersion()).toBe(4);
    view.rerender({ session: { ...session, capabilities: { ...session.capabilities, orderCreate: 3 } } });
    expect(getMaxOrderCreateVersion()).toBe(3);
    view.rerender({ session: null });
    expect(getMaxOrderCreateVersion()).toBeUndefined();
  });

  it('keeps getMaxOrderCreateVersion present on every call, so the outbox never needs a reopen (#147)', () => {
    vi.mocked(useOrderOutbox).mockClear();
    const view = renderHook(({ session }) => useSessionOutbox(session, 'register-1'),
      { initialProps: { session: session as Session | null } });
    view.rerender({ session: null });
    expect(vi.mocked(useOrderOutbox).mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const [options] of vi.mocked(useOrderOutbox).mock.calls) {
      expect(options.getMaxOrderCreateVersion).toBeTypeOf('function');
    }
  });
});

describe('useSessionOutbox payment outcomes', () => {
  const session: Session = { baseUrl: 'https://store.test', email: 'test@example.com', token: 'token-1',
    capabilities: { orderCreate: 4, paymentOutcomes: 1 } };
  const payments = [{ orderId: 'order_1', clientOrderId: 'client-order', clientPaymentId: 'client-payment' }];
  const outcome = { clientOrderId: 'client-order', clientPaymentId: 'client-payment', state: 'captured' };
  // Cleared here too: Vitest calls the mock that the `beforeEach` above returns, as its cleanup.
  beforeEach(() => { vi.mocked(useOrderOutbox).mockReset().mockReturnValue({ orders: null } as UseOrderOutboxResult); });
  const mount = (initial: Session | null) => {
    const view = renderHook(({ session }) => useSessionOutbox(session, 'register-1'), { initialProps: { session: initial } });
    return { set: (next: Session | null) => view.rerender({ session: next }),
      ask: vi.mocked(useOrderOutbox).mock.calls[0][0].paymentOutcomes! };
  };

  it('asks this store through the connector, with the token of the moment', async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ payments: [outcome] })));
    vi.stubGlobal('fetch', fetch);
    const { ask, set } = mount(session);
    const run = ask(session.baseUrl)!;
    await expect(run(payments)).resolves.toEqual([outcome]);
    expect(fetch.mock.calls[0][0]).toBe('https://store.test/tally/v1/payment-outcomes');
    expect(new Headers(fetch.mock.calls[0][1].headers).get('authorization')).toBe('Bearer token-1');
    // A refreshed token, without a new store: the function already handed out uses it too.
    set({ ...session, token: 'token-2' });
    await run(payments);
    expect(new Headers(fetch.mock.calls[1][1].headers).get('authorization')).toBe('Bearer token-2');
  });

  it('offers nothing without the capability, for another store or signed out', () => {
    const { ask, set } = mount({ ...session, capabilities: { orderCreate: 4 } });
    expect(ask(session.baseUrl)).toBeUndefined();
    set(session);
    expect(ask(session.baseUrl)).toBeTypeOf('function');
    expect(ask('https://other.test')).toBeUndefined();
    set(null);
    expect(ask(session.baseUrl)).toBeUndefined();
  });
});

describe('OutboxProvider back online', () => {
  it('asks how undecided card payments ended once the till is back online, and only then', async () => {
    const ask = vi.fn(async () => {});
    // A new outbox object, with a new function, on every render.
    vi.mocked(useOrderOutbox).mockImplementation(() => ({ orders: null, state: { pending: 0, sending: false }, savesInFlight: 0,
      // Its own promise: Vitest handles the rejection of the one a mock returns.
      askPaymentOutcomes: async () => { await ask(); } }) as unknown as UseOrderOutboxResult);
    const tree = () => <OutboxProvider>{null}</OutboxProvider>;
    const go = (event: 'online' | 'offline') => act(async () => { window.dispatchEvent(new Event(event)); });
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(tree()); });
    await act(async () => { view.rerender(tree()); });
    expect(ask).not.toHaveBeenCalled();
    await go('offline');
    expect(ask).not.toHaveBeenCalled();
    // A failed ask must not become an unhandled rejection, which fails the run.
    ask.mockRejectedValueOnce(new Error('no answer'));
    await go('online');
    expect(ask).toHaveBeenCalledTimes(1);
    await act(async () => { view.rerender(tree()); });
    await go('online');
    expect(ask).toHaveBeenCalledTimes(1);
    await go('offline');
    await go('online');
    expect(ask).toHaveBeenCalledTimes(2);
  });
});

// The #85 re-review: TallyUI counts the saves in flight, and OutboxProvider holds the session's sign-out on them.
describe('OutboxProvider savesInFlight', () => {
  it('passes TallyUI\'s outbox through and holds sign-out while a save is in flight; its unmount releases without running', async () => {
    let outbox!: UseOrderOutboxResult;
    const next = (savesInFlight: number) => {
      outbox = { orders: null, state: { pending: 0, sending: false }, recent: [], record: vi.fn(),
        isStored: vi.fn(), flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), savesInFlight, stuckCommandIds: [] };
    };
    vi.mocked(useOrderOutbox).mockImplementation(() => outbox);
    let seen!: UseOrderOutboxResult;
    function Probe() { seen = useOutboxContext(); return null; }
    const tree = () => <OutboxProvider><Probe /></OutboxProvider>;
    next(0);
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(tree()); });
    expect(seen).toBe(outbox);
    expect(setSavesHold.mock.calls).toEqual([[false]]);

    next(1);
    await act(async () => { view.rerender(tree()); });
    expect(seen).toBe(outbox);
    expect(seen.savesInFlight).toBe(1);
    expect(setSavesHold.mock.lastCall).toEqual([true]);
    // A second save in flight changes nothing: the hold is on the count being above 0.
    next(2);
    await act(async () => { view.rerender(tree()); });
    expect(setSavesHold).toHaveBeenCalledTimes(2);

    next(0);
    await act(async () => { view.rerender(tree()); });
    expect(setSavesHold.mock.lastCall).toEqual([false]);
    next(1);
    await act(async () => { view.rerender(tree()); });
    expect(setSavesHold.mock.lastCall).toEqual([true]);

    // A park or #80's prompt unmounts it: released, but a pending sign-out isn't run under LiveTabGate's close.
    setSavesHold.mockClear();
    view.unmount();
    expect(setSavesHold.mock.calls).toEqual([[false, false]]);
  });
});

describe('OutboxProvider POS access', () => {
  it('reports a 403 refusal but not other or absent refusals', async () => {
    let outbox: UseOrderOutboxResult = { orders: null, state: { pending: 0, sending: false }, recent: [],
      record: vi.fn(), isStored: vi.fn(), flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), savesInFlight: 0, stuckCommandIds: [] };
    vi.mocked(useOrderOutbox).mockImplementation(() => outbox);
    const tree = () => <OutboxProvider>{null}</OutboxProvider>;
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(tree()); });
    expect(reportNoPosAccess).not.toHaveBeenCalled();

    outbox = { ...outbox, state: { pending: 0, sending: false, refused: { status: 422, reason: 'invalid' } } };
    await act(async () => { view.rerender(tree()); });
    expect(reportNoPosAccess).not.toHaveBeenCalled();

    outbox = { ...outbox, state: { pending: 0, sending: false, refused: { status: 403, reason: 'forbidden' } } };
    await act(async () => { view.rerender(tree()); });
    expect(reportNoPosAccess).toHaveBeenCalledTimes(1);
  });
});
