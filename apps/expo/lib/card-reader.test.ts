// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { createPaymentDriverRegistry, createServerTerminalDriver } from '@tallyui/pos';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectReader, loadCardReader, resetCardReaderStoreForTests, resolveReader, restartLookupFor, saveCardReader, terminalDriversFor, useCardReaderChoice, useStoreTerminal } from './card-reader';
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
  beforeEach(resetCardReaderStoreForTests);
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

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
