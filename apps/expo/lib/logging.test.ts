import { posRefundsLogger, printerProfilesLogger, registerFactsLogger, saleLogger, taxLogger, type LogEntry } from '@tallyui/pos';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearRecentLogs, formatLogLine, installLogSinks, RECENT_INFO_LIMIT, RECENT_LOG_LIMIT, RECENT_LOGS_KEY, recentLogs, recentLogSink, subscribeRecentLogs } from './logging';
import { formatBytes, storageUsageBytes } from './storage-usage';

// A web localStorage for the kept log: each test starts with an empty one.
function memoryStorage() {
  const items = new Map<string, string>();
  return {
    getItem: vi.fn((key: string) => items.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { items.set(key, value); }),
    removeItem: vi.fn((key: string) => { items.delete(key); }),
  };
}
let storage: ReturnType<typeof memoryStorage>;

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  storage = memoryStorage();
  vi.stubGlobal('localStorage', storage);
  installLogSinks();
  clearRecentLogs();
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('manager release records', () => {
  const fact = (type: string) => ({ context: { type, reason: 'Checked with the store' } });

  it('keeps each whole warning under a fresh UUID after it ages out of Health', () => {
    const actor = { id: 'manager', name: 'Manager' };
    for (const kind of ['refund', 'payment']) registerFactsLogger.warn('Released', fact(`register.${kind}-released`), { actor });
    const entries = recentLogs();
    const keys = storage.setItem.mock.calls.map(([key]) => key).filter(key => key !== RECENT_LOGS_KEY);
    expect(new Set(keys).size).toBe(2);
    for (const key of keys) expect(key).toMatch(/^medusapos-release\.[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i);
    for (let i = 0; i < 200; i++) registerFactsLogger.warn(`Warning ${i}`);
    expect(recentLogs().some(entry => entry.message === 'Released')).toBe(false);
    expect(keys.map(key => JSON.parse(storage.getItem(key)!))).toStrictEqual(entries);
  });

  it.each(['missing', 'full'])('refuses the release before Health records it when storage is %s', (failure) => {
    if (failure === 'missing') vi.stubGlobal('localStorage', undefined);
    else storage.setItem.mockImplementation(() => { throw new Error('Storage full'); });
    for (const kind of ['refund', 'payment']) {
      expect(() => registerFactsLogger.warn('Release', fact(`register.${kind}-released`))).toThrow();
    }
    expect(recentLogs()).toEqual([]);
    expect(() => registerFactsLogger.warn('Other', fact('register.restart-leg-released'))).not.toThrow();
    expect(() => registerFactsLogger.info('Info', fact('register.payment-released'))).not.toThrow();
    expect(() => saleLogger.warn('Sale', fact('register.payment-released'))).not.toThrow();
  });
});

describe('the recent log ring buffer', () => {
  it('keeps info, warnings and errors from every TallyUI logger in order, and no debug', () => {
    saleLogger.warn('save failed', { a: 1 });
    saleLogger.info('just info');
    saleLogger.debug('just debug');
    taxLogger.error('tax broke');
    expect(recentLogs().map(({ level, message }) => [level, message])).toEqual([
      ['warn', 'save failed'], ['info', 'just info'], ['error', 'tax broke'],
    ]);
  });

  it('keeps the warnings of the printer and refund collections, away from the console', () => {
    printerProfilesLogger.warn('printers waiting');
    posRefundsLogger.warn('refunds waiting');
    expect(recentLogs().map(({ scope, message }) => [scope, message])).toEqual([['printer-profiles', 'printers waiting'], ['pos-refunds', 'refunds waiting']]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('info has its own cap and never pushes a warning out', () => {
    saleLogger.warn('kept warning');
    for (let index = 1; index <= RECENT_INFO_LIMIT + 5; index++) saleLogger.info(`info ${index}`);
    const entries = recentLogs();
    expect(RECENT_INFO_LIMIT).toBe(200);
    expect(entries).toHaveLength(201);
    expect(entries[0]).toMatchObject({ level: 'warn', message: 'kept warning' });
    expect(entries[1]?.message).toBe('info 6');
    expect(entries.at(-1)?.message).toBe('info 205');
  });

  it('warnings and errors never push info out', () => {
    saleLogger.info('kept info');
    for (let index = 1; index <= RECENT_LOG_LIMIT + 1; index++) saleLogger.warn(`warn ${index}`);
    expect(recentLogs()).toHaveLength(201);
    expect(recentLogs()[0]).toMatchObject({ level: 'info', message: 'kept info' });
  });

  it('drops the oldest past the limit; a listener is called per entry until it unsubscribes', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeRecentLogs(listener);
    for (let n = 1; n <= RECENT_LOG_LIMIT + 1; n++) saleLogger.warn(`entry ${n}`);
    expect(RECENT_LOG_LIMIT).toBe(200);
    expect(recentLogs()).toHaveLength(200);
    expect(recentLogs()[0]?.message).toBe('entry 2');
    expect(recentLogs()[199]?.message).toBe('entry 201');
    expect(listener).toHaveBeenCalledTimes(201);
    unsubscribe();
    saleLogger.warn('after');
    expect(listener).toHaveBeenCalledTimes(201);
  });

  it('a listener that throws neither throws out of the logger nor stops the next listener', () => {
    const first = subscribeRecentLogs(() => { throw new Error('boom'); });
    const second = vi.fn();
    const off = subscribeRecentLogs(second);
    expect(() => saleLogger.warn('still logs')).not.toThrow();
    expect(second).toHaveBeenCalledOnce();
    expect(recentLogs().at(-1)?.message).toBe('still logs');
    first(); off();
  });
});

describe('repeated events', () => {
  const sink = recentLogSink();
  const warning: LogEntry = { level: 'warn', scope: 'sale', message: 'retry', timestamp: 0 };

  it('keeps the first timestamp and last sighting of three identical warnings', () => {
    const first = { ...warning, timestamp: 1000, data: { order: { id: 1, total: 10 } } };
    sink.write(first);
    for (const timestamp of [5000, 9000]) sink.write({ ...warning, timestamp, data: { order: { total: 10, id: 1 } } });
    expect(recentLogs()).toEqual([{ ...first, count: 3, lastSeen: 9000 }]);
  });

  it('slides the window and includes exactly 60,000 ms but excludes 60,001 ms', () => {
    for (const timestamp of [0, 50_000, 100_000]) sink.write({ ...warning, timestamp });
    expect(recentLogs()).toEqual([{ ...warning, count: 3, lastSeen: 100_000 }]);
    sink.write({ ...warning, timestamp: 160_001 });
    expect(recentLogs()).toHaveLength(2);
    sink.write({ ...warning, timestamp: 220_001 });
    expect(recentLogs()).toEqual([
      { ...warning, count: 3, lastSeen: 100_000 },
      { ...warning, timestamp: 160_001, count: 2, lastSeen: 220_001 },
    ]);
  });

  const failed = { collection: 'pos_orders', recordId: 'o1', outcome: 'failed', code: 'a' } as const;
  it.each([
    ['level', { level: 'error' }],
    ['scope', { scope: 'tax' }],
    ['message', { message: 'delayed' }],
    ['data', { data: { attempt: 2 } }],
    ['syncRecord.code', { syncRecord: { ...failed, code: 'b' } }],
    ['actor', { actor: { id: 'b' } }],
  ] as const)('keeps a different %s as a new row', (_, change) => {
    const first = { ...warning, data: { attempt: 1 }, syncRecord: failed, actor: { id: 'a' } };
    const second = { ...first, timestamp: 1000, ...change };
    sink.write(first);
    sink.write(second);
    expect(recentLogs()).toEqual([first, second]);
  });

  it('folds in place across an unrelated entry without changing the earlier snapshot', () => {
    sink.write({ ...warning });
    const [original] = recentLogs();
    const other = { ...warning, message: 'unrelated', timestamp: 1000 };
    sink.write(other);
    sink.write({ ...warning, timestamp: 2000 });
    expect(recentLogs()).toEqual([{ ...warning, count: 2, lastSeen: 2000 }, other]);
    expect(original).toEqual(warning);
  });

  it.each(['o1', 'o2'])('only an intervening ok for the same record stops a fold (ok for %s)', recordId => {
    const first = { ...warning, syncRecord: failed };
    const ok: LogEntry = { ...warning, level: 'info', timestamp: 1000, syncRecord: { ...failed, recordId, outcome: 'ok' } };
    const again = { ...first, timestamp: 2000, syncRecord: { ...failed } };
    sink.write(first);
    sink.write(ok);
    sink.write(again);
    expect(recentLogs()).toEqual(recordId === 'o1' ? [first, ok, again] : [{ ...first, count: 2, lastSeen: 2000 }, ok]);
  });

  it('keeps cyclic data twice without throwing', () => {
    const data: Record<string, unknown> = {};
    data.self = data;
    for (const timestamp of [0, 1000]) expect(() => sink.write({ ...warning, data, timestamp })).not.toThrow();
    expect(recentLogs()).toHaveLength(2);
  });
});

describe('the kept log (medusapos.logs)', () => {
  const stored = () => JSON.parse(storage.getItem(RECENT_LOGS_KEY) ?? 'null') as LogEntry[];
  // A reload: a fresh copy of the module (and of TallyUI's loggers) over the same storage.
  async function reload() {
    vi.resetModules();
    const [logging, pos] = await Promise.all([import('./logging'), import('@tallyui/pos')]);
    logging.installLogSinks();
    return { logging, pos };
  }

  it('is one device-wide key under medusapos.', () => {
    expect(RECENT_LOGS_KEY).toBe('medusapos.logs');
  });

  it('stores a fold, notifies listeners and restores only valid counts and last sightings', async () => {
    const sink = recentLogSink();
    const first: LogEntry = { level: 'error', scope: 'sale', message: 'retry', timestamp: 1000 };
    sink.write(first);
    const listener = vi.fn();
    const off = subscribeRecentLogs(listener);
    sink.write({ ...first, timestamp: 2000 });
    off();
    expect(listener).toHaveBeenCalledOnce();
    const folded = { ...first, count: 2, lastSeen: 2000 };
    expect(stored()).toEqual([folded]);
    storage.setItem(RECENT_LOGS_KEY, JSON.stringify([...stored(), { ...first, count: 'x' }, { ...first, lastSeen: null }]));
    const { logging } = await reload();
    expect(logging.recentLogs()).toEqual([folded]);
  });

  it('entries kept by the sink come back after a reload, before the next is logged', async () => {
    saleLogger.warn('kept one', { a: 1 });
    taxLogger.error('kept two');
    expect(stored().map(({ message }) => message)).toEqual(['kept one', 'kept two']);
    const { logging, pos } = await reload();
    expect(logging.recentLogs().map(({ level, scope, message, data }) => ({ level, scope, message, data }))).toEqual([
      { level: 'warn', scope: 'sale', message: 'kept one', data: { a: 1 } },
      { level: 'error', scope: 'tax', message: 'kept two', data: undefined },
    ]);
    pos.saleLogger.warn('after reload');
    expect(logging.recentLogs().map(({ message }) => message)).toEqual(['kept one', 'kept two', 'after reload']);
    expect(stored().map(({ message }) => message)).toEqual(['kept one', 'kept two', 'after reload']);
  });

  it('holds at most 200 entries in storage, oldest dropped first', () => {
    for (let n = 1; n <= RECENT_LOG_LIMIT + 5; n++) saleLogger.warn(`entry ${n}`);
    expect(stored()).toHaveLength(200);
    expect(stored()[0]?.message).toBe('entry 6');
    expect(stored()[199]?.message).toBe('entry 205');
  });

  it('a restore keeps only the newest 200 of an over-long stored list', async () => {
    storage.setItem(RECENT_LOGS_KEY, JSON.stringify(Array.from({ length: 250 }, (_, n) =>
      ({ level: 'warn', scope: 'sale', message: `old ${n + 1}`, timestamp: n }))));
    const { logging } = await reload();
    expect(logging.recentLogs()).toHaveLength(200);
    expect(logging.recentLogs()[0]?.message).toBe('old 51');
  });

  it('a restore keeps the newest 200 of each class and drops debug', async () => {
    const entries = Array.from({ length: 250 }, (_, index) => ['warn', 'info'].map((level) =>
      ({ level, scope: 'sale', message: `old ${level} ${index + 1}`, timestamp: index }))).flat();
    storage.setItem(RECENT_LOGS_KEY, JSON.stringify([...entries, { ...entries[0], level: 'debug' }]));
    const { logging } = await reload();
    expect(logging.recentLogs()).toEqual(entries.slice(2 * 50));
  });

  it('stores data up to 1000 characters as it is, and truncates larger or unserialisable data', () => {
    const fits = { text: 'x'.repeat(980) };
    expect(JSON.stringify(fits).length).toBeLessThanOrEqual(1000);
    saleLogger.warn('fits', fits);
    saleLogger.warn('big', { big: 'y'.repeat(5000) });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    saleLogger.warn('cyclic', cyclic);
    const [first, second, third] = stored();
    expect(first?.data).toEqual(fits);
    const truncated = (second?.data as { truncated: string }).truncated;
    expect(Object.keys(second!.data!)).toEqual(['truncated']);
    expect(truncated).toHaveLength(1000);
    expect(truncated).toBe(JSON.stringify({ big: 'y'.repeat(5000) }).slice(0, 1000));
    expect(third?.data).toEqual({ truncated: '[unserialisable data]' });
    // The in-memory copy keeps the entry as logged.
    expect(recentLogs()[1]?.data).toEqual({ big: 'y'.repeat(5000) });
  });

  it('malformed JSON, a non-array or bad entries never throw, and bad entries are dropped', async () => {
    for (const value of ['{not json', '{"a":1}', '"text"', 'null', '42']) {
      storage.setItem(RECENT_LOGS_KEY, value);
      const { logging } = await reload();
      expect(logging.recentLogs()).toEqual([]);
    }
    const good = { level: 'error', scope: 'outbox', message: 'good', timestamp: 5 };
    storage.setItem(RECENT_LOGS_KEY, JSON.stringify([
      null, 'line', { ...good, timestamp: '5' }, { ...good, level: 'debug' }, { ...good, scope: 3 }, { ...good, message: undefined },
      { level: 'warn', scope: 'sale', message: 'no time' }, good,
    ]));
    const { logging } = await reload();
    expect(logging.recentLogs()).toEqual([good]);
  });

  it('a storage that throws on read starts empty', async () => {
    storage.getItem.mockImplementation(() => { throw new Error('denied'); });
    const { logging } = await reload();
    expect(logging.recentLogs()).toEqual([]);
  });

  it('a setItem that throws does not throw from saleLogger.warn, and the entry stays in memory', () => {
    storage.setItem.mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    expect(() => saleLogger.warn('still logs')).not.toThrow();
    expect(recentLogs().at(-1)?.message).toBe('still logs');
  });

  it('with no localStorage (native) the log stays in memory', async () => {
    vi.stubGlobal('localStorage', undefined);
    expect(() => saleLogger.warn('memory only')).not.toThrow();
    expect(recentLogs().at(-1)?.message).toBe('memory only');
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('clearRecentLogs() removes the key', () => {
    saleLogger.warn('x');
    expect(storage.getItem(RECENT_LOGS_KEY)).not.toBeNull();
    clearRecentLogs();
    expect(storage.getItem(RECENT_LOGS_KEY)).toBeNull();
    expect(recentLogs()).toEqual([]);
  });
});

describe('formatLogLine', () => {
  const entry = (data?: Record<string, unknown>): LogEntry =>
    ({ level: 'warn', scope: 'sale', message: 'save failed', timestamp: Date.UTC(2026, 10, 26, 9, 30), data });

  it('with data and without', () => {
    expect(formatLogLine(entry({ a: 1 }))).toBe('2026-11-26T09:30:00.000Z WARN [sale] save failed {"a":1}');
    expect(formatLogLine(entry())).toBe('2026-11-26T09:30:00.000Z WARN [sale] save failed');
    expect(formatLogLine(entry({}))).toBe('2026-11-26T09:30:00.000Z WARN [sale] save failed');
  });

  it('appends a repeat count after any data only above one', () => {
    const head = '2026-11-26T09:30:00.000Z WARN [sale] save failed';
    expect(formatLogLine({ ...entry(), count: 1 })).toBe(head);
    expect(formatLogLine({ ...entry(), count: 2 })).toBe(head + ' (×2)');
    expect(formatLogLine({ ...entry({ a: 1 }), count: 3 })).toBe(head + ' {"a":1} (×3)');
  });

  it('gives the last time after a repeat count, and none for an event that happened once', () => {
    const head = '2026-11-26T09:30:00.000Z WARN [sale] save failed';
    const lastSeen = Date.UTC(2026, 11, 29, 14, 5, 9);
    expect(formatLogLine({ ...entry(), count: 3, lastSeen })).toBe(head + ' (×3, last 2026-12-29T14:05:09.000Z)');
    expect(formatLogLine({ ...entry({ a: 1 }), count: 3, lastSeen })).toBe(head + ' {"a":1} (×3, last 2026-12-29T14:05:09.000Z)');
    expect(formatLogLine({ ...entry(), count: 1, lastSeen })).toBe(head);
    expect(formatLogLine({ ...entry(), lastSeen })).toBe(head);
  });

  it('cyclic data is unserialisable, and long data is cut to 1000 characters', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(formatLogLine(entry(cyclic))).toBe('2026-11-26T09:30:00.000Z WARN [sale] save failed [unserialisable data]');
    const head = '2026-11-26T09:30:00.000Z WARN [sale] save failed ';
    const line = formatLogLine(entry({ big: 'x'.repeat(5000) }));
    expect(line.startsWith(`${head}{"big":"xxx`)).toBe(true);
    expect(line.length).toBe(head.length + 1000);
  });
});

describe('storage usage', () => {
  it('formats bytes', () => {
    expect(formatBytes(null)).toBe('Unknown');
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(25165824)).toBe('24 MB');
    expect(formatBytes(3 * 1024 ** 3)).toBe('3.0 GB');
  });

  it('reads navigator.storage.estimate, and gives null when it is missing, throws or has no usage', async () => {
    vi.stubGlobal('navigator', {});
    expect(await storageUsageBytes()).toBeNull();
    vi.stubGlobal('navigator', { storage: { estimate: async () => { throw new Error('no'); } } });
    expect(await storageUsageBytes()).toBeNull();
    vi.stubGlobal('navigator', { storage: { estimate: async () => ({}) } });
    expect(await storageUsageBytes()).toBeNull();
    vi.stubGlobal('navigator', { storage: { estimate: async () => ({ usage: 25165824 }) } });
    expect(formatBytes(await storageUsageBytes())).toBe('24 MB');
  });
});
