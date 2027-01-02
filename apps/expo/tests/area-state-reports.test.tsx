// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { of } from 'rxjs';
import { PortalHost } from '@tallyui/primitives';
import ReportsScreen from '../components/reports-screen';
import { HealthLogs } from '../components/health-logs';
import { clearRecentLogs, recentLogSink } from '../lib/logging';
import { localDayStartIso } from '../lib/reports';
import { saveCachedSettings } from '../lib/store-settings';
import { layOut, scrollDown } from './list-layout';
import { sessionFixture } from './session-fixture';
import { setWindowWidth } from './window-width';

const session = { baseUrl: 'https://store.test', email: 'admin@store.test', token: 'token' };
let closureId: string | undefined;
const orders = { database: { collections: { closures: of([]), register_commands: of([]) } } };
const watchOrders = vi.fn((_query: unknown) => of([]));
vi.mock('@tallyui/pos', async original => ({
  ...await original<typeof import('@tallyui/pos')>(),
  watchFresh: (collection: unknown, query: unknown) => collection === orders ? watchOrders(query) : collection,
}));
vi.mock('expo-router', () => ({
  Stack: { Screen: () => null }, usePathname: () => '/reports',
  router: { setParams: vi.fn() }, useLocalSearchParams: () => ({ closureId }),
}));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/session-context', () => ({ useSession: () => sessionFixture(session) }));
vi.mock('../components/till-catalogue-gate', () => ({ StoreSettingsGate: () => null }));
vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: () => true }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: () => ({ orders }) }));
vi.mock('../lib/register-context', () => ({ useRegister: () => ({
  boundRegisterId: null, registers: [{ id: 'one', name: 'First' }, { id: 'two', name: 'Second' }],
  register: { session: null, expected: {}, salesCount: 0 },
}) }));

const history = vi.fn(async (_url: string) => Response.json({ more: false, closures: [{
  closureId: 'c1', closedBy: 'Ana', number: 1, periodSalesTotalMinor: 500,
  openedAt: '2026-06-20T08:00:00Z', closedAt: '2026-06-20T09:00:00Z',
}] }));

beforeEach(() => {
  setWindowWidth(1024);
  vi.setSystemTime(new Date(2026, 5, 20, 23, 55));
  session.email = 'admin@store.test';
  closureId = undefined;
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value) });
  saveCachedSettings(localStorage, session.baseUrl, {
    storeName: 'Shop', currency: 'EUR', location: { id: 'loc', name: 'Main', countryCode: 'IE' },
  });
  vi.stubGlobal('fetch', history);
});
afterEach(() => {
  cleanup();
  clearRecentLogs();
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const reports = () => render(<><ReportsScreen /><PortalHost /></>);
const logs = () => render(<HealthLogs {...session} plugin={null} waiting={0} fill={false} />);
const get = (id: string) => screen.getByTestId(id);
const press = (id: string) => fireEvent.click(get(id));
const selected = (id: string, state = 'aria-pressed') => expect(get(id).getAttribute(state)).toBe('true');
const openClosures = () => press('reports-open-closures');
const expectChart = (mode: 'period' | 'running') => {
  for (const option of ['period', 'running']) {
    expect(get(`hero-chart-toggle-${option}`).getAttribute('aria-checked')).toBe(String(option === mode));
  }
};

function chooseSales() {
  press('sales-filter-status');
  press('sales-filter-status-option-pending');
  press('sales-filter-period');
  press('sales-filter-period-lastWeek');
}

async function chooseClosures() {
  press('closures-register');
  fireEvent.click(await screen.findByTestId('closures-register-option-two'));
  press('closures-period');
  press('closures-period-yesterday');
  press('closures-cashier');
  fireEvent.click(await screen.findByTestId('closures-cashier-option-Ana'));
  press('closures-tab-closed');
}

function chooseLogs() {
  recentLogSink().write({ timestamp: Date.now(), level: 'error', scope: 'sale', message: 'Sale refused' });
  const first = logs();
  fireEvent.change(get('settings-health-logs-search'), { target: { value: 'refused' } });
  press('settings-health-logs-pill-errors');
  fireEvent.click(screen.getByRole('button', { name: 'Show only error' }));
  first.unmount();
}

it('keeps the sales status and the full seven days of Last Week', () => {
  const first = reports();
  chooseSales();
  first.unmount();
  reports();
  expect(get('sales-filter-status').textContent).toContain('Not sent');
  expect(get('sales-filter-period').textContent).toContain('Last Week · 8–14 Jun');
});

it('keeps Running total through Closures, a new period and status, and a return to Reports', () => {
  const first = reports();
  expectChart('period');
  press('hero-chart-toggle-running');
  expectChart('running');
  openClosures();
  press('closures-back');
  expectChart('running');
  chooseSales();
  expectChart('running');
  first.unmount();
  reports();
  expectChart('running');
  press('hero-chart-toggle-period');
  expectChart('period');
});

it('starts another cashier on By period', () => {
  const first = reports();
  press('hero-chart-toggle-running');
  first.unmount();
  session.email = 'other@store.test';
  reports();
  expectChart('period');
});

it('returns to Closures and Back brings back the figures', () => {
  const first = reports();
  openClosures();
  first.unmount();
  reports();
  expect(get('closures-view')).toBeTruthy();
  press('closures-back');
  expect(get('sales-room')).toBeTruthy();
});

it('keeps the Closures register, cashier, period and tab separately from sales', async () => {
  const first = reports();
  chooseSales();
  openClosures();
  await chooseClosures();
  first.unmount();
  reports();
  expect(get('closures-register').textContent).toContain('Second');
  expect(get('closures-cashier').textContent).toBe('Ana');
  expect(get('closures-period-preset').textContent).toBe('Yesterday');
  selected('closures-tab-closed', 'aria-selected');
  press('closures-back');
  expect(get('sales-filter-period-preset').textContent).toBe('Last Week');
});

function customPeriod(id: string) {
  press(id);
  press(`${id}-calendar-day-2026-06-10`);
  press(`${id}-calendar-day-2026-06-12`);
  press(`${id}-apply`);
}

it.each([
  { preset: 'Today', from: '2026-06-21', to: '2026-06-21', comparison: '2026-06-20', dates: '21 Jun' },
  { preset: 'Custom range', from: '2026-06-10', to: '2026-06-12', comparison: '2026-06-03', dates: '10–12 Jun' },
])('uses $preset after midnight from the first orders watch and history read', ({ preset, from, to, comparison, dates }) => {
  const first = reports();
  if (preset === 'Custom range') customPeriod('sales-filter-period');
  openClosures();
  if (preset === 'Custom range') customPeriod('closures-period');
  first.unmount();
  vi.setSystemTime(new Date(2026, 5, 21, 0, 5));
  watchOrders.mockClear();
  history.mockClear();
  reports();
  // The orders watch also covers the comparison period.
  expect(watchOrders.mock.calls[0]?.[0]).toEqual({ selector: { createdAt: { $gte: localDayStartIso(comparison) } } });
  const query = new URL(history.mock.calls[0]![0]).searchParams;
  expect([query.get('from'), query.get('to')]).toEqual([from, to]);
  expect(get('closures-period-preset').textContent).toBe(preset);
  expect(get('closures-period-range').textContent).toContain(dates);
  press('closures-back');
  expect(get('sales-filter-period-preset').textContent).toBe(preset);
  expect(get('sales-filter-period-range').textContent).toContain(dates);
});

// The clock keeps running, so awaited queries work, and jumps over midnight with the screen open.
function clockAt(day: number) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  vi.setSystemTime(new Date(2026, 5, day, 23, 55));
}
async function passMidnight() {
  watchOrders.mockClear();
  history.mockClear();
  await act(async () => { vi.advanceTimersByTime(6 * 60_000); });
}
const watchedFrom = (day: string) => [{ selector: { createdAt: { $gte: localDayStartIso(day) } } }];

it('moves Today on at midnight while Reports stays open, and keeps the status and a page made for printing', async () => {
  clockAt(20);
  reports();
  press('sales-filter-status');
  press('sales-filter-status-option-pending');
  press('reports-print-summary');
  expect(get('reports-summary-sheet-scope').textContent).toMatch(/^Today · .*20 Jun/);
  await passMidnight();
  expect(get('sales-filter-period-preset').textContent).toBe('Today');
  expect(get('sales-filter-period-range').textContent).toContain('21 Jun');
  expect(get('sales-filter-status').textContent).toContain('Not sent');
  expect(watchOrders.mock.calls).toEqual([watchedFrom('2026-06-20')]);
  expect(get('reports-summary-sheet-scope').textContent).toMatch(/^Today · .*20 Jun/);
  press('reports-print-summary');
  expect(get('reports-summary-sheet-scope').textContent).toMatch(/^Today · .*21 Jun/);
});

it.each([
  { name: 'keeps Last Week inside the same week', day: 20, dates: '8–14 Jun', watched: [] },
  { name: 'moves Last Week on when a new week starts', day: 21, dates: '15–21 Jun', watched: [watchedFrom('2026-06-08')] },
  { name: 'keeps a custom range', day: 20, custom: true, dates: '10–12 Jun', watched: [] },
])('$name at midnight', async ({ day, custom, dates, watched }) => {
  clockAt(day);
  reports();
  if (custom) customPeriod('sales-filter-period'); else chooseSales();
  expect(get('sales-filter-period-range').textContent).toContain(custom ? dates : '8–14 Jun');
  await passMidnight();
  expect(get('sales-filter-period-range').textContent).toContain(dates);
  expect(watchOrders.mock.calls).toEqual(watched);
});

it.each([
  { preset: 'Today', from: '2026-06-21', to: '2026-06-21' },
  { preset: 'Custom range', from: '2026-06-10', to: '2026-06-12' },
])('Closures left open past midnight reads $preset once, from $from to $to, with the same choices', async ({ preset, from, to }) => {
  clockAt(20);
  reports();
  openClosures();
  await chooseClosures();
  if (preset === 'Custom range') customPeriod('closures-period');
  else { press('closures-period'); press('closures-period-today'); }
  await passMidnight();
  expect(get('closures-period-preset').textContent).toBe(preset);
  expect(get('closures-register').textContent).toContain('Second');
  expect(get('closures-cashier').textContent).toBe('Ana');
  selected('closures-tab-closed', 'aria-selected');
  // No read of the old day under the new day's name.
  const reads = history.mock.calls.map(([url]) => new URL(url).searchParams).filter((query) => query.get('cashier'));
  expect(reads.map((query) => [query.get('from'), query.get('to')])).toEqual([[from, to]]);
});

it('opens a closure link even when the cashier left Reports on sales', () => {
  reports().unmount();
  closureId = 'c1';
  reports();
  expect(get('closures-view')).toBeTruthy();
});

it('keeps the Logs query, pill and level on return', () => {
  chooseLogs();
  logs();
  expect(screen.getByTestId<HTMLInputElement>('settings-health-logs-search').value).toBe('refused');
  selected('settings-health-logs-pill-errors');
  expect(get('settings-health-logs-level-chip').textContent).toContain('error');
});

it('starts another cashier on the defaults in all three areas', async () => {
  const first = reports();
  chooseSales();
  openClosures();
  await chooseClosures();
  first.unmount();
  chooseLogs();
  session.email = 'other@store.test';
  const next = reports();
  expect(get('sales-filter-status').textContent).toContain('All orders');
  expect(get('sales-filter-period-preset').textContent).toBe('Today');
  openClosures();
  expect(get('closures-register').textContent).toContain('First');
  expect(get('closures-cashier').textContent).toBe('All cashiers');
  expect(get('closures-period-preset').textContent).toBe('Today');
  selected('closures-tab-all', 'aria-selected');
  next.unmount();
  logs();
  expect(screen.getByTestId<HTMLInputElement>('settings-health-logs-search').value).toBe('');
  selected('settings-health-logs-pill-all');
  expect(screen.queryByTestId('settings-health-logs-level-chip')).toBeNull();
});

it('brings the Sales figures back to their place, but not for another status', () => {
  const first = reports();
  layOut('reports-scroll', 400, 3000);
  scrollDown('reports-scroll', 900);
  openClosures();
  scrollDown('reports-scroll', 0); // Hidden, it reports 0.
  first.unmount();
  const back = reports();
  press('closures-back');
  expect(layOut('reports-scroll', 400, 3000).mock.calls).toEqual([[{ y: 900, animated: false }]]);
  chooseSales();
  back.unmount();
  reports();
  expect(layOut('reports-scroll', 400, 3000)).not.toHaveBeenCalled();
});

it.each([['its own list', 800], ['a low window', 400]])('brings Closures back to its place in %s, but not on another tab', async (_name, height) => {
  setWindowWidth(1024, height);
  const before: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    const from = new URL(url).searchParams.get('before');
    if (from) before.push(from);
    const number = Number(from ?? 9) - 1;
    return Response.json({ more: true, closures: [{ closureId: `c${number}`, closedBy: 'Ana', number, periodSalesTotalMinor: 500,
      openedAt: '2026-06-20T08:00:00Z', closedAt: '2026-06-20T09:00:00Z' }] });
  });
  const first = reports();
  openClosures();
  await screen.findByTestId('earlier-closures-more');
  layOut('closures-scroll', 300, 3000);
  scrollDown('closures-scroll', 900);
  first.unmount();
  const back = reports();
  await screen.findByTestId('earlier-closures-more');
  const scrollTo = layOut('closures-scroll', 300, 700);
  await screen.findByTestId('earlier-closure-c7');
  layOut('closures-scroll', 300, 3000);
  expect(before).toEqual(['8']);
  expect(scrollTo.mock.calls).toEqual([[{ y: 900, animated: false }]]);
  press('closures-tab-closed');
  back.unmount();
  reports();
  await screen.findByTestId('earlier-closures-more');
  expect(layOut('closures-scroll', 300, 3000)).not.toHaveBeenCalled();
});
