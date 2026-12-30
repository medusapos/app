// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { saleLogger } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HealthPage, useHealthOverview } from '../components/health-section';
import { publishCatalogue, withdrawCatalogue, type CatalogueSnapshot } from '../lib/catalogue-snapshot';
import * as collections from '../lib/health-collections';
import { logTime } from '../lib/health-logs';
import { clearRecentLogs, installLogSinks } from '../lib/logging';
import * as logging from '../lib/logging';
import { CURRENT_PLUGIN_CONTRACT } from '../lib/plugin-contract';
import { refreshPluginSummary, resetPluginSummary } from '../lib/plugin-summary';
import { createPosConnector } from '../lib/pos-connector';
import type { Session } from '../lib/session';
import * as storageUsage from '../lib/storage-usage';
import { version as appVersion } from '../package.json';
import { setWindowWidth } from './window-width';

const push = vi.hoisted(() => vi.fn());
const network = vi.hoisted(() => ({ online: true }));
vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: () => network.online }));
vi.mock('expo-router', () => ({ router: { push } }));
vi.mock('react-native', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-native')>();
  return { ...actual, View: (props: ComponentProps<typeof actual.View>) =>
    <actual.View {...props} dataSet={{ ...props.dataSet, class: props.className ?? '' }} /> };
});
vi.mock('../components/app-text', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../components/app-text')>();
  return { ...actual, AppText: (props: Parameters<typeof actual.AppText>[0]) =>
    <actual.AppText {...props} {...{ dataSet: { class: props.className } }} /> };
});

// The outbox and register hooks give the two outboxes' states; each test sets them.
const { outboxes } = vi.hoisted(() => ({ outboxes: { sales: { pending: 0 } as object, till: { pending: 0 } as object } }));
vi.mock('../lib/outbox-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/outbox-context')>(),
  useOutboxContext: () => ({ state: outboxes.sales }),
}));
vi.mock('../lib/register-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/register-context')>(),
  useRegister: () => ({ registerOutbox: { state: outboxes.till } }),
}));

const session = { baseUrl: 'https://store.test', email: 'admin@store.test', token: 'header.e30.signature' };
const info = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
}));
const writeText = vi.fn(async (_text: string) => {});

beforeEach(() => {
  network.online = true;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  installLogSinks();
  clearRecentLogs();
  resetPluginSummary();
  outboxes.sales = { pending: 0, sending: false };
  outboxes.till = { pending: 0, sending: false };
  vi.stubGlobal('fetch', info({ pluginContract: 5, pluginVersion: '0.3.0', contracts: {} }));
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  Object.defineProperty(navigator, 'storage', { value: { estimate: async () => ({ usage: 25165824 }) }, configurable: true });
});
afterEach(() => {
  cleanup();
  withdrawCatalogue('sale');
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (document.documentElement as { clientWidth?: number }).clientWidth;
  delete (document.documentElement as { clientHeight?: number }).clientHeight;
});

function StoreHealthPages({ session }: { session: Session }) {
  const overview = useHealthOverview(session);
  return <>
    <HealthPage id="database" session={session} overview={overview} />
    <HealthPage id="performance" session={session} overview={overview} />
    <HealthPage id="logs" session={session} overview={overview} />
    <PortalHost />
  </>;
}

async function mount(store = session) {
  await act(async () => { render(<StoreHealthPages session={store as Session} />); });
}
const text = (testID: string) => screen.getByTestId(testID).textContent;

type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
function classes(node: Element) {
  const key = Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!;
  const host = (node as unknown as Record<string, Fiber>)[key];
  for (let fiber = host.return; fiber && typeof fiber.type !== 'string'; fiber = fiber.return) {
    if (fiber.memoizedProps?.className) return fiber.memoizedProps.className.split(/\s+/);
  }
  return [];
}

describe('Store health pages', () => {
  const unknown = { device: null, server: null, size: null };
  const otherCollections = { variants: { ...unknown, device: 50 }, orders: { ...unknown, device: 2 },
    refunds: { ...unknown, device: 1 }, customers: unknown };

  it('shows Ready to sell, device records, storage and zero waiting in the strip', async () => {
    vi.stubGlobal('fetch', info({ pluginContract: CURRENT_PLUGIN_CONTRACT, contracts: {} }));
    vi.spyOn(collections, 'useHealthCollections').mockReturnValue({ ...otherCollections, products: { ...unknown, device: 1234 } });
    await mount();
    const strip = within(screen.getByTestId('settings-health-strip'));
    await waitFor(() => expect(strip.getByTestId('settings-health-ready-title').textContent).toBe('Ready to sell'));
    expect(strip.getByText('catalogue on this device')).toBeTruthy();
    expect(screen.queryByTestId('settings-health-offline')).toBeNull();
    expect(strip.getByTestId('settings-health-records').textContent).toBe((1237).toLocaleString());
    expect(strip.getByTestId('settings-health-storage').textContent).toBe('24 MB');
    expect(strip.getByTestId('settings-health-waiting').textContent).toBe('0');
    expect(strip.getByTestId('settings-health-waiting').dataset.class?.split(' ')).toContain('text-success');
    expect(screen.queryByTestId('settings-health-sales-pending')).toBeNull();
    expect(screen.queryByTestId('settings-health-till-pending')).toBeNull();
    expect(text('settings-health-ready-detail')).toBe('The store answers, its plugin is current and nothing is waiting to send.');
    expect(screen.queryAllByTestId('settings-health-ready-reason')).toHaveLength(0);
  });

  it('Ready to sell with products on the device, and still lists what needs a look', async () => {
    vi.spyOn(collections, 'useHealthCollections').mockReturnValue({ ...otherCollections, products: { ...unknown, device: 3 } });
    outboxes.sales = { pending: 2, sending: false, rejected: 1 };
    outboxes.till = { pending: 1, sending: false };
    await mount();
    await waitFor(() => expect(screen.getAllByTestId('settings-health-ready-reason').map((line) => line.textContent)).toEqual([
      "The store's plugin is older than this app expects. Update it to use every feature.",
      '1 change needs attention.', '3 changes waiting to send.',
    ]));
    expect(text('settings-health-ready-title')).toBe('Ready to sell');
  });

  it('Preparing… while no products are on this device, even while /info is read', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockReturnValue(new Promise<Response>(() => {})));
    vi.spyOn(collections, 'useHealthCollections').mockReturnValue({ ...otherCollections, products: { ...unknown, device: 0 } });
    await mount();
    expect(text('settings-health-ready-title')).toBe('Preparing…');
    expect(screen.queryAllByTestId('settings-health-ready-reason')).toHaveLength(0);
  });

  it("offline: v2's notice under the strip, and the headline stays Ready to sell", async () => {
    network.online = false;
    vi.spyOn(collections, 'useHealthCollections').mockReturnValue({ ...otherCollections, products: { ...unknown, device: 3 } });
    await mount();
    expect(text('settings-health-offline')).toBe("You're offline. Sales keep working — anything you make is stored here and delivered when your store is back.");
    expect(text('settings-health-ready-title')).toBe('Ready to sell');
  });

  it("offline while preparing: v2's setting-up notice", async () => {
    network.online = false;
    vi.spyOn(collections, 'useHealthCollections').mockReturnValue({ ...otherCollections, products: { ...unknown, device: 0 } });
    await mount();
    expect(text('settings-health-offline')).toBe("You're offline and still setting up — this till can't sell until its catalogue finishes downloading.");
    expect(text('settings-health-ready-title')).toBe('Preparing…');
  });

  it('shows the store URL, the plugin contract from /info, the app version and the storage used', async () => {
    await mount();
    expect(text('settings-health-store-url')).toBe('https://store.test');
    await waitFor(() => expect(text('settings-health-plugin-contract')).toBe('5'));
    expect(text('settings-health-plugin-version')).toBe('0.3.0');
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => new URL(String(url)).pathname.endsWith('/tally/v1/info')))
      .toEqual([['https://store.test/tally/v1/info', expect.anything()]]);
    expect(text('settings-health-app-version')).toBe(appVersion);
    expect(text('settings-health-storage')).toBe('24 MB');
  });

  it('shows the storage estimate in the Database note', async () => {
    await mount();
    expect(text('health-collections-storage-note')).toContain('24 MB');
  });

  it('hides the storage figure when the estimate is unknown', async () => {
    vi.spyOn(storageUsage, 'storageUsageBytes').mockResolvedValue(null);
    await mount();
    expect(screen.queryByTestId('settings-health-storage')).toBeNull();
  });

  it('shows Unknown plugin version for a plugin from before the field', async () => {
    vi.stubGlobal('fetch', info({ contracts: {}, pluginContract: 5 }));
    await mount();
    await waitFor(() => expect(text('settings-health-plugin-contract')).toBe('5'));
    expect(text('settings-health-plugin-version')).toBe('Unknown');
  });

  it('shows Unknown plugin version when /info sends null', async () => {
    vi.stubGlobal('fetch', info({ contracts: {}, pluginContract: 5, pluginVersion: null }));
    await mount();
    await waitFor(() => expect(text('settings-health-plugin-contract')).toBe('5'));
    expect(text('settings-health-plugin-version')).toBe('Unknown');
  });

  it('shows Unknown when /info fails', async () => {
    vi.stubGlobal('fetch', info({}, 500));
    await mount();
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.filter(([url]) => new URL(String(url)).pathname.endsWith('/tally/v1/info'))).toHaveLength(1));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(text('settings-health-plugin-contract')).toBe('Unknown');
    expect(text('settings-health-plugin-version')).toBe('Unknown');
    expect(text('settings-health-ready-reason')).toBe('The store did not answer. Sales are kept on this device and send when it does.');
  });

  it('sums waiting sales and till updates in red and shows sales needing attention', async () => {
    outboxes.sales = { pending: 2, sending: false, rejected: 1 };
    outboxes.till = { pending: 1, sending: false };
    await mount();
    expect(text('settings-health-waiting')).toBe('3');
    expect(screen.getByTestId('settings-health-waiting').dataset.class?.split(' ')).toContain('text-destructive');
    expect(text('settings-health-attention')).toBe('1 sale needs attention · Review in Orders ›');
  });

  it('a sale that needs attention links to Orders', async () => {
    outboxes.sales = { pending: 0, sending: false, rejected: 1, stuck: { commandIds: ['c1', 'c2'] } };
    await mount();
    expect(text('settings-health-attention')).toBe('3 sales need attention · Review in Orders ›');
    fireEvent.click(screen.getByTestId('settings-health-attention-link'));
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith('/orders');
  });

  it('a till update that needs attention keeps the bare count', async () => {
    outboxes.till = { pending: 0, sending: false, rejected: 1 };
    await mount();
    expect(text('settings-health-attention')).toBe('1');
    expect(screen.queryByTestId('settings-health-attention-link')).toBeNull();
  });

  it('nothing needs attention shows 0 with no link', async () => {
    await mount();
    expect(text('settings-health-attention')).toBe('0');
    expect(screen.queryByTestId('settings-health-attention-link')).toBeNull();
  });

  it('logs: empty text and an enabled Copy debug info, then live lines newest first, copied with their data', async () => {
    await mount();
    expect(text('settings-health-logs-empty')).toBe('Nothing logged on this device yet.');
    const copy = screen.getByTestId('settings-health-copy');
    expect(copy.getAttribute('aria-disabled')).not.toBe('true');
    expect(copy.textContent).toBe('Copy debug info');
    expect(screen.queryByTestId('settings-health-copy-status')).toBeNull();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => { fireEvent.click(copy); });
    expect(writeText).toHaveBeenCalledOnce();
    expect(writeText.mock.calls[0]![0]).toMatch(/^MedusaPOS debug info — /);
    expect(writeText.mock.calls[0]![0]).toContain('Logs (0):');
    expect(text('settings-health-copy-toast')).toBe('Debug info copied');
    const toast = screen.getByTestId('settings-health-copy-toast');
    expect(toast.dataset.class?.split(' ')).toContain('border-success');
    expect(toast.dataset.class).not.toContain('border-destructive');
    expect(toast.querySelector('[data-class*="destructive"]')).toBeNull();
    expect(screen.queryByTestId('settings-health-copy-status')).toBeNull();
    act(() => { vi.advanceTimersByTime(1_000); });
    act(() => { saleLogger.warn('x', { a: 1 }); });
    act(() => { saleLogger.error('y'); });
    const lines = screen.getAllByTestId('settings-health-log-line');
    expect(lines).toHaveLength(2);
    expect(within(lines[0]!).getByTestId('settings-health-log-event').textContent).toBe('y');
    expect(within(lines[0]!).getByTestId('settings-health-log-level').textContent).toContain('error');
    expect(within(lines[1]!).getByTestId('settings-health-log-event').textContent).toBe('x');
    expect(within(lines[1]!).getByTestId('settings-health-log-level').textContent).toContain('warn');
    expect(within(lines[0]!).getByTestId('settings-health-log-scope').textContent).toBe('sale');
    expect(text('settings-health-logs-showing')).toBe('Showing 2 of 2');
    expect(screen.queryByTestId('settings-health-logs-empty')).toBeNull();
    expect(copy.getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => { fireEvent.click(copy); });
    expect(writeText).toHaveBeenCalledTimes(2);
    const copied = writeText.mock.calls[1]![0].split('\n');
    expect(copied).toEqual(expect.arrayContaining(['Plugin: 0.3.0', 'Plugin contract: 5', 'Events today: 2', 'Errors today: 1']));
    expect(copied[copied.length - 2]).toMatch(/ WARN \[sale\] x \{"a":1\}$/);
    expect(copied[copied.length - 1]).toMatch(/ ERROR \[sale\] y$/);
    expect(text('settings-health-copy-toast')).toBe('Debug info copied');
    act(() => { vi.advanceTimersByTime(2_999); });
    expect(text('settings-health-copy-toast')).toBe('Debug info copied');
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByTestId('settings-health-copy-toast')).toBeNull();
  });

  it('omits the session token, cashier email and store URL from debug info', async () => {
    saleLogger.warn('Drawer warning', { actor: { id: session.email } });
    await mount();
    await act(async () => { fireEvent.click(screen.getByTestId('settings-health-copy')); });
    const copied = writeText.mock.calls[0]![0];
    for (const secret of [session.token, session.email, session.baseUrl]) expect(copied).not.toContain(secret);
    expect(copied).toContain('[email]');
  });

  it('logs stack on a phone and keep the table on a wide window', async () => {
    setWindowWidth(390, 844);
    saleLogger.warn('x');
    await mount();
    expect(screen.queryByTestId('settings-health-logs-header')).toBeNull();
    const line = within(screen.getByTestId('settings-health-log-line'));
    expect(classes(line.getByTestId('settings-health-log-time'))).toContain('font-mono');
    expect(classes(screen.getByTestId('settings-health-log-line'))).not.toContain('items-baseline');
    expect(line.getByTestId('settings-health-log-event').textContent).toBe('x');
    expect(line.getByTestId('settings-health-log-level').textContent).toBe('warn');
    expect(line.getByTestId('settings-health-log-scope').textContent).toBe('sale');
    expect(line.getByTestId('settings-health-log-status').textContent).toBe('—');

    cleanup();
    setWindowWidth(1024, 768);
    await mount();
    const header = within(screen.getByTestId('settings-health-logs-header'));
    for (const label of ['TIME', 'LEVEL', 'EVENT', 'STATUS']) expect(header.getByText(label)).toBeTruthy();
    expect(classes(screen.getByTestId('settings-health-log-time'))).toEqual(expect.arrayContaining(['font-mono', 'text-muted-foreground']));
    expect(classes(screen.getByTestId('settings-health-log-scope'))).toContain('font-mono');
    expect(classes(screen.getByTestId('settings-health-log-line'))).toContain('items-baseline');
  });

  it.each([768, 390])('shows ×3 beside the repeated scope and no count for a single event at width %i', async width => {
    setWindowWidth(width);
    for (let i = 0; i < 3; i++) saleLogger.warn('Sync delayed');
    saleLogger.info('Register opened');
    await mount();
    expect(!!screen.queryByTestId('settings-health-logs-header')).toBe(width === 768);
    const lines = screen.getAllByTestId('settings-health-log-line');
    expect(lines).toHaveLength(2);
    expect(within(lines[0]!).queryByTestId('settings-health-log-count')).toBeNull();
    const repeated = within(lines[1]!);
    expect(repeated.getByTestId('settings-health-log-scope').textContent).toBe('sale');
    expect(repeated.getByTestId('settings-health-log-count').textContent).toBe('×3');
  });

  it.each([768, 390])('shows when a repeated event last happened beside its count at width %i', async width => {
    setWindowWidth(width);
    const now = new Date(2026, 11, 29, 14, 6).getTime();
    vi.useFakeTimers({ toFake: ['Date'], now });
    const first = new Date(2026, 11, 27, 9, 0).getTime();
    const today = new Date(2026, 11, 29, 14, 5).getTime();
    const earlier = new Date(2026, 11, 28, 16, 30).getTime();
    const entry = { level: 'warn', scope: 'sale', message: 'Sync delayed', timestamp: first } as const;
    // Oldest first; the list shows them newest first.
    vi.spyOn(logging, 'recentLogs').mockReturnValue([
      { ...entry, count: 1, lastSeen: today }, { ...entry, count: 4 },
      { ...entry, count: 2, lastSeen: earlier }, { ...entry, count: 3, lastSeen: today },
    ]);
    await mount();
    expect(!!screen.queryByTestId('settings-health-logs-header')).toBe(width === 768);
    const lines = screen.getAllByTestId('settings-health-log-line');
    const last = lines.map(line => within(line).queryByTestId('settings-health-log-last'));
    expect(last.map(node => node?.textContent)).toEqual(
      [`last ${logTime(today, now)}`, `last ${logTime(earlier, now)}`, undefined, undefined]);
    expect(last[0]!.textContent).not.toContain('29');
    expect(last[1]!.textContent).toContain('28');
    const badge = within(lines[0]!).getByTestId('settings-health-log-count').parentElement!;
    expect(badge.nextElementSibling).toBe(last[0]);
    expect(classes(badge.parentElement!)).toContain('flex-wrap');
    for (const line of lines) expect(within(line).getByTestId('settings-health-log-time').textContent).toBe(logTime(first, now));
  });

  it('groups both numbers in the log footer', async () => {
    saleLogger.info('Register opened');
    const entries = Array.from({ length: 1234 }, () => logging.recentLogs()[0]!);
    vi.spyOn(logging, 'recentLogs').mockReturnValue(entries);
    await mount();
    expect(text('settings-health-logs-showing')).toBe(`Showing ${(1234).toLocaleString()} of ${(1234).toLocaleString()}`);
  });

  it('logs: counts, pills and search', async () => {
    outboxes.sales = { pending: 2, sending: false };
    outboxes.till = { pending: 1, sending: false };
    saleLogger.info('Order accepted by the store', {}, { syncRecord: { collection: 'pos_orders', recordId: 'o1', outcome: 'ok' } });
    saleLogger.info('Register opened', {}, { actor: { id: 'c1', name: 'Ann' } });
    saleLogger.error('Sale refused', {}, { syncRecord: { collection: 'pos_orders', recordId: 'o2', outcome: 'failed', code: 'out_of_stock' } });
    await mount();
    expect(text('settings-health-logs-events')).toBe('3');
    expect(text('settings-health-logs-errors')).toBe('1');
    expect(text('settings-health-logs-stuck')).toBe('1');
    expect(text('settings-health-logs-waiting')).toBe('3');

    const events = () => screen.queryAllByTestId('settings-health-log-event').map(element => element.textContent);
    const press = (pill: string) => fireEvent.click(screen.getByTestId(`settings-health-logs-pill-${pill}`));
    expect(screen.getByTestId('settings-health-logs-pill-all').getAttribute('aria-pressed')).toBe('true');
    press('actions');
    expect(events()).toEqual(['Register opened']);
    press('errors');
    expect(events()).toEqual(['Sale refused']);
    expect(text('settings-health-log-status')).toBe('out_of_stock');
    press('sync');
    expect(events()).toEqual(['Sale refused', 'Order accepted by the store']);
    expect(text('settings-health-logs-showing')).toBe('Showing 2 of 2');
    press('all');
    const search = screen.getByTestId('settings-health-logs-search');
    fireEvent.change(search, { target: { value: 'stock' } });
    expect(events()).toEqual(['Sale refused']);
    fireEvent.change(search, { target: { value: 'nothing' } });
    expect(events()).toEqual([]);
    expect(text('settings-health-logs-no-match')).toBe('No log entries match.');
    expect(text('settings-health-logs-showing')).toBe('Showing 0 of 0');
  });

  it('logs: filters by sync and keeps the original info levels in the debug report', async () => {
    saleLogger.info('Register opened', {}, { actor: { id: 'c1' } });
    saleLogger.info('Sale accepted', {}, { syncRecord: { collection: 'pos_orders', recordId: 'o1', outcome: 'ok' } });
    await mount();
    expect(screen.getAllByTestId('settings-health-log-level').map(row => row.textContent)).toEqual(['sync', 'action']);
    expect(screen.getByRole('button', { name: 'Show only action', pressed: false })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show only sync', pressed: false }));
    expect(text('settings-health-log-event')).toBe('Sale accepted');
    expect(text('settings-health-logs-level-chip')).toBe('sync ✕');
    expect(screen.getByRole('button', { name: 'Show every level', pressed: true })).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByTestId('settings-health-copy')); });
    expect(writeText.mock.calls[0]![0]).toContain('INFO [sale] Register opened');
    expect(writeText.mock.calls[0]![0]).toContain('INFO [sale] Sale accepted');
  });

  it.each([768, 390])('logs: a level button or chip clears the level filter at width %i', async width => {
    setWindowWidth(width);
    saleLogger.info('Sale accepted', {}, { syncRecord: { collection: 'pos_orders', recordId: 'o1', outcome: 'ok' } });
    saleLogger.warn('Sync delayed', {}, { syncRecord: { collection: 'pos_orders', recordId: 'o2', outcome: 'pending', code: 'http_401' } });
    saleLogger.error('Sale refused', {}, { syncRecord: { collection: 'pos_orders', recordId: 'o3', outcome: 'failed', code: 'out_of_stock' } });
    await mount();
    expect(!!screen.queryByTestId('settings-health-logs-header')).toBe(width === 768);
    const statuses = screen.getAllByTestId('settings-health-log-status');
    expect(statuses.map(status => status.textContent)).toEqual(['out_of_stock', 'http_401', '✓ ok']);
    for (const code of statuses.slice(0, 2)) expect(code.dataset.class?.split(' ')).toEqual(expect.arrayContaining(
      ['rounded-md', 'bg-destructive/15', 'font-mono', 'font-semibold', 'text-destructive-text']));
    expect(statuses[2]!.dataset.class?.split(' ')).not.toContain('bg-destructive/15');
    expect(statuses[2]!.dataset.class?.split(' ')).toContain('text-success');

    for (const clear of ['Show every level', 'Remove error filter']) {
      fireEvent.click(screen.getByRole('button', { name: 'Show only error', pressed: false }));
      expect(text('settings-health-log-event')).toBe('Sale refused');
      expect(text('settings-health-log-level')).toBe('error');
      expect(text('settings-health-logs-level-chip')).toBe('error ✕');
      expect(text('settings-health-logs-showing')).toBe('Showing 1 of 1');
      expect(screen.getByRole('button', { name: 'Show every level', pressed: true })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: clear }));
      expect(screen.queryByTestId('settings-health-logs-level-chip')).toBeNull();
      expect(screen.getAllByTestId('settings-health-log-event').map(row => row.textContent))
        .toEqual(['Sale refused', 'Sync delayed', 'Sale accepted']);
      expect(text('settings-health-logs-showing')).toBe('Showing 3 of 3');
    }
  });

  it('logs: the Errors preset keeps an active warn filter and debug info still includes every row', async () => {
    saleLogger.warn('Sync delayed');
    saleLogger.error('Sale refused');
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Show only warn' }));
    expect(text('settings-health-log-event')).toBe('Sync delayed');
    fireEvent.click(screen.getByTestId('settings-health-logs-pill-errors'));
    expect(screen.queryByTestId('settings-health-log-line')).toBeNull();
    expect(text('settings-health-logs-no-match')).toBe('No log entries match.');
    expect(text('settings-health-logs-showing')).toBe('Showing 0 of 0');
    expect(text('settings-health-logs-level-chip')).toBe('warn ✕');
    await act(async () => { fireEvent.click(screen.getByTestId('settings-health-copy')); });
    expect(writeText.mock.calls[0]![0]).toContain('Sync delayed');
    expect(writeText.mock.calls[0]![0]).toContain('Sale refused');
    fireEvent.click(screen.getByRole('button', { name: 'Remove warn filter' }));
    expect(text('settings-health-log-event')).toBe('Sale refused');
  });

  it('logs: figures select their pills and keep stuck warnings visible under Sync', async () => {
    saleLogger.warn('Sync delayed', {}, { syncRecord: { collection: 'pos_orders', recordId: 'o1', outcome: 'failed' } });
    saleLogger.error('Sale refused');
    await mount();
    fireEvent.click(screen.getByTestId('settings-health-logs-errors-filter'));
    expect(screen.getByTestId('settings-health-logs-pill-errors').getAttribute('aria-pressed')).toBe('true');
    expect(text('settings-health-log-event')).toBe('Sale refused');
    fireEvent.click(screen.getByTestId('settings-health-logs-stuck-filter'));
    expect(screen.getByTestId('settings-health-logs-pill-sync').getAttribute('aria-pressed')).toBe('true');
    expect(text('settings-health-log-event')).toBe('Sync delayed');
    fireEvent.click(screen.getByTestId('settings-health-logs-events-filter'));
    expect(screen.getByTestId('settings-health-logs-pill-all').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('settings-health-logs-waiting-filter')).toBeNull();
  });

  it('logs: positive stuck and waiting figures use the destructive tone', async () => {
    saleLogger.warn('Sync delayed', {}, { syncRecord: { collection: 'pos_orders', recordId: 'o1', outcome: 'failed' } });
    outboxes.sales = { pending: 1, sending: false };
    await mount();
    for (const id of ['stuck', 'waiting']) {
      expect(screen.getByTestId(`settings-health-logs-${id}`).getAttribute('data-class')).toContain('text-destructive');
    }
  });

  it('logs: zero stuck and waiting figures use the success tone', async () => {
    await mount();
    for (const id of ['stuck', 'waiting']) {
      expect(screen.getByTestId(`settings-health-logs-${id}`).getAttribute('data-class')).toContain('text-success');
    }
  });

  it("a clipboard that refuses shows Couldn't copy debug info", async () => {
    writeText.mockRejectedValueOnce(new Error('denied'));
    await mount();
    act(() => { saleLogger.warn('x', { a: 1 }); });
    await act(async () => { fireEvent.click(screen.getByTestId('settings-health-copy')); });
    expect(text('settings-health-copy-toast')).toBe("Couldn't copy debug info");
    const toast = screen.getByTestId('settings-health-copy-toast');
    expect(toast.getAttribute('aria-live')).toBe('assertive');
    expect(toast.dataset.class?.split(' ')).toContain('border-destructive');
    expect(toast.querySelector('[data-class~="bg-destructive/15"]')).toBeTruthy();
    expect(toast.querySelector('[data-class~="text-destructive"]')).toBeTruthy();
  });
});

describe('what the till last knew about the store', () => {
  const other = { ...session, baseUrl: 'https://other.test' };
  const answer = (body: object, status = 200) => vi.stubGlobal('fetch', info(body, status));
  const reread = (store = session) => act(async () => { await refreshPluginSummary(store); });
  const rows = () => [text('settings-health-plugin-contract'), text('settings-health-plugin-version')];
  const copied = async () => {
    await act(async () => { fireEvent.click(screen.getByTestId('settings-health-copy')); });
    return writeText.mock.lastCall![0].split('\n');
  };
  const copiedVersions = async () => (await copied()).slice(3, 6);
  const publish = (over: Partial<CatalogueSnapshot>) => act(() => publishCatalogue({ owner: 'sale', baseUrl: session.baseUrl,
    products: [], traits: createPosConnector().traits.product, currency: 'EUR', status: 'ready', ...over }));
  const full = { contracts: {}, pluginContract: 5, pluginVersion: '0.3.0', medusaVersion: '2.1' };
  const noAnswer = 'The store did not answer. Sales are kept on this device and send when it does.';

  it('keeps the versions last read, marked, while the store fails, and drops the mark when it answers', async () => {
    answer(full);
    await mount();
    expect(rows()).toEqual(['5', '0.3.0']);
    expect(await copiedVersions()).toEqual(['Medusa: 2.1', 'Plugin: 0.3.0', 'Plugin contract: 5']);
    answer({}, 503);
    for (let failures = 0; failures < 2; failures++) {
      await reread();
      expect(rows()).toEqual(['5 (last known)', '0.3.0 (last known)']);
      expect(text('settings-health-ready-reason')).toBe(noAnswer);
      expect(await copiedVersions()).toEqual(['Medusa: 2.1 (last known)', 'Plugin: 0.3.0 (last known)', 'Plugin contract: 5 (last known)']);
    }
    answer({ ...full, pluginContract: 6, pluginVersion: '0.4.0', medusaVersion: null });
    await reread();
    expect(rows()).toEqual(['6', '0.4.0']);
    expect(await copiedVersions()).toEqual(['Medusa: unknown', 'Plugin: 0.4.0', 'Plugin contract: 6']);
  });

  it('a version the last answer did not name stays unknown without the mark', async () => {
    answer({ contracts: {} });
    await mount();
    answer({}, 503);
    await reread();
    expect(rows()).toEqual(['0 (last known)', 'Unknown']);
    expect(await copiedVersions()).toEqual(['Medusa: unknown', 'Plugin: unknown', 'Plugin contract: 0 (last known)']);
  });

  it("never shows another store's answer, nor one from before a reset", async () => {
    answer(full);
    await mount();
    cleanup();
    answer({}, 503);
    await mount(other);
    expect(rows()).toEqual(['Unknown', 'Unknown']);
    expect(await copiedVersions()).toEqual(['Medusa: unknown', 'Plugin: unknown', 'Plugin contract: unknown']);
    answer(full);
    await reread(other);
    expect(rows()).toEqual(['5', '0.3.0']);
    act(() => resetPluginSummary());
    answer({}, 503);
    await reread(other);
    expect(rows()).toEqual(['Unknown', 'Unknown']);
  });

  it('an answer overtaken by a newer failed read is not kept', async () => {
    let late!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn((url: string) => String(url).endsWith('/tally/v1/info')
      ? new Promise<Response>((resolve) => { late = resolve; }) : info({}, 503)()));
    await mount();
    answer({}, 503);
    await reread();
    await act(async () => { late(await info(full)()); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(rows()).toEqual(['Unknown', 'Unknown']);
    expect(text('settings-health-ready-reason')).toBe(noAnswer);
    await reread();
    expect(rows()).toEqual(['Unknown', 'Unknown']);
  });

  it('the copy names a store that stopped answering after the page opened, and when it was last reached', async () => {
    const lastSyncedAt = new Date('2026-04-05T11:58:30.000Z');
    await mount();
    expect((await copied()).slice(6, 8)).toEqual(['Connectivity: online', 'Last store check: none yet']);
    publish({ pullState: 'synced', lastSyncedAt });
    expect((await copied()).slice(6, 8)).toEqual(['Connectivity: online', 'Last store check: 2026-04-05T11:58:30.000Z']);
    publish({ pullState: 'error', lastSyncedAt });
    expect((await copied()).slice(6, 8)).toEqual(['Connectivity: online, store not answering', 'Last store check: 2026-04-05T11:58:30.000Z']);
    publish({ pullState: 'offline', lastSyncedAt });
    expect((await copied()).slice(6, 8)).toEqual(['Connectivity: online, store not answering', 'Last store check: 2026-04-05T11:58:30.000Z']);
    publish({ pullState: 'error', lastSyncedAt: null });
    expect((await copied()).slice(6, 8)).toEqual(['Connectivity: online, store not answering', 'Last store check: none yet']);
    publish({ baseUrl: other.baseUrl, pullState: 'error', lastSyncedAt });
    expect((await copied()).slice(6, 8)).toEqual(['Connectivity: online', 'Last store check: none yet']);
  });

  it('an offline device reads offline even when the store also failed', async () => {
    network.online = false;
    publish({ pullState: 'error' });
    await mount();
    expect((await copied())[6]).toBe('Connectivity: offline');
    publish({ pullState: 'offline' });
    expect((await copied())[6]).toBe('Connectivity: offline');
  });
});
