import { useCallback, useEffect, useState } from 'react';
import type { PaymentDriver } from '@tallyui/pos';
import { readPluginTerminal, terminalOn, type PluginTerminal } from './plugin-contract';
import type { Session, SessionStorage } from './session';
import { fetchTerminalReaders, type TerminalReaders } from './terminal-client';

const PREFIX = 'medusapos.card-reader.';

/** The store reader this till takes card on at `baseUrl` (a reader id), or `null` when the cashier picked none. */
export function loadCardReader(storage: SessionStorage | null, baseUrl: string): string | null {
  try {
    return storage?.getItem(PREFIX + baseUrl)?.trim() || null;
  } catch { return null; }
}

/** `null` clears the choice (back to the store's default). */
export function saveCardReader(storage: SessionStorage | null, baseUrl: string, readerId: string | null): void {
  if (readerId) storage?.setItem(PREFIX + baseUrl, readerId);
  else storage?.removeItem(PREFIX + baseUrl);
}

// As till-name.ts: a save in Settings notifies the till, which connects its driver to the new reader.
const listeners = new Set<() => void>();

/** This till's reader choice, live: a `save` from any mounted caller updates every other one. */
export function useCardReaderChoice(storage: SessionStorage | null, baseUrl: string):
  { choice: string | null; save: (readerId: string | null) => void } {
  const [choice, setChoice] = useState(() => loadCardReader(storage, baseUrl));
  useEffect(() => {
    const reload = () => setChoice(loadCardReader(storage, baseUrl));
    reload(); listeners.add(reload);
    return () => { listeners.delete(reload); };
  }, [storage, baseUrl]);
  const save = useCallback((readerId: string | null) => {
    saveCardReader(storage, baseUrl, readerId); listeners.forEach((listener) => listener());
  }, [storage, baseUrl]);
  return { choice, save };
}

/**
 * The reader this till collects on (ADR 0027 §3, as v2): the till's own choice while it is online, then the store's
 * `defaultReader` while online, then the only reader when the store has just one; else none. A store that sets
 * `lockToDefault` always gets its `defaultReader`, and the till's choice is ignored.
 */
export function resolveReader(hardware: TerminalReaders, choice: string | null): TerminalReaders['readers'][number] | null {
  const byId = (id: string | null) => (id === null ? undefined : hardware.readers.find((reader) => reader.id === id));
  if (hardware.lockToDefault) return byId(hardware.defaultReader) ?? null;
  const online = (id: string | null) => {
    const reader = byId(id);
    return reader?.status === 'online' ? reader : undefined;
  };
  return online(choice) ?? online(hardware.defaultReader) ?? (hardware.readers.length === 1 ? hardware.readers[0] : null);
}

/** Points TallyUI's server driver at the resolved reader, or leaves it with none: a Send then fails before any collect. */
export async function connectReader(driver: Pick<PaymentDriver, 'connect' | 'disconnect'>,
  reader: TerminalReaders['readers'][number] | null): Promise<void> {
  if (reader) await driver.connect?.({ id: reader.id, label: reader.label, transport: 'network' }, null);
  else await driver.disconnect?.();
}

/** One read of the store's terminal: the flag's inputs, whether the flag is on, and the readers (null when not read or failed). */
export type StoreTerminalRead = { contract: number | null; terminal: PluginTerminal | null; on: boolean; readers: TerminalReaders | null };

/**
 * Reads /info's terminal flag and, only with the flag on, the store's readers: once per store and session, and again when
 * this till's reader choice changes. `null` until the first read answers. The till and Settings › Card readers both read it,
 * so they never disagree on the flag.
 */
export function useStoreTerminal(session: Pick<Session, 'baseUrl' | 'token'>, currency: string | null, choice: string | null):
  StoreTerminalRead | null {
  const [read, setRead] = useState<StoreTerminalRead | null>(null);
  useEffect(() => {
    let mounted = true;
    void readPluginTerminal(session).then(async ({ contract, terminal }) => {
      const on = currency !== null && terminalOn({ contract, terminal, currency });
      const readers = on ? await fetchTerminalReaders(session) : null;
      // An inconclusive re-read (offline, a timeout) keeps the last answer, so a held card leg never loses its method mid-sale.
      if (mounted) setRead((previous) => (contract === null && previous ? previous : { contract, terminal, on, readers }));
    });
    return () => { mounted = false; };
  }, [session.baseUrl, session.token, currency, choice]);
  return read;
}
