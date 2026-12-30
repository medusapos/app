// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import HealthScreen from '../components/health-screen';
import { clearRecentLogs, recentLogSink } from '../lib/logging';
import { CURRENT_PLUGIN_CONTRACT } from '../lib/plugin-contract';
import { resetPluginSummary } from '../lib/plugin-summary';
import { setWindowWidth } from './window-width';

vi.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ section: 'logs' }),
  router: { setParams: vi.fn() },
  Stack: { Screen: () => null },
}));
vi.mock('../lib/session-context', () => {
  const session = { baseUrl: 'https://store.test', email: 'admin@store.test', token: 'header.e30.signature' };
  return { useSession: () => ({ session }) };
});
vi.mock('../components/till-catalogue-gate', () => ({ StoreSettingsGate: () => null }));
vi.mock('../components/catalogue-read', () => ({ CatalogueRead: () => null }));
vi.mock('../lib/outbox-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/outbox-context')>(),
  useOutboxContext: () => ({ state: { pending: 0, sending: false } }),
  useOutboxState: () => ({ pending: 0, sending: false }),
}));
vi.mock('../lib/register-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/register-context')>(),
  useRegister: () => ({ registerOutbox: { state: { pending: 0, sending: false } } }),
}));

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ pluginContract: CURRENT_PLUGIN_CONTRACT, contracts: {} }),
    { headers: { 'Content-Type': 'application/json' } })));
  clearRecentLogs();
  const sink = recentLogSink();
  sink.write({ timestamp: Date.now(), level: 'warn', scope: 'sale', message: 'Sync delayed' });
  sink.write({ timestamp: Date.now(), level: 'error', scope: 'sale', message: 'Sale refused' });
});

afterEach(() => {
  cleanup();
  clearRecentLogs();
  resetPluginSummary();
  vi.unstubAllGlobals();
  delete (document.documentElement as { clientWidth?: number }).clientWidth;
  delete (document.documentElement as { clientHeight?: number }).clientHeight;
});

it('scrolls only the rows on a tall split Logs page', async () => {
  setWindowWidth(1024, 768);
  await act(async () => { render(<HealthScreen />); });
  const scroller = screen.getByTestId('settings-health-logs-rows');
  const rows = screen.getAllByTestId('settings-health-log-line');
  expect(rows).toHaveLength(2);
  for (const row of rows) expect(scroller.contains(row)).toBe(true);
  for (const id of ['health-section-title', 'settings-health-logs-events', 'settings-health-copy', 'settings-health-logs-search',
    'settings-health-logs-pill-errors', 'settings-health-logs-header', 'settings-health-logs-showing']) {
    expect(scroller.contains(screen.getByTestId(id))).toBe(false);
  }
});

it('uses page scrolling on Performance even in a tall split window', async () => {
  setWindowWidth(1024, 768);
  await act(async () => { render(<HealthScreen />); });
  fireEvent.click(screen.getByTestId('health-nav-performance'));
  expect(screen.getByTestId('performance-summary')).toBeTruthy();
  expect(screen.queryByTestId('settings-health-logs-rows')).toBeNull();
});

it.each([[1024, 500], [390, 844]])('keeps the rows in the page at %ix%i', async (width, height) => {
  setWindowWidth(width, height);
  await act(async () => { render(<HealthScreen />); });
  expect(screen.queryByTestId('settings-health-logs-rows')).toBeNull();
  expect(screen.getAllByTestId('settings-health-log-line')).toHaveLength(2);
});
