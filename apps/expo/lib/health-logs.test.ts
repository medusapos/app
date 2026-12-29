import type { LogEntry } from '@tallyui/pos';
import { describe, expect, it } from 'vitest';
import { debugInfo, filterLogs, logCounts, logKind, logStatus, logTime } from './health-logs';

const now = new Date(2026, 3, 5, 12).getTime();
const yesterday = new Date(2026, 3, 4, 23, 55).getTime();
const accepted: LogEntry = { timestamp: now, level: 'info', scope: 'sale', message: 'Order accepted by the store',
  syncRecord: { collection: 'pos_orders', recordId: 'o1', outcome: 'ok' } };
const warning: LogEntry = { timestamp: now, level: 'warn', scope: 'register', message: 'Drawer warning', actor: { id: 'c1' } };
const refused: LogEntry = { timestamp: now, level: 'error', scope: 'sale', message: 'Sale refused', actor: { name: 'Ann' },
  syncRecord: { collection: 'pos_orders', recordId: 'o2', outcome: 'failed', code: 'out_of_stock', reason: 'Item unavailable' } };
const entries = [accepted, warning, refused];
const info: LogEntry = { ...accepted, syncRecord: undefined };
const action: LogEntry = { ...info, actor: warning.actor };

it('classifies log kinds with errors and warnings before actions, then debug before sync', () => {
  expect(logKind({ ...info, level: 'error' })).toBe('error');
  expect(logKind(warning)).toBe('warn');
  expect(logKind(action)).toBe('action');
  expect(logKind({ ...info, level: 'debug' })).toBe('debug');
  expect(logKind(accepted)).toBe('sync');
  expect(logKind(info)).toBe('info');
  expect(logKind(refused)).toBe('error');
  expect(logKind({ ...action, level: 'debug' })).toBe('action');
  expect(logKind({ ...accepted, level: 'debug' })).toBe('debug');
  expect(logKind({ ...accepted, actor: warning.actor })).toBe('action');
});

describe('filterLogs', () => {
  it('excludes actions and syncs from the info filter', () => {
    expect(filterLogs([info, action, accepted], 'all', '', 'info')).toEqual([info]);
  });

  it('applies each preset and returns matches in reverse input order', () => {
    expect(filterLogs(entries, 'all', '')).toEqual([refused, warning, accepted]);
    expect(filterLogs(entries, 'actions', '')).toEqual([refused, warning]);
    expect(filterLogs(entries, 'errors', '')).toEqual([refused]);
    expect(filterLogs(entries, 'sync', '')).toEqual([refused, accepted]);
  });

  it('matches words from the sync reason and message in reverse order', () => {
    expect(filterLogs(entries, 'all', 'unavailable refused')).toEqual([refused]);
  });

  it('requires the level, preset and search to match the same entry', () => {
    const noActor = { ...refused, actor: undefined };
    const otherLevel: LogEntry = { ...refused, level: 'warn' };
    const otherMessage = { ...refused, message: 'Sync delayed' };
    expect(filterLogs([...entries, noActor, otherLevel, otherMessage], 'actions', 'refused', 'error')).toEqual([refused]);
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

it('counts an error repeated today once without counting a new event', () => {
  const repeated = { ...refused, timestamp: yesterday, lastSeen: now, count: 5 };
  expect(logCounts([repeated], now)).toMatchObject({ errorsToday: 1, eventsToday: 0 });
});

it('counts only errors last seen today, using the original time for a single error', () => {
  expect(logCounts([{ ...refused, timestamp: yesterday, lastSeen: yesterday }], now).errorsToday).toBe(0);
  expect(logCounts([refused], now).errorsToday).toBe(1);
  expect(logCounts([{ ...warning, timestamp: yesterday, lastSeen: now }], now).errorsToday).toBe(0);
});

it('shows local time today and adds the date on another day', () => {
  expect(logTime(now, now)).toBe(new Date(now).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }));
  expect(logTime(yesterday, now)).toBe(new Date(yesterday).toLocaleString(undefined,
    { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }));
});

it('shows the sync outcome or a dash', () => {
  expect(logStatus(accepted)).toBe('✓ ok');
  expect(logStatus({ ...accepted, syncRecord: { ...accepted.syncRecord!, code: 'http_401' } })).toBe('✓ ok');
  expect(logStatus(refused)).toBe('out_of_stock');
  expect(logStatus({ ...refused, syncRecord: { ...refused.syncRecord!, code: undefined } })).toBe('failed');
  expect(logStatus({ ...refused, syncRecord: { ...refused.syncRecord!, outcome: 'pending' } })).toBe('out_of_stock');
  expect(logStatus({ ...refused, syncRecord: { ...refused.syncRecord!, outcome: 'pending', code: undefined } })).toBe('pending');
  expect(logStatus(warning)).toBe('—');
});

describe('debugInfo', () => {
  const input = {
    generatedAt: '2026-04-05T12:00:00.000Z', appVersion: '1.2.0', platform: 'ios 18.2',
    medusaVersion: '2.1', pluginVersion: '0.3.0', pluginContract: 5, online: true, storeAnswering: true, lastStoreCheck: new Date('2026-04-05T11:58:30.000Z'),
    eventsToday: 2, errorsToday: 1, stuckRecords: 3, waiting: 4, lines: ['first', 'second'],
  };

  it('formats the support header followed by the unchanged lines in order', () => {
    expect(debugInfo(input)).toBe(`MedusaPOS debug info — 2026-04-05T12:00:00.000Z
App version: 1.2.0
Platform: ios 18.2
Medusa: 2.1
Plugin: 0.3.0
Plugin contract: 5
Connectivity: online
Last store check: 2026-04-05T11:58:30.000Z
Events today: 2
Errors today: 1
Stuck records: 3
Changes waiting to send: 4

Logs (2):
first
second`);
  });

  it('redacts actor emails and URL credentials while keeping the surrounding log text', () => {
    const lines = [
      'INFO [register-session] Opened {"actor":{"id":"ana@shop.test","name":"ana@shop.test"}}',
      'Requests: https://user:secret@store/admin, https://user:secret@store.example/admin',
      'WARN [sale] Drawer warning',
    ];
    expect(debugInfo({ ...input, lines }).split('\n').slice(-4)).toEqual([
      'Logs (3):', 'INFO [register-session] Opened {"actor":{"id":"[email]","name":"[email]"}}',
      'Requests: https://store/admin, https://store.example/admin', 'WARN [sale] Drawer warning',
    ]);
  });

  it('reports unknown versions and contract and offline connectivity', () => {
    expect(debugInfo({ ...input, medusaVersion: null, pluginVersion: null, pluginContract: null, online: false }))
      .toContain('Medusa: unknown\nPlugin: unknown\nPlugin contract: unknown\nConnectivity: offline');
  });

  it.each([
    [true, false, 'online, store not answering'], [false, false, 'offline'], [false, true, 'offline'],
  ])('device online %s and store answering %s reads "%s"', (online, storeAnswering, connectivity) => {
    expect(debugInfo({ ...input, online, storeAnswering, lastStoreCheck: null }))
      .toContain(`\nConnectivity: ${connectivity}\nLast store check: none yet\nEvents today: 2\n`);
  });

  it('marks an empty log explicitly', () => {
    expect(debugInfo({ ...input, lines: [] })).toMatch(/\nLogs \(0\):\n  none$/);
  });
});
