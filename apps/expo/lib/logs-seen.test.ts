import { saleLogger, type LogEntry } from '@tallyui/pos';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearRecentLogs, installLogSinks, recentLogs } from './logging';
import { errorCountBadge, LOGS_SEEN_PREFIX, markLogsSeen, newErrorCount, readLogsSeen, subscribeLogsSeen } from './logs-seen';

const baseUrl = 'https://store.test';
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

it('errorCountBadge reads 99+ past 99', () => {
  expect([99, 100, 0].map(errorCountBadge)).toEqual([99, '99+', 0]);
});

it('readLogsSeen is 0 for a missing or malformed value, and each store base URL has its own key', () => {
  expect(readLogsSeen(baseUrl)).toBe(0);
  for (const invalid of ['bad', 'Infinity']) {
    localStorage.setItem(LOGS_SEEN_PREFIX + baseUrl, invalid);
    expect(readLogsSeen(baseUrl)).toBe(0);
  }
  markLogsSeen(baseUrl, 123);
  markLogsSeen('https://other.test', 456);
  expect(localStorage.getItem('medusapos.logs-seen.' + baseUrl)).toBe('123');
  expect(readLogsSeen('https://other.test')).toBe(456);
  expect(readLogsSeen(baseUrl)).toBe(123);
  vi.mocked(localStorage.getItem).mockImplementation(() => { throw new Error('denied'); });
  expect(readLogsSeen(baseUrl)).toBe(0);
});

it('markLogsSeen notifies subscribers', () => {
  const offThrowing = subscribeLogsSeen(() => { throw new Error('listener failed'); });
  const listener = vi.fn(() => readLogsSeen(baseUrl));
  const off = subscribeLogsSeen(listener);
  markLogsSeen(baseUrl, 123);
  expect(listener).toHaveLastReturnedWith(123);
  vi.mocked(localStorage.setItem).mockImplementation(() => { throw new Error('denied'); });
  markLogsSeen(baseUrl, 456);
  expect(listener).toHaveBeenCalledTimes(2);
  offThrowing(); off();
  markLogsSeen(baseUrl, 789);
  expect(listener).toHaveBeenCalledTimes(2);
});

it('the stamp and the count survive a reload', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
  installLogSinks(); clearRecentLogs();
  saleLogger.error('already seen');
  markLogsSeen(baseUrl);
  clock.mockReturnValue(101);
  saleLogger.error('new error');
  saleLogger.error('another new error');
  expect(newErrorCount(recentLogs(), readLogsSeen(baseUrl))).toBe(2);
  vi.resetModules();
  const logging = await import('./logging');
  const seen = await import('./logs-seen');
  logging.installLogSinks();
  expect(seen.readLogsSeen(baseUrl)).toBe(100);
  expect(seen.newErrorCount(logging.recentLogs(), seen.readLogsSeen(baseUrl))).toBe(2);
});
