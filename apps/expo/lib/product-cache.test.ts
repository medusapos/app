import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';

import { Platform } from 'react-native';

vi.mock('./web-storage', async (importOriginal) => {
  const webStorageStub = { name: 'web-storage-stub' };
  return {
    ...(await importOriginal<typeof import('./web-storage')>()),
    webStorageAvailable: vi.fn(() => false), getWebStorage: vi.fn(() => webStorageStub),
    usingMemoryStorageForTests: vi.fn(() => true),
  };
});

import { webStorageAvailable, getWebStorage, UnsupportedStorageError, usingMemoryStorageForTests } from './web-storage';
import {
  clearProductCache, closeProductCaches, deleteLegacyProductCache, isUnauthorizedError, legacyDexieName,
  openProductCache, pricedCacheName, productCacheName, productCacheStorage, recordProductCache, registerOpenCache, sweepProductCaches,
} from './product-cache';

afterEach(() => {
  vi.mocked(webStorageAvailable).mockReturnValue(false);
  vi.mocked(usingMemoryStorageForTests).mockReturnValue(true);
});

describe('productCacheStorage', () => {
  it('uses memory storage on native', () => {
    const original = Platform.OS;
    Platform.OS = 'ios';
    vi.mocked(usingMemoryStorageForTests).mockReturnValue(false);
    try {
      expect(productCacheStorage().name).toBe(getRxStorageMemory().name);
    } finally { Platform.OS = original; }
  });
  it('throws UnsupportedStorageError on web without SQLite-wasm support and without the test override', () => {
    expect(Platform.OS).toBe('web');
    vi.mocked(usingMemoryStorageForTests).mockReturnValue(false);
    expect(() => productCacheStorage()).toThrow(UnsupportedStorageError);
    expect(() => productCacheStorage()).toThrow('This browser can\'t store sales safely (no OPFS worker storage). Use a current Chrome, Edge, Safari or Firefox over HTTPS.');
  });
  it('uses memory storage on web without support only under the test override (jsdom tests)', () => {
    expect(productCacheStorage().name).toBe(getRxStorageMemory().name);
  });
  it('uses the web SQLite storage when available', () => {
    vi.mocked(webStorageAvailable).mockReturnValue(true);
    expect(productCacheStorage()).toBe(getWebStorage());
  });
});

describe('productCacheName', () => {
  it('encodes the exact URL into an RxDB name', () => {
    expect(productCacheName('medusa', 'http://localhost:9000'))
      .toBe('medusapos_sqlite_medusa_http_3a__2f__2f_localhost_3a_9000');
  });
  it('keeps punctuation, case, underscores and UTF-16 code units distinct', () => {
    const urls = ['https://shop-a.example.com', 'https://shop.a.example.com',
      'https://Shop.example.com', 'https://shop.example.com',
      'https://shop_2d_a.example.com', 'https://shop.example.com/😀'];
    const names = urls.map((url) => productCacheName('medusa', url));
    expect(new Set(names).size).toBe(urls.length);
    for (const name of names) expect(name).toMatch(/^[a-z][_$a-z0-9\-]*$/);
    expect(names[2]).toContain('_53_');
    expect(names[5]).toContain('_d83d__de00_');
  });
});

describe('pricedCacheName', () => {
  const context = { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' };
  const base = productCacheName('medusa', 'http://localhost:9000');
  const name = (pricingContext?: Record<string, string>) => pricedCacheName('medusa', 'http://localhost:9000', pricingContext);
  it('is the backend\'s name plus 8 hex of the context\'s region and key, stable across calls', () => {
    expect(name(context)).toMatch(new RegExp(`^${base}_[0-9a-f]{8}$`));
    expect(name(context)).toBe(name({ ...context }));
    expect(name(context)).toBe(name({ ...context, currency_code: 'usd' }));
    expect(name()).toBe(`${base}_${name().slice(-8)}`);
  });
  it('changes with region_id or publishable_key, and no context (\'none\') differs from any context', () => {
    const names = [name(context), name({ ...context, region_id: 'reg_de' }), name({ ...context, publishable_key: 'pk_2' }),
      name(), name({}), name({ region_id: 'none' })];
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('sweepProductCaches and the recorded name', () => {
  const record = (baseUrl: string) => localStorage.getItem(`medusapos.product-cache.${baseUrl}`);
  const collections = { products: { schema: {
    title: 'cache test', version: 0, primaryKey: 'id', type: 'object',
    properties: { id: { type: 'string', maxLength: 100 } }, required: ['id'],
  } } };
  async function cacheWithDoc(name: string) {
    const db = await createRxDatabase({ name, storage: productCacheStorage(), multiInstance: false });
    await db.addCollections(collections);
    await db.products.insert({ id: 'priced-in-old-context' });
    return db;
  }
  async function docCount(name: string) {
    const db = await createRxDatabase({ name, storage: productCacheStorage(), multiInstance: false });
    try {
      await db.addCollections(collections);
      return (await db.products.find().exec()).length;
    } finally { await db.remove(); }
  }
  beforeEach(() => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); },
      removeItem: (key: string) => { data.delete(key); },
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('removes the previously recorded, closed cache, then records the new name', async () => {
    const baseUrl = 'https://sweep.test';
    const previous = pricedCacheName('medusa', baseUrl, { region_id: 'reg_eu', publishable_key: 'pk_1' });
    const next = pricedCacheName('medusa', baseUrl, { region_id: 'reg_de', publishable_key: 'pk_1' });
    await (await cacheWithDoc(previous)).close();
    localStorage.setItem(`medusapos.product-cache.${baseUrl}`, previous);
    await sweepProductCaches('medusa', baseUrl, next);
    expect(record(baseUrl)).toBe(next);
    expect(await docCount(previous)).toBe(0);
  });

  it('with nothing recorded (an upgrade), removes the unsuffixed cache from before priced replication', async () => {
    const baseUrl = 'https://upgrade.test';
    const next = pricedCacheName('medusa', baseUrl, { region_id: 'reg_eu', publishable_key: 'pk_1' });
    await (await cacheWithDoc(productCacheName('medusa', baseUrl))).close();
    await sweepProductCaches('medusa', baseUrl, next);
    expect(record(baseUrl)).toBe(next);
    expect(await docCount(productCacheName('medusa', baseUrl))).toBe(0);
  });

  it('keeps the recorded cache when it is the same name or still open', async () => {
    const baseUrl = 'https://sweep-open.test';
    const previous = pricedCacheName('medusa', baseUrl);
    const db = await cacheWithDoc(previous);
    const close = registerOpenCache(previous, db);
    localStorage.setItem(`medusapos.product-cache.${baseUrl}`, previous);
    await sweepProductCaches('medusa', baseUrl, previous);
    await sweepProductCaches('medusa', baseUrl, pricedCacheName('medusa', baseUrl, { region_id: 'reg_eu' }));
    expect((await db.products.find().exec()).length).toBe(1);
    // Still recorded, so a later sweep or sign-out removes it once it has closed.
    expect(record(baseUrl)).toBe([pricedCacheName('medusa', baseUrl, { region_id: 'reg_eu' }), previous].join('\n'));
    await close();
    expect(await docCount(previous)).toBe(1);
  });

  it('never throws', async () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } });
    await expect(sweepProductCaches('medusa', 'https://denied.test', 'medusapos_sqlite_x_00000000')).resolves.toBeUndefined();
  });

  it('sign-out removes the recorded current cache, open or closed, and clears the record', async () => {
    for (const open of [true, false]) {
      const baseUrl = `https://sign-out-${open}.test`;
      const current = pricedCacheName('medusa', baseUrl, { region_id: 'reg_de', publishable_key: 'pk_1' });
      const db = await cacheWithDoc(current);
      const close = open ? registerOpenCache(current, db) : async () => {};
      if (!open) await db.close();
      localStorage.setItem(`medusapos.product-cache.${baseUrl}`, current);
      try { await clearProductCache('medusa', baseUrl); } finally { await close(); }
      expect(record(baseUrl)).toBeNull();
      expect(await docCount(current)).toBe(0);
    }
  });

  it('after the region switched twice before any sync completed, a successful sync leaves only the current cache', async () => {
    const baseUrl = 'https://switch-twice.test';
    const [eu, de, fr] = ['reg_eu', 'reg_de', 'reg_fr'].map((region_id) => pricedCacheName('medusa', baseUrl, { region_id, publishable_key: 'pk_1' }));
    const legacy = productCacheName('medusa', baseUrl);
    await (await cacheWithDoc(legacy)).close();
    // Each context records its cache as it opens; eu and de close before their first sync completes.
    for (const name of [eu, de]) {
      recordProductCache(baseUrl, name);
      await (await cacheWithDoc(name)).close();
    }
    recordProductCache(baseUrl, fr);
    const current = await cacheWithDoc(fr);
    const close = registerOpenCache(fr, current);
    try {
      expect(record(baseUrl)).toBe([eu, de, fr].join('\n'));
      await sweepProductCaches('medusa', baseUrl, fr);
      expect(record(baseUrl)).toBe(fr);
      expect((await current.products.find().exec()).length).toBe(1);
    } finally { await close(); }
    for (const name of [legacy, eu, de]) expect(await docCount(name)).toBe(0);
    expect(await docCount(fr)).toBe(1);
  });

  it('sign-out mid-sync removes the newest cache too, not only the last synced one', async () => {
    const baseUrl = 'https://sign-out-mid-sync.test';
    const [eu, de] = ['reg_eu', 'reg_de'].map((region_id) => pricedCacheName('medusa', baseUrl, { region_id, publishable_key: 'pk_1' }));
    recordProductCache(baseUrl, eu);
    const synced = await cacheWithDoc(eu);
    const closeSynced = registerOpenCache(eu, synced);
    await sweepProductCaches('medusa', baseUrl, eu);
    // The region changes: de opens and records itself; its first sync has not finished at sign-out.
    recordProductCache(baseUrl, de);
    const newest = await cacheWithDoc(de);
    const closeNewest = registerOpenCache(de, newest);
    await closeSynced();
    expect(record(baseUrl)).toBe([eu, de].join('\n'));
    try { await clearProductCache('medusa', baseUrl); } finally { await closeNewest(); }
    expect(record(baseUrl)).toBeNull();
    expect(await docCount(eu)).toBe(0);
    expect(await docCount(de)).toBe(0);
  });
});

describe('a removal holds the name\'s turn (#732)', () => {
  const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  const collections = { products: { schema: {
    title: 'cache test', version: 0, primaryKey: 'id', type: 'object',
    properties: { id: { type: 'string', maxLength: 100 } }, required: ['id'],
  } } };
  async function cacheWithDoc(name: string) {
    const db = await createRxDatabase({ name, storage: productCacheStorage(), multiInstance: false });
    await db.addCollections(collections);
    await db.products.insert({ id: 'priced-in-old-context' });
    return db;
  }
  beforeEach(() => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); },
      removeItem: (key: string) => { data.delete(key); },
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  async function startSignOut(baseUrl: string) {
    const name = pricedCacheName('medusa', baseUrl, { region_id: 'reg_eu' });
    recordProductCache(baseUrl, name);
    let finish!: () => void;
    let fail!: (error: Error) => void;
    const db = {
      remove: () => new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; }),
      close: async () => {},
    };
    const first = await openProductCache(name, async () => db);
    const clearing = clearProductCache('medusa', baseUrl);
    await first.close();
    return { name, clearing, finish, fail };
  }

  it("sign-out's removal holds a same-name open until it settles", async () => {
    const { name, clearing, finish } = await startSignOut('https://held-removal.test');
    const openNext = vi.fn(async () => ({ close: async () => {}, remove: async () => {} }));
    const queued = openProductCache(name, openNext);
    await flush();
    expect(openNext).not.toHaveBeenCalled();
    finish();
    await clearing;
    await flush();
    expect(openNext).toHaveBeenCalledOnce();
    await (await queued).close();
  });

  it('a failed sign-out removal still releases the next open', async () => {
    const { name, clearing, fail } = await startSignOut('https://failed-removal.test');
    const openNext = vi.fn(async () => ({ close: async () => {}, remove: async () => {} }));
    const queued = openProductCache(name, openNext);
    await flush();
    expect(openNext).not.toHaveBeenCalled();
    fail(new Error('remove failed'));
    await clearing;
    await flush();
    expect(openNext).toHaveBeenCalledOnce();
    await (await queued).close();
  });

  it("sign-out's removal does not hold an open of another name", async () => {
    const baseUrl = 'https://unrelated-removal.test';
    const { clearing, finish } = await startSignOut(baseUrl);
    const other = pricedCacheName('medusa', baseUrl, { region_id: 'reg_de' });
    recordProductCache(baseUrl, other);
    const openNext = vi.fn(async () => ({ close: async () => {}, remove: async () => {} }));
    const opened = openProductCache(other, openNext);
    expect(openNext).toHaveBeenCalledOnce();
    finish();
    await clearing;
    await (await opened).close();
  });

  it("the sweep's removal holds a same-name open until it settles", async () => {
    const baseUrl = 'https://held-sweep.test';
    const old = pricedCacheName('medusa', baseUrl, { region_id: 'reg_eu' });
    const current = pricedCacheName('medusa', baseUrl, { region_id: 'reg_de' });
    recordProductCache(baseUrl, old);
    recordProductCache(baseUrl, current);
    await (await cacheWithDoc(old)).close();
    const sweeping = sweepProductCaches('medusa', baseUrl, current);
    const openNext = vi.fn(async () => ({ close: async () => {}, remove: async () => {} }));
    const queued = openProductCache(old, openNext);
    await flush();
    expect(openNext).not.toHaveBeenCalled();
    await sweeping;
    await flush();
    expect(openNext).toHaveBeenCalledOnce();
    await (await queued).close();
  });
});

describe('legacyDexieName', () => {
  it('uses the pre-SQLite prefix with the same injective encoding', () => {
    expect(legacyDexieName('medusa', 'http://localhost:9000'))
      .toBe('medusapos_medusa_http_3a__2f__2f_localhost_3a_9000');
    expect(legacyDexieName('medusa', 'http://localhost:9000'))
      .not.toBe(productCacheName('medusa', 'http://localhost:9000'));
  });
});

describe('deleteLegacyProductCache', () => {
  function fakeIndexedDb(names: string[]) {
    const deleteDatabase = vi.fn((name: string) => {
      const request = {} as IDBOpenDBRequest;
      queueMicrotask(() => request.onsuccess?.({} as Event));
      return request;
    });
    vi.stubGlobal('indexedDB', {
      databases: vi.fn().mockResolvedValue(names.map((name) => ({ name, version: 1 }))),
      deleteDatabase,
    });
    return deleteDatabase;
  }

  afterEach(() => { vi.unstubAllGlobals(); });

  it('deletes only the databases matching this backend\'s legacy prefix', async () => {
    const legacy = legacyDexieName('medusa', 'https://legacy-delete.test');
    const other = legacyDexieName('medusa', 'https://other-backend.test');
    const deleteDatabase = fakeIndexedDb([
      `rxdb-dexie-${legacy}--0--pos_products`,
      `rxdb-dexie-${legacy}--internal`,
      `rxdb-dexie-${other}--0--pos_products`,
      'unrelated-database',
    ]);
    await deleteLegacyProductCache('medusa', 'https://legacy-delete.test');
    expect(deleteDatabase).toHaveBeenCalledTimes(2);
    expect(deleteDatabase).toHaveBeenCalledWith(`rxdb-dexie-${legacy}--0--pos_products`);
    expect(deleteDatabase).toHaveBeenCalledWith(`rxdb-dexie-${legacy}--internal`);
  });

  it('never throws: no indexedDB.databases, and a rejecting one', async () => {
    vi.stubGlobal('indexedDB', undefined);
    await expect(deleteLegacyProductCache('medusa', 'https://no-idb.test')).resolves.toBeUndefined();

    vi.stubGlobal('indexedDB', { databases: vi.fn().mockRejectedValue(new Error('boom')) });
    await expect(deleteLegacyProductCache('medusa', 'https://rejects.test')).resolves.toBeUndefined();
  });
});

describe('isUnauthorizedError', () => {
  it.each([
    new Error('Medusa API error: 401'),
    { parameters: { errors: [new Error('Medusa API error: 401')] } },
    { message: 'RxDB replication error', parameters: { errors: [{ message: 'Medusa API error: 401' }] } },
  ])('recognizes a backend 401: %j', (error) => {
    expect(isUnauthorizedError(error)).toBe(true);
  });
  it.each([new Error('Medusa API error: 500'), new TypeError('offline'),
    { parameters: { errors: [{ message: 'Medusa API error: 500' }] } },
    null, undefined, 401, 'Medusa API error: 401', {}, { parameters: { errors: [] } },
    { parameters: { errors: [null] } }, new Error('Medusa API error: 4010'),
  ])('ignores other failures: %j', (error) => {
    expect(isUnauthorizedError(error)).toBe(false);
  });
});

describe('clearProductCache', () => {
  it('removes a registered open cache', async () => {
    const db = { remove: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined) };
    const unregister = registerOpenCache(productCacheName('medusa', 'https://open.test'), db);
    try {
      await clearProductCache('medusa', 'https://open.test');
      expect(db.remove).toHaveBeenCalledOnce();
    } finally { await unregister(); }
  });
  it('unregisters a cache and tolerates an absent cache', async () => {
    const db = { remove: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
    const unregister = registerOpenCache(productCacheName('medusa', 'https://absent.test'), db);
    await unregister();
    await expect(clearProductCache('medusa', 'https://absent.test')).resolves.toBeUndefined();
    expect(db.remove).not.toHaveBeenCalled();
  });
  it('does not throw when removal fails', async () => {
    const db = { remove: vi.fn().mockRejectedValue(new Error('removal failed')), close: vi.fn().mockResolvedValue(undefined) };
    const unregister = registerOpenCache(productCacheName('medusa', 'https://failure.test'), db);
    try {
      await expect(clearProductCache('medusa', 'https://failure.test')).resolves.toBeUndefined();
    } finally { await unregister(); }
  });
  it.each([true, false])('removes actual RxDB data (open: %s)', async (open) => {
    const baseUrl = `https://data-${open}.test`;
    const options = { name: productCacheName('medusa', baseUrl), storage: productCacheStorage(), multiInstance: false };
    const collections = { products: { schema: {
      title: 'cache test', version: 0, primaryKey: 'id', type: 'object',
      properties: { id: { type: 'string', maxLength: 100 } }, required: ['id'],
    } } };
    const db = await createRxDatabase(options);
    await db.addCollections(collections);
    await db.products.insert({ id: 'product-from-old-session' });
    const unregister = open ? registerOpenCache(options.name, db) : async () => {};
    if (!open) await db.close();
    try { await clearProductCache('medusa', baseUrl); } finally { await unregister(); }
    const reopened = await createRxDatabase(options);
    try {
      await reopened.addCollections(collections);
      expect(await reopened.products.find().exec()).toEqual([]);
    } finally { await reopened.remove(); }
  });
});

describe('registerOpenCache once-close', () => {
  it('unregisters and closes once, returning the same promise on every call', async () => {
    let resolveClose!: () => void;
    const db = {
      remove: vi.fn(),
      close: vi.fn(() => new Promise<void>((resolve) => { resolveClose = resolve; })),
    };
    const name = productCacheName('medusa', 'https://once.test');
    const close = registerOpenCache(name, db);
    const first = close();
    const second = close();
    expect(second).toBe(first);
    expect(db.close).toHaveBeenCalledOnce();
    resolveClose();
    await expect(first).resolves.toBeUndefined();
    await clearProductCache('medusa', 'https://once.test');
    expect(db.remove).not.toHaveBeenCalled();
  });
});

describe('closeProductCaches', () => {
  it('closes every registered cache through the once-close', async () => {
    const first = { remove: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
    const second = { remove: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
    registerOpenCache(productCacheName('medusa', 'https://close-a.test'), first);
    registerOpenCache(productCacheName('medusa', 'https://close-b.test'), second);
    await closeProductCaches();
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.close).toHaveBeenCalledOnce();
  });

  it('awaits a close already started by the returned function, without closing again', async () => {
    let resolveClose!: () => void;
    const db = { remove: vi.fn(), close: vi.fn(() => new Promise<void>((resolve) => { resolveClose = resolve; })) };
    const close = registerOpenCache(productCacheName('medusa', 'https://in-flight.test'), db);
    const started = close();
    const all = closeProductCaches();
    let settled = false;
    void all.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    resolveClose();
    await all;
    await started;
    expect(settled).toBe(true);
    expect(db.close).toHaveBeenCalledOnce();
  });

  it('leaves the returned function usable afterwards, without closing again', async () => {
    const db = { remove: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
    const close = registerOpenCache(productCacheName('medusa', 'https://after-close.test'), db);
    await closeProductCaches();
    await expect(close()).resolves.toBeUndefined();
    expect(db.close).toHaveBeenCalledOnce();
  });

  it('waits for an openProductCache open still in flight, then closes it once', async () => {
    let resolveOpen!: () => void;
    const db = { remove: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
    const open = vi.fn(() => new Promise<typeof db>((resolve) => { resolveOpen = () => resolve(db); }));
    const opened = openProductCache(productCacheName('medusa', 'https://opening.test'), open);

    const all = closeProductCaches();
    let settled = false;
    void all.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(db.close).not.toHaveBeenCalled();

    resolveOpen();
    await all;
    expect(settled).toBe(true);
    expect(db.close).toHaveBeenCalledOnce();

    const { close } = await opened;
    await expect(close()).resolves.toBeUndefined();
    expect(db.close).toHaveBeenCalledOnce();
  });

  it('does not reject or hang closeProductCaches when an in-flight open fails', async () => {
    const open = vi.fn().mockRejectedValue(new Error('open failed'));
    const opened = openProductCache(productCacheName('medusa', 'https://open-fails.test'), open);
    opened.catch(() => {});
    await expect(closeProductCaches()).resolves.toBeUndefined();
    await expect(opened).rejects.toThrow('open failed');
  });
});

describe('openProductCache same-name serialisation', () => {
  const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  const fakeDb = () => {
    let finishClose!: () => void;
    const db = { remove: vi.fn(), close: vi.fn(() => new Promise<void>((resolve) => { finishClose = resolve; })) };
    return { db, finishClose: () => finishClose() };
  };

  it('does not open a second cache of the same name until the first has finished closing', async () => {
    const name = pricedCacheName('medusa', 'https://same-name.test', { region_id: 'reg_eu' });
    const first = fakeDb();
    const second = fakeDb();
    const openFirst = vi.fn(async () => first.db);
    const openSecond = vi.fn(async () => second.db);
    const opened = openProductCache(name, openFirst);
    expect(openFirst).toHaveBeenCalledOnce();
    const queued = openProductCache(name, openSecond);
    await flush();
    expect(openSecond).not.toHaveBeenCalled();

    const closing = (await opened).close();
    await flush();
    expect(openSecond).not.toHaveBeenCalled(); // closing, not closed: the name is not free yet
    first.finishClose();
    await closing;
    await flush();
    expect(openSecond).toHaveBeenCalledOnce();
    const { db, close } = await queued;
    expect(db).toBe(second.db);
    const done = close();
    second.finishClose();
    await done;
  });

  it('does not hold an open of another name', async () => {
    const held = fakeDb();
    const opened = openProductCache(pricedCacheName('medusa', 'https://held.test'), async () => held.db);
    const other = vi.fn(async () => fakeDb().db);
    void openProductCache(pricedCacheName('medusa', 'https://free.test'), other);
    expect(other).toHaveBeenCalledOnce();
    const done = (await opened).close();
    held.finishClose();
    await done;
  });

  it('releases the next open at once when the first open fails', async () => {
    const name = pricedCacheName('medusa', 'https://first-fails.test');
    const failed = openProductCache(name, vi.fn().mockRejectedValue(new Error('DB8')));
    failed.catch(() => {});
    const next = fakeDb();
    const openNext = vi.fn(async () => next.db);
    const queued = openProductCache(name, openNext);
    await expect(failed).rejects.toThrow('DB8');
    await flush();
    expect(openNext).toHaveBeenCalledOnce();
    const done = (await queued).close();
    next.finishClose();
    await done;
  });

  describe('bounded by 5 s', () => {
    // Fake timers only here: RxDB's own close uses setTimeout, and these caches are fakes.
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('opens after 5 s, not before, when the previous close never settles, and passes the open error on', async () => {
      const name = pricedCacheName('medusa', 'https://hung-close.test');
      const hung = fakeDb();
      void (await openProductCache(name, async () => hung.db)).close();
      const openNext = vi.fn().mockRejectedValue(new Error('DB8'));
      const queued = openProductCache(name, openNext);
      queued.catch(() => {});
      await vi.advanceTimersByTimeAsync(4_999);
      expect(openNext).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(openNext).toHaveBeenCalledOnce();
      await expect(queued).rejects.toThrow('DB8');
      hung.finishClose(); // let closeProductCaches in later tests settle
    });

    it('releases the next open at once when the previous close rejects', async () => {
      const name = pricedCacheName('medusa', 'https://close-rejects.test');
      const db = { remove: vi.fn(), close: vi.fn().mockRejectedValue(new Error('close failed')) };
      const closing = (await openProductCache(name, async () => db)).close();
      const next = fakeDb();
      const openNext = vi.fn(async () => next.db);
      const queued = openProductCache(name, openNext);
      await expect(closing).rejects.toThrow('close failed');
      await flush();
      expect(openNext).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0); // the 5 s timer was cleared
      const done = (await queued).close();
      next.finishClose();
      await done;
    });

    it('runs three queued same-name opens in order, each only after the previous close', async () => {
      const name = pricedCacheName('medusa', 'https://three-queued.test');
      const caches = [fakeDb(), fakeDb(), fakeDb()];
      const opens = caches.map((cache) => vi.fn(async () => cache.db));
      const opened = opens.map((open) => openProductCache(name, open));
      const calls = () => opens.map((open) => open.mock.calls.length);
      await flush();
      expect(calls()).toEqual([1, 0, 0]);
      for (const i of [0, 1]) {
        const closing = (await opened[i]).close();
        await flush();
        expect(opens[i + 1]).not.toHaveBeenCalled();
        caches[i].finishClose();
        await closing;
        await flush();
        expect(calls()).toEqual(i === 0 ? [1, 1, 0] : [1, 1, 1]);
      }
      const done = (await opened[2]).close();
      caches[2].finishClose();
      await done;
    });
  });
});
