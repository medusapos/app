import { saleLogger, type LogEntry } from '@tallyui/pos';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearRecentLogs, installLogSinks, recentLogs } from './logging';
import { errorCountBadge, LOGS_SEEN_PREFIX, markLogsSeen, newErrorCount, readLogsSeen, subscribeLogsSeen } from './logs-seen';

const baseUrl = 'https://store.test';
const cashier = { baseUrl, email: 'a@store.test' };
beforeEach(() => {
  const items = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: vi.fn((key: string) => items.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { items.set(key, value); }),
    removeItem: (key: string) => items.delete(key),
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('newErrorCount counts errors after the stamp, never warnings or info', () => {
  const entry = (level: LogEntry['level'], timestamp: number): LogEntry => ({ level, timestamp, scope: 'sale', message: level });
  expect(newErrorCount([entry('error', 9), entry('error', 10), entry('warn', 11), entry('info', 12), entry('error', 13)], 10)).toBe(1);
});

it('counts an error repeated after the last look once, until the next look', () => {
  const error = { level: 'error', scope: 'sale', message: 'retry', timestamp: 9, lastSeen: 11, count: 3 } as const;
  expect(newErrorCount([error], 10)).toBe(1);
  expect(newErrorCount([error], 11)).toBe(0);
});

it('errorCountBadge reads 99+ past 99', () => {
  expect([99, 100, 0].map(errorCountBadge)).toEqual([99, '99+', 0]);
});

it('readLogsSeen is 0 for a missing or malformed value, or when storage throws', () => {
  expect(readLogsSeen(cashier)).toBe(0);
  for (const invalid of ['bad', 'Infinity']) {
    localStorage.setItem(LOGS_SEEN_PREFIX + baseUrl + '|' + cashier.email, invalid);
    expect(readLogsSeen(cashier)).toBe(0);
  }
  markLogsSeen(cashier, 123);
  expect(readLogsSeen(cashier)).toBe(123);
  vi.mocked(localStorage.getItem).mockImplementation(() => { throw new Error('denied'); });
  expect(readLogsSeen(cashier)).toBe(0);
});

it('two cashiers on the same store have separate stamps', () => {
  const other = { baseUrl, email: 'b@store.test' };
  markLogsSeen(cashier, 123);
  expect(readLogsSeen(other)).toBe(0);
  markLogsSeen(other, 456);
  expect(readLogsSeen(cashier)).toBe(123);
  expect(readLogsSeen(other)).toBe(456);
});

it('the same cashier on two stores has separate stamps', () => {
  const elsewhere = { ...cashier, baseUrl: 'https://other.test' };
  markLogsSeen(cashier, 123);
  markLogsSeen(elsewhere, 456);
  expect(readLogsSeen(cashier)).toBe(123);
  expect(readLogsSeen(elsewhere)).toBe(456);
});

it('reads the old per-store stamp until the cashier opens Logs, and never touches it', () => {
  const other = { baseUrl, email: 'b@store.test' };
  localStorage.setItem(LOGS_SEEN_PREFIX + baseUrl, '50');
  expect([readLogsSeen(cashier), readLogsSeen(other)]).toEqual([50, 50]);
  markLogsSeen(cashier, 70);
  expect([readLogsSeen(cashier), readLogsSeen(other)]).toEqual([70, 50]);
  expect(localStorage.getItem(LOGS_SEEN_PREFIX + baseUrl)).toBe('50');
});

it('markLogsSeen writes the key for the store and cashier', () => {
  markLogsSeen(cashier, 123);
  expect(vi.mocked(localStorage.setItem).mock.calls).toEqual([['medusapos.logs-seen.https://store.test|a@store.test', '123']]);
});

it('markLogsSeen notifies subscribers', () => {
  const offThrowing = subscribeLogsSeen(() => { throw new Error('listener failed'); });
  const listener = vi.fn(() => readLogsSeen(cashier));
  const off = subscribeLogsSeen(listener);
  markLogsSeen(cashier, 123);
  expect(listener).toHaveLastReturnedWith(123);
  vi.mocked(localStorage.setItem).mockImplementation(() => { throw new Error('denied'); });
  markLogsSeen(cashier, 456);
  expect(listener).toHaveBeenCalledTimes(2);
  offThrowing(); off();
  markLogsSeen(cashier, 789);
  expect(listener).toHaveBeenCalledTimes(2);
});

it('the stamp and the count survive a reload', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
  installLogSinks(); clearRecentLogs();
  saleLogger.error('already seen');
  markLogsSeen(cashier);
  clock.mockReturnValue(101);
  saleLogger.error('new error');
  saleLogger.error('another new error');
  expect(newErrorCount(recentLogs(), readLogsSeen(cashier))).toBe(2);
  vi.resetModules();
  const logging = await import('./logging');
  const seen = await import('./logs-seen');
  logging.installLogSinks();
  expect(seen.readLogsSeen(cashier)).toBe(100);
  expect(seen.newErrorCount(logging.recentLogs(), seen.readLogsSeen(cashier))).toBe(2);
});
