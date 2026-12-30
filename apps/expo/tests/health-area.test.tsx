// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { router } from 'expo-router';
import { saleLogger } from '@tallyui/pos';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppFrame } from '../components/app-frame';
import { HealthRailBadge } from '../components/health-rail-badge';
import HealthScreen from '../components/health-screen';
import { publishCatalogue, withdrawCatalogue } from '../lib/catalogue-snapshot';
import * as collections from '../lib/health-collections';
import { clearRecentLogs, installLogSinks } from '../lib/logging';
import { CURRENT_PLUGIN_CONTRACT } from '../lib/plugin-contract';
import { PLUGIN_SUMMARY_REFRESH_MS, resetPluginSummary } from '../lib/plugin-summary';
import { createPosConnector } from '../lib/pos-connector';
import type { Session } from '../lib/session';
import { setWindowWidth } from './window-width';

const { outboxes, sessionState, route } = vi.hoisted(() => ({
  outboxes: { sales: { pending: 0 } as object, till: { pending: 0 } as object },
  sessionState: { session: null as Session | null },
  route: { pathname: '/', params: {} as { section?: string } },
}));
vi.mock('expo-router', () => ({
  usePathname: () => route.pathname,
  useLocalSearchParams: () => route.params,
  router: { push: vi.fn(), replace: vi.fn(), setParams: vi.fn(), dismissTo: vi.fn(), canGoBack: vi.fn(), back: vi.fn() },
  Redirect: ({ href }: { href: string }) => <span>redirect:{href}</span>,
  Stack: { Screen: ({ options }: { options: { title?: string; headerTitle?: string; headerLeft?: () => React.ReactNode } }) =>
    <div data-testid="stack-screen" data-title={options.title} data-header-title={options.headerTitle}
      data-has-header-title={String('headerTitle' in options)}>{options.headerLeft?.()}</div> },
}));
vi.mock('../lib/session-context', () => ({ useSession: () => sessionState }));
vi.mock('../components/till-catalogue-gate', () => ({ StoreSettingsGate: ({ Leaf }: { Leaf: React.ComponentType }) => <Leaf /> }));
vi.mock('../components/catalogue-read', () => ({ CatalogueRead: ({ owner }: { owner: string }) => <span data-testid="catalogue-read" data-owner={owner} /> }));
vi.mock('../lib/outbox-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/outbox-context')>(),
  useOutboxContext: () => ({ state: outboxes.sales }),
  useOutboxState: () => outboxes.sales,
}));
vi.mock('../lib/register-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/register-context')>(),
  useRegister: () => ({ registerOutbox: { state: outboxes.till } }),
}));

const session = { baseUrl: 'https://store.test', email: 'admin@store.test', token: 'header.e30.signature' } as Session;
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const current = () => answer({ pluginContract: CURRENT_PLUGIN_CONTRACT, contracts: {} });

beforeEach(() => {
  setWindowWidth(1440, 900);
  resetPluginSummary();
  sessionState.session = session;
  route.pathname = '/';
  route.params = {};
  outboxes.sales = { pending: 0, sending: false };
  outboxes.till = { pending: 0, sending: false };
  vi.stubGlobal('fetch', vi.fn(async () => current()));
  Object.defineProperty(navigator, 'storage', { value: { estimate: async () => ({ usage: 1024 }) }, configurable: true });
});
afterEach(() => {
  cleanup();
  withdrawCatalogue('sale');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  delete (document.documentElement as { clientWidth?: number }).clientWidth;
  delete (document.documentElement as { clientHeight?: number }).clientHeight;
});

async function mountFrame() {
  await act(async () => { render(<AppFrame signedIn={sessionState.session !== null}><HealthRailBadge /></AppFrame>); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
const dot = () => document.querySelector('[data-testid="nav-item-health-badge"]:empty');

describe('the Health rail badge', () => {
  it('no dot while the plugin read is pending', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockReturnValue(new Promise<Response>(() => {})));
    await mountFrame();
    expect(screen.getByTestId('nav-item-health')).toBeTruthy();
    expect(dot()).toBeNull();
  });

  it('no dot when /info answers the current contract and nothing is waiting', async () => {
    await mountFrame();
    expect(vi.mocked(fetch)).toHaveBeenCalledExactlyOnceWith('https://store.test/tally/v1/info', expect.anything());
    expect(dot()).toBeNull();
  });

  it('a dot when /info fails (contract null)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer({}, 503)));
    await mountFrame();
    await waitFor(() => expect(dot()).toBeTruthy());
    expect(screen.getByTestId('nav-item-health').getAttribute('aria-label')).toBe('Store health, Needs a look');
  });

  it('a dot when a sale is waiting to send', async () => {
    outboxes.sales = { pending: 1, sending: false };
    await mountFrame();
    await waitFor(() => expect(dot()).toBeTruthy());
  });

  it('signed out, or on /login: no read and no dot', async () => {
    outboxes.sales = { pending: 1, sending: false };
    route.pathname = '/login';
    await mountFrame();
    expect(dot()).toBeNull();
    cleanup();
    route.pathname = '/';
    sessionState.session = null;
    await mountFrame();
    expect(dot()).toBeNull();
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('re-reads /info every 5 minutes: a failing store that recovers clears the dot', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(answer({}, 503)).mockImplementation(async () => current()));
    await act(async () => { render(<AppFrame signedIn><HealthRailBadge /></AppFrame>); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(dot()).toBeTruthy();
    expect(PLUGIN_SUMMARY_REFRESH_MS).toBe(5 * 60_000);
    await act(async () => { await vi.advanceTimersByTimeAsync(PLUGIN_SUMMARY_REFRESH_MS - 1000); });
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
    expect(dot()).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
    expect(dot()).toBeNull();
  });
});

describe('the /health area', () => {
  it('mounts a hidden Health catalogue read until the Sale holds the store', async () => {
    await act(async () => { render(<HealthScreen />); });
    const read = screen.getByTestId('catalogue-read');
    expect(read.dataset.owner).toBe('health');
    expect(read.parentElement?.style.display).toBe('none');
    act(() => publishCatalogue({ owner: 'sale', baseUrl: session.baseUrl, products: [], traits: createPosConnector().traits.product,
      currency: 'EUR', status: 'ready' }));
    expect(screen.queryByTestId('catalogue-read')).toBeNull();
  });

  it('renders the readiness banner in the area titled Store health', async ({ onTestFinished }) => {
    const unknown = { device: null, server: null, size: null };
    const spy = vi.spyOn(collections, 'useHealthCollections').mockReturnValue({ products: { ...unknown, device: 3 },
      orders: { ...unknown, device: 0 }, refunds: { ...unknown, device: 0 }, variants: unknown, customers: unknown });
    onTestFinished(() => spy.mockRestore());
    await act(async () => { render(<HealthScreen />); });
    expect(screen.getByRole('main', { name: 'Store health' })).toBe(screen.getByTestId('health-area'));
    expect(screen.getByTestId('stack-screen').getAttribute('data-title')).toBe('Store health');
    await waitFor(() => expect(screen.getByTestId('settings-health-ready-title').textContent).toBe('Ready to sell'));
    expect(screen.getByTestId('health-area').contains(screen.getByTestId('settings-health-ready'))).toBe(true);
    expect(screen.getByTestId('health-collection-products')).toBeTruthy();
    expect(screen.queryByTestId('settings-health-logs-empty')).toBeNull();
  });

  it('lists the three wide pages in order with Database selected', async () => {
    await act(async () => { render(<HealthScreen />); });
    expect(within(screen.getByTestId('health-nav')).getAllByRole('button').map((button) => button.getAttribute('data-testid')))
      .toEqual(['health-nav-database', 'health-nav-performance', 'health-nav-logs']);
    expect(screen.getByTestId('health-nav-database').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('health-section-title').textContent).toBe('Database');
    expect(screen.getByTestId('health-section-description').textContent).toBe('Your store, on this device — sales keep working even if your server does not.');
  });

  it('shows only the chosen page when switching to Performance and Logs', async () => {
    await act(async () => { render(<HealthScreen />); });
    fireEvent.click(screen.getByTestId('health-nav-performance'));
    expect(screen.getByTestId('health-nav-performance').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('health-section-title').textContent).toBe('Performance');
    expect(screen.getByTestId('performance-summary')).toBeTruthy();
    expect(screen.queryByTestId('settings-health-ready')).toBeNull();
    expect(screen.queryByTestId('settings-health-logs-empty')).toBeNull();
    fireEvent.click(screen.getByTestId('health-nav-logs'));
    expect(router.setParams).toHaveBeenLastCalledWith({ section: 'logs' });
    expect(router.push).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
    expect(screen.getByTestId('health-section-title').textContent).toBe('Logs');
    expect(screen.getByTestId('settings-health-logs-empty')).toBeTruthy();
    expect(screen.queryByTestId('health-collection-products')).toBeNull();
  });

  it('opens the Logs address on a wide window', async () => {
    route.params = { section: 'logs' };
    await act(async () => { render(<HealthScreen />); });
    expect(screen.getByTestId('health-section-title').textContent).toBe('Logs');
  });

  it('follows a known section while open and keeps it for an unknown or missing section', async () => {
    const view = render(<HealthScreen />);
    expect(screen.getByTestId('health-section-title').textContent).toBe('Database');
    for (const section of ['performance', 'unknown', undefined]) {
      route.params = { section };
      await act(async () => { view.rerender(<HealthScreen />); });
      expect(screen.getByTestId('health-section-title').textContent).toBe('Performance');
    }
  });

  it('reads /info only once across a trip to Logs and back to Database', async () => {
    await act(async () => { render(<HealthScreen />); });
    fireEvent.click(screen.getByTestId('health-nav-logs'));
    await act(async () => { fireEvent.click(screen.getByTestId('health-nav-database')); });
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => new URL(String(url)).pathname === '/tally/v1/info')).toHaveLength(1);
  });

  it('lists pages on a phone and opens the Logs route', async () => {
    setWindowWidth(390, 844);
    await act(async () => { render(<HealthScreen />); });
    expect(screen.getByTestId('health-list-database')).toBeTruthy();
    expect(screen.getByTestId('health-list-performance')).toBeTruthy();
    const logs = screen.getByTestId('health-list-logs');
    expect(screen.queryByTestId('settings-health-ready')).toBeNull();
    expect(screen.queryByTestId('health-section-card')).toBeNull();
    fireEvent.click(logs);
    expect(router.push).toHaveBeenCalledWith({ pathname: '/health', params: { section: 'logs' } });
    expect(router.setParams).not.toHaveBeenCalled();
  });

  it('opens the Logs card on a phone and returns to Health with or without history', async () => {
    setWindowWidth(390, 844);
    route.params = { section: 'logs' };
    await act(async () => { render(<HealthScreen />); });
    expect(screen.getByTestId('health-section-title').textContent).toBe('Logs');
    expect(screen.getByTestId('stack-screen').dataset).toMatchObject({ title: 'Logs', hasHeaderTitle: 'true', headerTitle: '' });
    expect(screen.getByTestId('settings-health-logs-empty')).toBeTruthy();
    const back = screen.getByTestId('health-back');
    expect(back.getAttribute('aria-label')).toBe('Back to Store health');
    expect(back.textContent).toBe('Store health');
    vi.mocked(router.canGoBack).mockReturnValueOnce(true);
    fireEvent.click(back);
    expect(router.back).toHaveBeenCalledOnce();
    expect(router.replace).not.toHaveBeenCalled();
    vi.mocked(router.canGoBack).mockReturnValueOnce(false);
    fireEvent.click(back);
    expect(router.replace).toHaveBeenCalledWith('/health');
    expect(router.back).toHaveBeenCalledOnce();
  });

  it('leaves the Logs header title to the refused-sale strip on a phone', async () => {
    setWindowWidth(360, 740);
    route.params = { section: 'logs' };
    outboxes.sales = { pending: 1, sending: false, refused: { reason: 'x', status: 400 }, authRequired: false };
    await act(async () => { render(<HealthScreen />); });
    expect(screen.getByTestId('stack-screen').dataset).toMatchObject({ title: 'Logs', hasHeaderTitle: 'false' });
  });

  it('opening the view reads /info afresh, and the badge then shows the same answer', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(current()).mockImplementation(async () => answer({}, 503)));
    await act(async () => { render(<AppFrame signedIn><HealthRailBadge /></AppFrame>); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(dot()).toBeNull();
    cleanup();
    await act(async () => { render(<AppFrame signedIn><HealthRailBadge /><HealthScreen /></AppFrame>); });
    await waitFor(() => expect(screen.getByTestId('settings-health-ready-reason').textContent)
      .toBe('The store did not answer. Sales are kept on this device and send when it does.'));
    expect(screen.getByTestId('settings-health-ready-title').textContent).toBe('Preparing…');
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => new URL(String(url)).pathname.endsWith('/tally/v1/info'))).toHaveLength(2);
    expect(dot()).toBeTruthy();
  });

  it('redirects to /login without a session', () => {
    sessionState.session = null;
    render(<HealthScreen />);
    expect(screen.getByText('redirect:/login')).toBeTruthy();
  });
});

describe('the Health rail error count', () => {
  const badge = () => document.querySelector('[data-testid="nav-item-health-badge"]:not(:empty)');
  beforeEach(() => {
    const items = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => items.set(key, value),
      removeItem: (key: string) => items.delete(key),
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    installLogSinks(); clearRecentLogs();
  });
  afterEach(() => { clearRecentLogs(); vi.restoreAllMocks(); });

  it('an error raises the red count on Health; a warning does not', async () => {
    await mountFrame();
    act(() => saleLogger.warn('warning'));
    expect(badge()).toBeNull();
    act(() => saleLogger.error('new error'));
    expect(badge()?.textContent).toBe('1');
  });

  it('100 errors read 99+', async () => {
    await mountFrame();
    act(() => { for (let index = 0; index < 100; index++) saleLogger.error(`error ${index}`); });
    expect(badge()?.textContent).toBe('99+');
  });

  it('opening Logs clears the count; Database and Performance do not', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
    saleLogger.error('before opening Health');
    await act(async () => { render(<AppFrame signedIn><HealthRailBadge /><HealthScreen /></AppFrame>); });
    expect(screen.getByTestId('health-section-title').textContent).toBe('Database');
    expect(badge()?.textContent).toBe('1');
    fireEvent.click(screen.getByTestId('health-nav-performance'));
    expect(badge()?.textContent).toBe('1');
    fireEvent.click(screen.getByTestId('health-nav-logs'));
    expect(badge()).toBeNull();
    clock.mockReturnValue(101);
    act(() => saleLogger.error('while reading Logs'));
    expect(badge()).toBeNull();
    await act(async () => { fireEvent.click(screen.getByTestId('health-nav-database')); });
    clock.mockReturnValue(102);
    act(() => saleLogger.error('after leaving Logs'));
    expect(badge()?.textContent).toBe('1');
  });

  it('the dot gives way to the count, and returns at 0', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer({}, 503)));
    await act(async () => { render(<AppFrame signedIn><HealthRailBadge /><HealthScreen /></AppFrame>); });
    expect(dot()).toBeTruthy();
    act(() => saleLogger.error('new error'));
    expect(badge()?.textContent).toBe('1');
    expect(dot()).toBeNull();
    fireEvent.click(screen.getByTestId('health-nav-logs'));
    expect(badge()).toBeNull();
    expect(dot()).toBeTruthy();
  });
});
