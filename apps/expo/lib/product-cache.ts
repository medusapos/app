import { removeRxDatabase, type RxStorage } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { Platform } from 'react-native';
import { ConnectorUnauthorizedError } from '@tallyui/core';
import { defaultStorage } from './session';
import { getWebStorage, UnsupportedStorageError, usingMemoryStorageForTests, webStorageAvailable } from './web-storage';

type CachedDb = { remove(): Promise<unknown>; close(): Promise<unknown> };

const openCaches = new Map<string, CachedDb>();
const listeners = new Set<() => void>();
export function onOpenCachesChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
// The once-close functions `registerOpenCache` returns, kept so `closeProductCaches`
// can call the very same once-close instead of starting a second `db.close()`.
const closers = new Map<string, () => Promise<void>>();
// Close promises already started (by the function `registerOpenCache` returns, or by
// `closeProductCaches` itself), kept until they settle so a close started by one is
// still awaited by the other even after its cache is gone from `openCaches`.
const pendingCloses = new Set<Promise<void>>();
// Opens from `openProductCache` still in flight: resolves to the registered
// `{ close }`, or `undefined` if the open failed (which counts as closed).
const pendingOpens = new Set<Promise<{ close: () => Promise<void> } | undefined>>();
// Per cache name, the latest open or removal turn.
const turns = new Map<string, Promise<void>>();

// A same-name open must wait for both the removal and the turn that the removal took over.
function takeRemovalTurn(name: string): () => void {
  const previous = turns.get(name);
  let release!: () => void;
  const removed = new Promise<void>((resolve) => { release = resolve; });
  const turn = Promise.allSettled([previous, removed]).then(() => {
    if (turns.get(name) === turn) turns.delete(name);
  });
  turns.set(name, turn);
  return release;
}

/**
 * Persistent storage on web (ADR-061's SQLite-wasm); memory on native. Web without SQLite-wasm
 * support throws `UnsupportedStorageError` rather than keep sales only in memory (unless a test
 * run called `useMemoryStorageForTests()`).
 */
export function productCacheStorage(): RxStorage<any, any> {
  if (webStorageAvailable()) return getWebStorage();
  if (Platform.OS !== 'web' || usingMemoryStorageForTests()) return getRxStorageMemory();
  throw new UnsupportedStorageError();
}

function encodeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/[^a-z0-9]/g, (c) => `_${c.charCodeAt(0).toString(16)}_`);
}

/** Names one backend using an injective encoding of its exact UTF-16 base URL. */
export function productCacheName(connectorId: string, baseUrl: string): string {
  return `medusapos_sqlite_${connectorId}_${encodeBaseUrl(baseUrl)}`;
}

export function openProductCacheFor(connectorId: string, baseUrl: string): CachedDb | undefined {
  const prefix = `${productCacheName(connectorId, baseUrl)}_`;
  return [...openCaches].reverse().find(([name]) => name.startsWith(prefix) && /^[0-9a-f]{8}$/.test(name.slice(prefix.length)))?.[1];
}

// 32-bit FNV-1a as 8 hex digits: stable and synchronous.
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * The product cache for one backend and pricing context: a context change, or the upgrade from
 * unpriced documents (no context), is a cold resync under a new name (TallyUI's drop-and-resync rule).
 */
export function pricedCacheName(connectorId: string, baseUrl: string, pricingContext?: Record<string, string>): string {
  const key = pricingContext ? `${pricingContext.region_id ?? ''}\n${pricingContext.publishable_key ?? ''}` : 'none';
  return `${productCacheName(connectorId, baseUrl)}_${fnv1a(key)}`;
}

// Every product cache name opened for a store, newline-separated (cache names have none; a single
// name is the record from before this list), so a sweep and sign-out also find a cache whose
// first sync never finished (the region switched again, or sign-out mid-sync).
const recordKey = (baseUrl: string) => `medusapos.product-cache.${baseUrl}`;
const recorded = (baseUrl: string) => defaultStorage()?.getItem(recordKey(baseUrl))?.split('\n').filter(Boolean) ?? [];

/** Records `name` for the store before it opens, so a sweep or sign-out finds it. Never throws. */
export function recordProductCache(baseUrl: string, name: string): void {
  try {
    const names = recorded(baseUrl);
    if (!names.includes(name)) defaultStorage()?.setItem(recordKey(baseUrl), [...names, name].join('\n'));
  } catch { /* Web storage may be unavailable. */ }
}

/**
 * After the first successful sync under `name`: removes every other cache of the store (every
 * recorded name, and the unsuffixed cache from before priced replication) that is not open, and
 * keeps the rest recorded for a later sweep or sign-out. Never throws.
 */
export async function sweepProductCaches(connectorId: string, baseUrl: string, name: string): Promise<void> {
  let names: string[] = [];
  try { names = recorded(baseUrl); } catch { /* Web storage may be unavailable. */ }
  const removed = new Set<string>();
  for (const other of new Set([...names, productCacheName(connectorId, baseUrl)])) {
    if (other === name || openCaches.has(other)) continue;
    const release = takeRemovalTurn(other);
    try {
      await closers.get(other)?.(); // closed already, but the close may still be settling
      await removeRxDatabase(other, productCacheStorage());
      removed.add(other);
    } catch { /* Cache cleanup must never throw. */ }
    finally { release(); }
  }
  try { // Re-read, so a cache recorded during the sweep stays recorded.
    const kept = recorded(baseUrl).filter((other) => other !== name && !removed.has(other));
    defaultStorage()?.setItem(recordKey(baseUrl), [name, ...kept].join('\n'));
  } catch { /* Web storage may be unavailable. */ }
}

/**
 * The pre-SQLite Dexie name for the same backend (same injective encoding,
 * the old prefix): the source for the one-time order carry-over, and what
 * `deleteLegacyProductCache` clears.
 */
export function legacyDexieName(connectorId: string, baseUrl: string): string {
  return `medusapos_${connectorId}_${encodeBaseUrl(baseUrl)}`;
}

/**
 * Deletes every IndexedDB database RxDB's Dexie storage created for the
 * pre-SQLite product cache of one backend. Never throws.
 */
export async function deleteLegacyProductCache(connectorId: string, baseUrl: string): Promise<void> {
  try {
    const databases = await globalThis.indexedDB?.databases?.();
    if (!databases) return;
    const prefix = `rxdb-dexie-${legacyDexieName(connectorId, baseUrl)}--`;
    const names = databases.map((d) => d.name).filter((name): name is string => !!name?.startsWith(prefix));
    await Promise.all(names.map((name) => new Promise<void>((resolve) => {
      const request = globalThis.indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    })));
  } catch { /* Legacy cache cleanup must never throw. */ }
}

function startClose(name: string, db: CachedDb): Promise<void> {
  if (openCaches.get(name) === db && openCaches.delete(name)) listeners.forEach((listener) => listener());
  const closing = Promise.resolve(db.close()).then(() => undefined);
  pendingCloses.add(closing);
  void closing.finally(() => pendingCloses.delete(closing)).catch(() => {}); // the caller sees the rejection
  return closing;
}

/**
 * Registers an open cache so sign-out can remove it, and returns a once-only
 * close: every call unregisters and closes the database, and every call
 * returns the same promise.
 */
export function registerOpenCache(name: string, db: CachedDb): () => Promise<void> {
  openCaches.set(name, db);
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= startClose(name, db));
  closers.set(name, close);
  listeners.forEach((listener) => listener());
  return close;
}

// Long enough for a normal RxDB close; short enough that a hung close surfaces as the old open error (DB8) and Retry.
const SAME_NAME_OPEN_WAIT_MS = 5_000;

/** Settles when the previous same-name turn settles or `SAME_NAME_OPEN_WAIT_MS` passes, whichever comes first. */
function waitForTurn(previous: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => { timer = setTimeout(resolve, SAME_NAME_OPEN_WAIT_MS); });
  return Promise.race([previous, bound]).finally(() => clearTimeout(timer));
}

/**
 * Opens a cache, tracked while in flight so `closeProductCaches` can wait
 * for it, and registers the result through the same once-close as `registerOpenCache`.
 * `remove` removes the whole database instead (Clear and Refresh); like the close, it holds the name's turn until it
 * settles, and a later close returns the same removal.
 */
export function openProductCache<T extends CachedDb>(
  name: string, open: () => Promise<T>,
): Promise<{ db: T; close: () => Promise<void>; remove: () => Promise<void> }> {
  // RxDB throws DB8 when a database of this name is still open (its name is freed only when close() completes), so a
  // same-name open (the Sale taking the cache over from the Products area) waits for every earlier one to close or fail.
  const previous = turns.get(name);
  const started = previous ? waitForTurn(previous).then(() => open()) : open();
  let release!: () => void;
  const turn = new Promise<void>((resolve) => { release = resolve; });
  turns.set(name, turn);
  void turn.then(() => { if (turns.get(name) === turn) turns.delete(name); });
  const opened = started.then((db) => {
    const once = registerOpenCache(name, db);
    let removing: Promise<void> | undefined;
    const close = () => {
      const closing = removing ?? once();
      void closing.then(release, release);
      return closing;
    };
    const remove = () => {
      if (!removing) {
        if (openCaches.get(name) === db && openCaches.delete(name)) listeners.forEach((listener) => listener());
        removing = Promise.resolve(db.remove()).then(() => undefined);
        const settled = removing;
        pendingCloses.add(settled);
        void settled.finally(() => pendingCloses.delete(settled)).catch(() => {}); // the caller sees the rejection
      }
      return close();
    };
    closers.set(name, close);
    return { db, close, remove };
  });
  void opened.catch(() => release());
  const tracked = opened.catch(() => undefined);
  pendingOpens.add(tracked);
  void tracked.finally(() => pendingOpens.delete(tracked));
  return opened;
}

/**
 * Closes every registered cache through that same once-close, awaits closes
 * already started that have not finished, and waits for every open still in
 * flight before closing what it opened the same way.
 */
export async function closeProductCaches(): Promise<void> {
  for (const close of closers.values()) close();
  const opens = Array.from(pendingOpens);
  await Promise.all(pendingCloses);
  const opened = (await Promise.all(opens)).filter((o) => o !== undefined);
  await Promise.all(opened.map((o) => o.close()));
}

/**
 * Removes every product cache of the store, open or closed (every recorded name, and the
 * unsuffixed cache from before priced replication), and the record, without throwing.
 */
export async function clearProductCache(connectorId: string, baseUrl: string): Promise<void> {
  let names: string[] = [];
  try {
    names = recorded(baseUrl);
    defaultStorage()?.removeItem(recordKey(baseUrl));
  } catch { /* Web storage may be unavailable. */ }
  const removals = Array.from(new Set([...names, productCacheName(connectorId, baseUrl)]),
    (name) => ({ name, release: takeRemovalTurn(name) }));
  for (const { name, release } of removals) {
    try {
      const db = openCaches.get(name);
      if (db) await db.remove();
      else await removeRxDatabase(name, productCacheStorage());
    } catch { /* Cache cleanup must not prevent sign-out. */ }
    finally { release(); }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Recognizes a connector 401 by its code, directly or as the plain JSON RxDB's replication
 * wrapper keeps (`errorToPlainJson`: name, message and code, not the prototype).
 */
function isUnauthorized(error: unknown): boolean {
  if (!isRecord(error)) return false;
  if (error instanceof ConnectorUnauthorizedError || error.name === 'ConnectorUnauthorizedError') {
    return error.code === 'unauthorized';
  }
  return error.message === 'Medusa API error: 401';
}

/** Recognizes Medusa's HTTP 401 error, including RxDB's replication wrapper. */
export function isUnauthorizedError(error: unknown): boolean {
  if (isUnauthorized(error)) return true;
  const parameters = isRecord(error) ? error.parameters : undefined;
  return isRecord(parameters) && Array.isArray(parameters.errors) && isUnauthorized(parameters.errors[0]);
}
