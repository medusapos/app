import type { LogEntry } from '@tallyui/pos';
import { describe, expect, it } from 'vitest';
import { filterLogs, logCounts, logStatus, logTime } from './health-logs';

const now = new Date(2026, 3, 5, 12).getTime();
const yesterday = new Date(2026, 3, 4, 23, 55).getTime();
const accepted: LogEntry = { timestamp: now, level: 'info', scope: 'sale', message: 'Order accepted by the store',
  syncRecord: { collection: 'pos_orders', recordId: 'o1', outcome: 'ok' } };
const warning: LogEntry = { timestamp: now, level: 'warn', scope: 'register', message: 'Drawer warning', actor: { id: 'c1' } };
const refused: LogEntry = { timestamp: now, level: 'error', scope: 'sale', message: 'Sale refused', actor: { name: 'Ann' },
  syncRecord: { collection: 'pos_orders', recordId: 'o2', outcome: 'failed', code: 'out_of_stock', reason: 'Item unavailable' } };
const entries = [accepted, warning, refused];

describe('filterLogs', () => {
  it('applies each preset and returns matches in reverse input order', () => {
    expect(filterLogs(entries, 'all', '')).toEqual([refused, warning, accepted]);
    expect(filterLogs(entries, 'actions', '')).toEqual([refused, warning]);
    expect(filterLogs(entries, 'errors', '')).toEqual([refused]);
    expect(filterLogs(entries, 'sync', '')).toEqual([refused, accepted]);
  });

  it('searches message, scope, sync code and reason, ignoring case and surrounding whitespace', () => {
    expect(filterLogs(entries, 'all', ' STORE ')).toEqual([accepted]);
    expect(filterLogs(entries, 'all', 'REGISTER')).toEqual([warning]);
    expect(filterLogs(entries, 'sync', 'STOCK')).toEqual([refused]);
    expect(filterLogs(entries, 'errors', 'unavailable')).toEqual([refused]);
    expect(filterLogs(entries, 'errors', 'STORE')).toEqual([]);
    expect(filterLogs(entries, 'all', '   ')).toEqual([refused, warning, accepted]);
  });
});

it('counts local-day events and errors but tracks the latest outcome across days', () => {
  const previous = { ...refused, timestamp: yesterday };
  const recovered = { ...previous, syncRecord: { ...previous.syncRecord!, recordId: 'o1' } };
  expect(logCounts([recovered, accepted], now)).toEqual({ eventsToday: 1, errorsToday: 0, stuckRecords: 0 });
  expect(logCounts([previous, recovered, accepted, { ...warning, level: 'error' }], now))
    .toEqual({ eventsToday: 2, errorsToday: 1, stuckRecords: 1 });
});

it('shows local time today and adds the date on another day', () => {
  expect(logTime(now, now)).toBe(new Date(now).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }));
  expect(logTime(yesterday, now)).toBe(new Date(yesterday).toLocaleString(undefined,
    { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }));
});

it('shows the sync outcome or a dash', () => {
  expect(logStatus(accepted)).toBe('ok');
  expect(logStatus(refused)).toBe('failed');
  expect(logStatus({ ...refused, syncRecord: { ...refused.syncRecord!, outcome: 'pending' } })).toBe('pending');
  expect(logStatus(warning)).toBe('—');
});
