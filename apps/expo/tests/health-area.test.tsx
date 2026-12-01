// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppFrame } from '../components/app-frame';
import { HealthRailBadge } from '../components/health-rail-badge';
import HealthScreen from '../app/health';
import { CURRENT_PLUGIN_CONTRACT } from '../lib/plugin-contract';
import { PLUGIN_SUMMARY_REFRESH_MS, resetPluginSummary } from '../lib/plugin-summary';
import type { Session } from '../lib/session';
import { setWindowWidth } from './window-width';

const { outboxes, sessionState, route } = vi.hoisted(() => ({
  outboxes: { sales: { pending: 0 } as object, till: { pending: 0 } as object },
  sessionState: { session: null as Session | null },
  route: { pathname: '/' },
}));
vi.mock('expo-router', () => ({
  usePathname: () => route.pathname,
  router: { push: vi.fn(), replace: vi.fn(), dismissTo: vi.fn() },
  Redirect: ({ href }: { href: string }) => <span>redirect:{href}</span>,
  Stack: { Screen: ({ options }: { options: { title?: string } }) => <div data-testid="stack-screen" data-title={options.title} /> },
}));
vi.mock('../lib/session-context', () => ({ useSession: () => sessionState }));
vi.mock('../lib/outbox-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/outbox-context')>(),
  useOutboxContext: () => ({ state: outboxes.sales }),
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
  outboxes.sales = { pending: 0, sending: false };
  outboxes.till = { pending: 0, sending: false };
  vi.stubGlobal('fetch', vi.fn(async () => current()));
  Object.defineProperty(navigator, 'storage', { value: { estimate: async () => ({ usage: 1024 }) }, configurable: true });
});
afterEach(() => {
  cleanup();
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
const dot = () => screen.queryByTestId('nav-item-health-warning');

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
    expect(dot()!.getAttribute('aria-label')).toBe('Needs a look');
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
  it('renders health-area with the Health banner, titled Health', async () => {
    await act(async () => { render(<HealthScreen />); });
    expect(screen.getByTestId('health-area')).toBeTruthy();
    expect(screen.getByTestId('stack-screen').getAttribute('data-title')).toBe('Health');
    await waitFor(() => expect(screen.getByTestId('settings-health-ready-title').textContent).toBe('Ready to sell'));
    expect(screen.getByTestId('health-area').contains(screen.getByTestId('settings-health-ready'))).toBe(true);
    expect(screen.getByTestId('settings-health-logs-empty')).toBeTruthy();
  });

  it('opening the view reads /info afresh, and the badge then shows the same answer', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(current()).mockImplementation(async () => answer({}, 503)));
    await act(async () => { render(<AppFrame signedIn><HealthRailBadge /></AppFrame>); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(dot()).toBeNull();
    cleanup();
    await act(async () => { render(<AppFrame signedIn><HealthRailBadge /><HealthScreen /></AppFrame>); });
    await waitFor(() => expect(screen.getByTestId('settings-health-ready-title').textContent).toBe('Needs a look'));
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => new URL(String(url)).pathname.endsWith('/tally/v1/info'))).toHaveLength(2);
    expect(dot()).toBeTruthy();
  });

  it('redirects to /login without a session', () => {
    sessionState.session = null;
    render(<HealthScreen />);
    expect(screen.getByText('redirect:/login')).toBeTruthy();
  });
});
