// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { createPaymentDriverRegistry, createServerTerminalDriver } from '@tallyui/pos';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectReader, loadCardReader, readerUnchecked, rereadStoreTerminal, resetCardReaderStoreForTests, resolveReader, restartLookupFor, saveCardReader, terminalDriversFor, useCardReaderChoice, useStoreTerminal } from './card-reader';
import { createTerminalClient, type TerminalReaders } from './terminal-client';

vi.mock('./pos-connector', () => ({ authHeaders: (token: string) => ({ authorization: `Bearer ${token}` }) }));

type Reader = TerminalReaders['readers'][number];
const front: Reader = { id: 'tmr_front', label: 'Front counter', status: 'online', default: false };
const back: Reader = { id: 'tmr_back', label: 'Back office', status: 'online', default: true };
const offline = (reader: Reader): Reader => ({ ...reader, status: 'offline' });
const hardware = (readers: Reader[], defaultReader: string | null = null, lockToDefault = false): TerminalReaders =>
  ({ readers, defaultReader, lockToDefault });

describe('restartLookupFor', () => {
  it.each([
    [{ contract: 25, on: true }, true], [{ contract: 26, on: true }, true],
    [{ contract: 24, on: true }, false], [{ contract: 22, on: true }, false],
    [{ contract: null, on: true }, false], [{ contract: 25, on: false }, false], [null, false],
  ] as const)('read %j enables lookup: %s', (read, enabled) => {
    const drivers = createPaymentDriverRegistry();
    const methods = [] as const;
    expect(restartLookupFor(read, drivers, methods)).toEqual(enabled ? { drivers, methods } : undefined);
  });
});

describe('resolveReader (ADR 0027 §3)', () => {
  it("takes the till's saved choice while it is online", () => {
    expect(resolveReader(hardware([front, back], 'tmr_back'), 'tmr_front')).toBe(front);
  });

  it("falls back to the store's defaultReader while online when the choice is offline or unknown", () => {
    expect(resolveReader(hardware([offline(front), back], 'tmr_back'), 'tmr_front')?.id).toBe('tmr_back');
    expect(resolveReader(hardware([front, back], 'tmr_back'), 'tmr_gone')?.id).toBe('tmr_back');
    expect(resolveReader(hardware([front, back], 'tmr_back'), null)?.id).toBe('tmr_back');
  });

  it('falls back to the only reader when the store has exactly one', () => {
    expect(resolveReader(hardware([front]), null)).toBe(front);
    expect(resolveReader(hardware([front], 'tmr_front'), 'tmr_gone')).toBe(front);
  });

  it('resolves none when nothing above applies', () => {
    expect(resolveReader(hardware([front, back]), null)).toBeNull();
    expect(resolveReader(hardware([offline(front), back], 'tmr_front'), 'tmr_front')).toBeNull();
    expect(resolveReader(hardware([]), 'tmr_front')).toBeNull();
  });

  it("with lockToDefault, always the store's defaultReader, ignoring the saved choice", () => {
    expect(resolveReader(hardware([front, back], 'tmr_back', true), 'tmr_front')?.id).toBe('tmr_back');
    expect(resolveReader(hardware([front, offline(back)], 'tmr_back', true), 'tmr_front')?.id).toBe('tmr_back');
    expect(resolveReader(hardware([front, back], null, true), 'tmr_front')).toBeNull();
  });

  it('no reader resolves: driver stays disconnected', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}')) as unknown as typeof fetch;
    const driver = createServerTerminalDriver({ provider: 'stripe', client: createTerminalClient({ baseUrl: 'https://store.example', token: 't' }, fetchImpl) });
    const none = resolveReader(hardware([offline(front), offline(back)]), null);
    expect(none).toBeNull();
    await connectReader(driver, none);
    expect(driver.status$.get()).toEqual({ connection: 'disconnected', reader: null });
    await expect(driver.collect({
      legId: 'leg', amountMinor: 500, currency: 'EUR', method: {} as never, transport: 'network', handoff: null, tipEligibleMinor: null,
    })).rejects.toThrow('No reader connected');
    expect(fetchImpl).not.toHaveBeenCalled();
    // And a reader that does resolve connects it, over the network.
    await connectReader(driver, front);
    expect(driver.status$.get()).toEqual({ connection: 'connected', reader: { id: 'tmr_front', label: 'Front counter', transport: 'network' } });
  });
});

describe('the saved choice', () => {
  afterEach(cleanup);

  it('only notifies another mounted caller when the choice is stored', () => {
    const baseUrl = 'https://store.example';
    let stored = front.id;
    const storage = {
      getItem: vi.fn(() => stored),
      setItem: vi.fn((_key: string, value: string) => { stored = value; }),
      removeItem: vi.fn(),
    };
    const settings = renderHook((available: boolean) => useCardReaderChoice(available ? storage : null, baseUrl), { initialProps: false });
    const till = renderHook(() => useCardReaderChoice(storage, baseUrl));
    storage.getItem.mockClear();
    act(() => { expect(settings.result.current.save(back.id)).toBe(false); });
    expect(storage.getItem).not.toHaveBeenCalled();
    expect(till.result.current.choice).toBe(front.id);

    settings.rerender(true);
    storage.getItem.mockClear();
    storage.setItem.mockImplementationOnce(() => { throw new Error('Storage unavailable'); });
    act(() => { expect(settings.result.current.save(back.id)).toBe(false); });
    expect(storage.getItem).not.toHaveBeenCalled();
    expect(till.result.current.choice).toBe(front.id);

    act(() => { expect(settings.result.current.save(back.id)).toBe(true); });
    expect(till.result.current.choice).toBe(back.id);
  });

  it('is kept per store under medusapos.card-reader.<baseUrl>, and null clears it', () => {
    const map = new Map<string, string>();
    const storage = { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => { map.set(key, value); },
      removeItem: (key: string) => { map.delete(key); } };
    saveCardReader(storage, 'https://a.example', 'tmr_front');
    expect(map.get('medusapos.card-reader.https://a.example')).toBe('tmr_front');
    expect(loadCardReader(storage, 'https://a.example')).toBe('tmr_front');
    expect(loadCardReader(storage, 'https://b.example')).toBeNull();
    saveCardReader(storage, 'https://a.example', null);
    expect(loadCardReader(storage, 'https://a.example')).toBeNull();
  });
});

describe('shared store terminal', () => {
  const session = { baseUrl: 'https://store.example', token: 'first' };
  const terminal = { provider: 'stripe', currency: ['eur'] };
  const info = (pluginContract = 22) => Response.json({ contracts: {}, pluginContract, terminal });
  const key = 'medusapos.store-terminal.' + session.baseUrl;
  const now = Date.UTC(2026, 11, 12);
  const week = 7 * 86400000;
  beforeEach(() => {
    resetCardReaderStoreForTests();
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: vi.fn((k: string) => data.get(k) ?? null),
      setItem: vi.fn((k: string, value: string) => data.set(k, value)) });
    vi.spyOn(Date, 'now').mockReturnValue(now);
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it.each([
    ['reader on, older than a week', terminal, 'EUR', week + 1, true, false],
    ['reader off for this currency', terminal, 'USD', 0, false, false],
    ['off for exactly a week', null, 'EUR', week, false, false],
    ['off for over a week', null, 'EUR', week + 1, false, true],
    ['off, dated in the future', null, 'EUR', -1, false, true],
  ] as const)('uses the remembered answer on first render and after a failed read: %s', async (_case, saved, currency, age, on, unchecked) => {
    const text = JSON.stringify({ contract: 22, terminal: saved, readAt: now - age });
    localStorage.setItem(key, text);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const { result } = renderHook(() => useStoreTerminal(session, currency, null));
    const first = result.current;
    expect(first).toMatchObject({ on, readers: null, rememberedAt: now - age });
    expect(readerUnchecked(first)).toBe(unchecked);
    await act(() => rereadStoreTerminal(session.baseUrl));
    expect(result.current).toBe(first);
    expect(localStorage.getItem(key)).toBe(text);
  });

  it.each([null, 'unreadable', 'null', '{}', '{"contract":"22","terminal":null,"readAt":1}',
    '{"contract":0,"readAt":1}', '{"contract":0,"terminal":null,"readAt":"1"}',
    '{"contract":22,"terminal":{"provider":"stripe","currency":[3]},"readAt":1}'])(
    'reports no reader checked without a usable stored answer (%s) and a failed read', async (text) => {
      if (text !== null) localStorage.setItem(key, text);
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
      const { result } = renderHook(() => useStoreTerminal(session, 'EUR', null));
      expect(result.current).toBeNull();
      await act(() => rereadStoreTerminal(session.baseUrl));
      expect(result.current).toMatchObject({ contract: null, on: false });
      expect(readerUnchecked(result.current)).toBe(true);
      expect(localStorage.getItem(key)).toBe(text);
    });

  it('still uses the live answer when reading and writing storage throw', async () => {
    const unavailable = () => { throw new Error('unavailable'); };
    vi.stubGlobal('localStorage', { getItem: unavailable, setItem: unavailable });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ contracts: {} })));
    const { result } = renderHook(() => useStoreTerminal(session, 'EUR', null));
    expect(readerUnchecked(result.current)).toBe(true);
    await waitFor(() => expect(result.current?.contract).toBe(0));
    expect(readerUnchecked(result.current)).toBe(false);
  });

  it('stores the on answer and its time for this store alone, then replaces it with a live off answer on a cold start', async () => {
    localStorage.setItem(key, JSON.stringify({ contract: 0, terminal: null, readAt: now - week }));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(info()).mockResolvedValueOnce(Response.json(hardware([front])))
      .mockResolvedValueOnce(Response.json({ contracts: {} })).mockRejectedValue(new Error('offline')));
    const till = renderHook(() => useStoreTerminal(session, 'EUR', null));
    await waitFor(() => expect(till.result.current?.on).toBe(true));
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ contract: 22, terminal, readAt: now });
    till.unmount();
    resetCardReaderStoreForTests();
    const cold = renderHook(() => useStoreTerminal({ ...session, token: 'another' }, 'EUR', null));
    expect(cold.result.current).toMatchObject({ on: true, readers: null });
    await waitFor(() => expect(cold.result.current).toMatchObject({ contract: 0, on: false }));
    expect(readerUnchecked(cold.result.current)).toBe(false);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ contract: 0, terminal: null, readAt: now });
    const other = renderHook(() => useStoreTerminal({ ...session, baseUrl: 'https://other.example' }, 'EUR', null));
    expect(other.result.current).toBeNull();
    await act(() => rereadStoreTerminal('https://other.example'));
    expect(readerUnchecked(other.result.current)).toBe(true);
  });

  it.each([['USD', 'EUR'], ['EUR', 'USD']])('uses the live terminal answer after a failed read moving from %s to %s', async (from, to) => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(info());
    if (from === 'EUR') fetchImpl.mockResolvedValueOnce(Response.json(hardware([front])));
    fetchImpl.mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetchImpl);
    const { result, rerender } = renderHook((currency: string) => useStoreTerminal(session, currency, null), { initialProps: from });
    await waitFor(() => expect(result.current).toMatchObject({ contract: 22, on: from === 'EUR' }));
    fetchImpl.mockClear();
    await act(async () => rerender(to));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.current?.on).toBe(true);
    expect(readerUnchecked(result.current)).toBe(false);
    const previous = result.current;
    rerender(to);
    expect(result.current).toBe(previous);
  });

  it('a failed readers re-read keeps the last readers', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(info()).mockResolvedValueOnce(Response.json(hardware([front])))
      .mockResolvedValueOnce(info(23)).mockResolvedValueOnce(new Response(null, { status: 500 })));
    const { driver } = terminalDriversFor(session.baseUrl, () => session.token);
    const disconnect = vi.spyOn(driver, 'disconnect');
    const { result, rerender } = renderHook((choice: string | null) => {
      const read = useStoreTerminal(session, 'EUR', choice);
      useEffect(() => {
        if (read?.on) void connectReader(driver, read.readers && resolveReader(read.readers, choice));
      }, [read, choice]);
      return read;
    }, { initialProps: null as string | null });
    await waitFor(() => expect(driver.status$.get().connection).toBe('connected'));
    const previous = result.current?.readers;
    rerender(front.id);
    await waitFor(() => expect(result.current?.contract).toBe(23));
    expect(result.current?.readers).toBe(previous);
    expect(disconnect).not.toHaveBeenCalled();
  });

  it('a flag-off re-read never turns the flag off once it was on', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(info()).mockResolvedValueOnce(Response.json(hardware([front])))
      .mockResolvedValueOnce(Response.json({ contracts: {}, pluginContract: 22 }))
      .mockResolvedValueOnce(Response.json({ contracts: {}, pluginContract: 22, terminal: { ...terminal, currency: [] } }));
    vi.stubGlobal('fetch', fetchImpl);
    const { result, rerender } = renderHook((choice: string) => useStoreTerminal(session, 'EUR', choice), { initialProps: 'first' });
    await waitFor(() => expect(result.current?.on).toBe(true));
    const previous = result.current;
    for (const choice of [front.id, back.id]) {
      await act(async () => rerender(choice));
      expect(result.current).toBe(previous);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ contract: 22, terminal: { ...terminal, currency: [] }, readAt: now });
  });

  it('two callers for one store share one read; a null-currency caller uses the shared read', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(info()).mockResolvedValueOnce(Response.json(hardware([front])))
      .mockResolvedValueOnce(info()).mockResolvedValueOnce(Response.json(hardware([back])));
    vi.stubGlobal('fetch', fetchImpl);
    const settings = renderHook((currency: string | null) => useStoreTerminal(session, currency, null), { initialProps: null as string | null });
    expect(settings.result.current).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
    const till = renderHook((choice: string | null) => useStoreTerminal(session, 'EUR', choice), { initialProps: null as string | null });
    await waitFor(() => expect(settings.result.current?.readers).toEqual(hardware([front])));
    expect(settings.result.current).toBe(till.result.current);
    await act(async () => settings.rerender('EUR'));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    till.rerender(back.id);
    await waitFor(() => expect(settings.result.current?.readers).toEqual(hardware([back])));
    expect(settings.result.current).toBe(till.result.current);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('a re-read reaches every caller, two at once send one, and the till keeps its driver connected', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(info()).mockResolvedValueOnce(Response.json(hardware([front, offline(back)])))
      .mockResolvedValueOnce(info()).mockResolvedValueOnce(Response.json(hardware([front, back])));
    vi.stubGlobal('fetch', fetchImpl);
    const { driver } = terminalDriversFor(session.baseUrl, () => session.token);
    const connect = vi.spyOn(driver, 'connect');
    // As components/sale-screen.tsx: the driver follows the reader's id and label.
    const till = renderHook(() => {
      const read = useStoreTerminal(session, 'EUR', front.id);
      const reader = read?.readers ? resolveReader(read.readers, front.id) : null;
      useEffect(() => { void connectReader(driver, reader); }, [reader?.id, reader?.label]);
      return read;
    });
    const settings = renderHook(() => useStoreTerminal(session, 'EUR', front.id));
    await act(() => rereadStoreTerminal(session.baseUrl)); // joins the first read, still out
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(till.result.current?.readers).toEqual(hardware([front, offline(back)]));
    await act(async () => { await Promise.all([rereadStoreTerminal(session.baseUrl), rereadStoreTerminal(session.baseUrl)]); });
    expect(fetchImpl.mock.calls.map(([url]) => String(url).split('/tally/v1/')[1])).toEqual(['info', 'terminal/readers', 'info', 'terminal/readers']);
    expect(till.result.current?.readers).toEqual(hardware([front, back]));
    expect(settings.result.current).toBe(till.result.current);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('asks again and shows the new readers after 30 seconds without an answer', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn().mockResolvedValueOnce(info()).mockReturnValueOnce(new Promise(() => {}))
        .mockResolvedValueOnce(info()).mockResolvedValueOnce(Response.json(hardware([back])));
      vi.stubGlobal('fetch', fetchImpl);
      const { result } = renderHook(() => useStoreTerminal(session, 'EUR', null));
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(result.current).toMatchObject({ on: true, readers: null });
      await act(() => rereadStoreTerminal(session.baseUrl));
      expect(fetchImpl.mock.calls.map(([url]) => String(url).split('/tally/v1/')[1])).toEqual(['info', 'terminal/readers', 'info', 'terminal/readers']);
      expect(result.current?.readers).toEqual(hardware([back]));
    } finally { vi.useRealTimers(); }
  });

  it('keeps the previous readers and ignores a late answer', async () => {
    vi.useFakeTimers();
    try {
      let answerLate!: (response: Response) => void;
      vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(info()).mockResolvedValueOnce(Response.json(hardware([front])))
        .mockResolvedValueOnce(info(23)).mockReturnValueOnce(new Promise<Response>((resolve) => { answerLate = resolve; })));
      const { result } = renderHook(() => useStoreTerminal(session, 'EUR', null));
      await act(() => rereadStoreTerminal(session.baseUrl));
      await act(async () => {
        void rereadStoreTerminal(session.baseUrl);
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(result.current).toMatchObject({ contract: 23, readers: hardware([front]) });
      await act(async () => { answerLate(Response.json(hardware([back]))); });
      expect(result.current?.readers).toEqual(hardware([front]));
    } finally { vi.useRealTimers(); }
  });

  it('a failed re-read keeps the last readers and the flag, and can be asked for again', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(info()).mockResolvedValueOnce(Response.json(hardware([front])))
      .mockResolvedValueOnce(info()).mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(info()).mockResolvedValueOnce(Response.json(hardware([back])));
    vi.stubGlobal('fetch', fetchImpl);
    const { result } = renderHook(() => useStoreTerminal(session, 'EUR', null));
    await waitFor(() => expect(result.current?.on).toBe(true));
    for (const calls of [4, 5]) { // the readers request fails, then /info does
      await act(() => rereadStoreTerminal(session.baseUrl));
      expect(fetchImpl).toHaveBeenCalledTimes(calls);
      expect(result.current).toMatchObject({ on: true, readers: hardware([front]) });
    }
    await act(() => rereadStoreTerminal(session.baseUrl));
    expect(result.current?.readers).toEqual(hardware([back]));
  });

  it('a failed re-read of a store without card readers keeps its known contract', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ contracts: {}, pluginContract: 22 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 })));
    const { result } = renderHook(() => useStoreTerminal(session, 'EUR', null));
    await waitFor(() => expect(result.current).toMatchObject({ contract: 22, on: false }));
    await act(() => rereadStoreTerminal(session.baseUrl));
    expect(result.current?.contract).toBe(22);
  });

  it.each([
    ['token', { token: 'second', choice: null }], ['choice', { token: 'first', choice: back.id }],
  ])('drops a re-read that answers after the %s changed', async (_what, next) => {
    let answerLate!: (response: Response) => void;
    const fetchImpl = vi.fn().mockResolvedValueOnce(info()).mockResolvedValueOnce(Response.json(hardware([front])))
      .mockResolvedValueOnce(info()).mockReturnValueOnce(new Promise<Response>((resolve) => { answerLate = resolve; }))
      .mockResolvedValueOnce(info()).mockResolvedValueOnce(Response.json(hardware([back])));
    vi.stubGlobal('fetch', fetchImpl);
    const { result, rerender } = renderHook(({ token, choice }: { token: string; choice: string | null }) =>
      useStoreTerminal({ ...session, token }, 'EUR', choice), { initialProps: { token: 'first', choice: null as string | null } });
    await waitFor(() => expect(result.current?.on).toBe(true));
    const late = rereadStoreTerminal(session.baseUrl);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(4));
    rerender(next);
    await waitFor(() => expect(result.current?.readers).toEqual(hardware([back])));
    vi.mocked(localStorage.setItem).mockClear();
    await act(async () => { answerLate(Response.json(hardware([]))); await late; });
    expect(localStorage.setItem).not.toHaveBeenCalled();
    expect(result.current?.readers).toEqual(hardware([back]));
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });

  it('the registry and driver are one per store across remounts', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({ ok: false, code: 'reader_busy' }));
    vi.stubGlobal('fetch', fetchImpl);
    const first = renderHook(() => terminalDriversFor(session.baseUrl, () => 'old'));
    const { drivers, driver } = first.result.current;
    drivers.register(driver);
    await connectReader(driver, front);
    first.unmount();
    let token = 'new';
    const second = renderHook(() => terminalDriversFor(session.baseUrl, () => token)).result.current;
    expect(second.drivers).toBe(drivers);
    expect(second.driver).toBe(driver);
    expect(second.drivers.get('stripe')).toBe(driver);
    expect(terminalDriversFor('https://other.example', () => '').driver).not.toBe(driver);
    token = 'live';
    await second.driver.collect({ legId: 'leg', amountMinor: 500, currency: 'EUR', method: {} as never,
      transport: 'network', handoff: null, tipEligibleMinor: null });
    expect(fetchImpl).toHaveBeenCalledWith(`${session.baseUrl}/tally/v1/terminal/collect`,
      expect.objectContaining({ headers: expect.objectContaining({ authorization: 'Bearer live' }) }));
  });
});
