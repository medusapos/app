import { createServerTerminalDriver } from '@tallyui/pos';
import { describe, expect, it, vi } from 'vitest';
import { connectReader, loadCardReader, resolveReader, saveCardReader } from './card-reader';
import { createTerminalClient, type TerminalReaders } from './terminal-client';

vi.mock('./pos-connector', () => ({ authHeaders: (token: string) => ({ authorization: `Bearer ${token}` }) }));

type Reader = TerminalReaders['readers'][number];
const front: Reader = { id: 'tmr_front', label: 'Front counter', status: 'online', default: false };
const back: Reader = { id: 'tmr_back', label: 'Back office', status: 'online', default: true };
const offline = (reader: Reader): Reader => ({ ...reader, status: 'offline' });
const hardware = (readers: Reader[], defaultReader: string | null = null, lockToDefault = false): TerminalReaders =>
  ({ readers, defaultReader, lockToDefault });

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
