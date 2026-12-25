import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { PaymentMethodDescriptor } from '@tallyui/core';
import { createPaymentDriverRegistry, createServerTerminalDriver, type PaymentDriver, type PaymentDriverRegistry } from '@tallyui/pos';
import { FIND_PLUGIN_CONTRACT, readPluginTerminal, terminalOn, type PluginTerminal } from './plugin-contract';
import { defaultStorage, type Session, type SessionStorage } from './session';
import { createTerminalClient, fetchTerminalReaders, type TerminalReaders } from './terminal-client';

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
  { choice: string | null; save: (readerId: string | null) => boolean } {
  const [choice, setChoice] = useState(() => loadCardReader(storage, baseUrl));
  useEffect(() => {
    const reload = () => setChoice(loadCardReader(storage, baseUrl));
    reload(); listeners.add(reload);
    return () => { listeners.delete(reload); };
  }, [storage, baseUrl]);
  const save = useCallback((readerId: string | null) => {
    if (!storage) return false;
    try { saveCardReader(storage, baseUrl, readerId); }
    catch { return false; }
    listeners.forEach((listener) => listener());
    return true;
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
export type StoreTerminalRead = { contract: number | null; terminal: PluginTerminal | null; on: boolean; readers: TerminalReaders | null; rememberedAt?: number };

const ANSWER_PREFIX = 'medusapos.store-terminal.';
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
export const READER_UNCHECKED = 'This till does not know whether the store takes cards on a reader, so no reader was checked.';

function rememberedTerminal(baseUrl: string, currency: string | null): StoreTerminalRead | null {
  if (currency === null) return null;
  try {
    const text = defaultStorage()?.getItem(ANSWER_PREFIX + baseUrl);
    if (!text) return null;
    const { contract, terminal, readAt } = JSON.parse(text);
    if (!Number.isSafeInteger(contract) || !Number.isFinite(readAt)) return null;
    if (terminal !== null && (typeof terminal?.provider !== 'string' || !Array.isArray(terminal.currency)
      || !terminal.currency.every((code: unknown) => typeof code === 'string'))) return null;
    return { contract, terminal, on: terminalOn({ contract, terminal, currency }), readers: null, rememberedAt: readAt };
  } catch { return null; }
}

export function readerUnchecked(read: StoreTerminalRead | null): boolean {
  if (read?.contract == null) return true;
  if (read.on || read.rememberedAt === undefined) return false;
  const age = Date.now() - read.rememberedAt;
  return age < 0 || age > WEEK_MS;
}

/** An older store's 404 is never “not found”, so enabling lookup there would keep Release from opening. */
export function restartLookupFor(read: Pick<StoreTerminalRead, 'contract' | 'on'> | null, drivers: PaymentDriverRegistry,
  methods: readonly PaymentMethodDescriptor[]) {
  return read?.on && typeof read.contract === 'number' && read.contract >= FIND_PLUGIN_CONTRACT ? { drivers, methods } : undefined;
}

const reads = new Map<string, StoreTerminalRead>();
/** What a store's read was last made for, and its read while one is out. */
type ActiveRead = { token: string; currency: string; choice: string | null; users: number; reading: Promise<void> | null };
const activeReads = new Map<string, ActiveRead>();
const readListeners = new Set<() => void>();
function subscribeRead(listener: () => void) {
  readListeners.add(listener);
  return () => { readListeners.delete(listener); };
}

type TerminalDrivers = { drivers: PaymentDriverRegistry; driver: PaymentDriver };
const storeDrivers = new Map<string, TerminalDrivers & { source: { getToken: () => string } }>();
export function terminalDriversFor(baseUrl: string, getToken: () => string): TerminalDrivers {
  let entry = storeDrivers.get(baseUrl);
  if (!entry) {
    const source = { getToken };
    const client = createTerminalClient({ baseUrl, get token() { return source.getToken(); } });
    entry = { source, drivers: createPaymentDriverRegistry(), driver: createServerTerminalDriver({ provider: 'stripe', client }) };
    storeDrivers.set(baseUrl, entry);
  } else entry.source.getToken = getToken;
  return entry;
}

export function resetCardReaderStoreForTests() {
  reads.clear(); activeReads.clear(); storeDrivers.clear();
}

// One read at a time per request: asking while it is out joins it.
function readStore(baseUrl: string, request: ActiveRead): Promise<void> {
  const session = { baseUrl, token: request.token };
  return request.reading ??= readPluginTerminal(session).then(async ({ contract, terminal }) => {
    const readAt = Date.now();
    const on = terminalOn({ contract, terminal, currency: request.currency });
    const readers = on ? await fetchTerminalReaders(session) : null;
    const prev = reads.get(baseUrl);
    if (activeReads.get(baseUrl) !== request) return;
    if (contract !== null) {
      try { defaultStorage()?.setItem(ANSWER_PREFIX + baseUrl, JSON.stringify({ contract, terminal, readAt })); }
      catch { /* The live answer still applies. */ }
    }
    if ((prev && contract === null) || (prev?.on && !on)) return;
    reads.set(baseUrl, { contract, terminal, on, readers: on ? readers ?? prev?.readers ?? null : null });
    readListeners.forEach((listener) => listener());
  }).finally(() => { request.reading = null; });
}

/**
 * Reads the store's terminal again for the session, currency and choice it was last read for. Joins a read that is still
 * out, and sends nothing when no mounted caller holds one. Resolves once the read has answered, whether it failed or not.
 */
export async function rereadStoreTerminal(baseUrl: string): Promise<void> {
  const request = activeReads.get(baseUrl);
  if (request) await readStore(baseUrl, request);
}

/**
 * Reads /info's terminal flag and, only with the flag on, the store's readers: once per store and session, and again when
 * this till's choice changes or it is asked for. Until an answer, use the stored answer for this currency. The till and Settings › Card readers both read it,
 * so they never disagree on the flag.
 */
export function useStoreTerminal(session: Pick<Session, 'baseUrl' | 'token'>, currency: string | null, choice: string | null):
  StoreTerminalRead | null {
  const { baseUrl, token } = session;
  const snapshot = () => reads.get(baseUrl) ?? null;
  const read = useSyncExternalStore(subscribeRead, snapshot, snapshot);
  const remembered = useMemo(() => rememberedTerminal(baseUrl, currency), [baseUrl, currency]);
  useEffect(() => {
    if (currency === null) return;
    const active = activeReads.get(baseUrl);
    const request = active?.token === token && active.currency === currency && active.choice === choice
      ? active : { token, currency, choice, users: 0, reading: null };
    activeReads.set(baseUrl, request);
    if (++request.users === 1) void readStore(baseUrl, request);
    return () => { if (--request.users === 0 && activeReads.get(baseUrl) === request) activeReads.delete(baseUrl); };
  }, [baseUrl, token, currency, choice]);
  return useMemo(() => {
    if (read?.contract == null) return remembered ?? read;
    if (!read.on && currency !== null && terminalOn({ contract: read.contract, terminal: read.terminal, currency })) return { ...read, on: true };
    return read;
  }, [read, remembered, currency]);
}
