// @vitest-environment jsdom
// @ts-expect-error no @types/react-dom in this Expo/React Native app
import { createPortal } from 'react-dom';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PortalHost } from '@tallyui/primitives';
import type { Closure } from '@tallyui/pos';
import ReportsScreen from '../app/reports';
import { useFrameMenu } from '../components/app-frame';
import { ClosuresStats } from '../components/closures-stats';
import { closureContext } from '../components/register-close';
import { dayBefore } from '../lib/closure-history';
import type { ClosureStats } from '../lib/closure-stats';
import { openOrderStore, closeOrderStores, registerCollections } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { downloadCsv, localDay } from '../lib/reports';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { saveCachedSettings } from '../lib/store-settings';
import { useNetworkOnline } from '../lib/use-network-online';

vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: vi.fn(() => true) }));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('expo-router', () => ({
  Redirect: ({ href }: { href: string }) => <span>redirect:{href}</span>,
  router: { setParams: vi.fn(), replace: vi.fn(), back: vi.fn(), push: vi.fn(), canGoBack: vi.fn(() => false) }, usePathname: () => '/reports',
  useLocalSearchParams: () => ({}),
  Stack: { Screen: ({ options }: { options: { title?: string; headerShown?: boolean; headerLeft?: () => ReactNode; headerRight?: () => ReactNode } }) =>
    <><div data-testid="header-left" data-header-shown={String(options.headerShown)} data-title={options.title}>
      {options.headerLeft?.()}</div>
      {createPortal(<div data-testid="header-right">{options.headerShown && options.headerRight?.()}</div>, document.body)}</> },
}));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn() }));
vi.mock('../lib/register-context', () => ({ useRegister: vi.fn() }));
vi.mock('../lib/reports', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/reports')>(), downloadCsv: vi.fn(),
}));
vi.mock('../lib/closure-print', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/closure-print')>(), printXReport: vi.fn(),
}));
vi.mock('../components/app-frame', async (importOriginal) => ({
  ...await importOriginal<typeof import('../components/app-frame')>(), useFrameMenu: vi.fn(() => undefined),
}));
// react-native-web drops className without NativeWind, so echo it for layout and colour checks.
vi.mock('react-native', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-native')>();
  return { ...actual, View: (props: ComponentProps<typeof actual.View>) =>
    <actual.View {...props} dataSet={{ class: props.className ?? '', ...props.dataSet }} /> };
});
vi.mock('../components/app-text', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../components/app-text')>();
  const { forwardRef } = await import('react');
  const AppText = forwardRef<never, Parameters<typeof actual.AppText>[0]>((props, ref) =>
    <actual.AppText ref={ref} {...props} {...{ dataSet: { class: props.className } }} />);
  return { ...actual, AppText };
});

const session = { id: 's1', register_id: 'register-1', status: 'open', opened_at_gmt: '2026-09-11T08:00:00Z',
  opened_by: 'ana@store.test', expected_float_minor: 1000, counted_float_minor: 1000, opening_variance_minor: 0 };

let n = 0;
let baseUrl: string;
let store: Awaited<ReturnType<typeof openOrderStore>>;
beforeEach(async () => {
  baseUrl = `https://closures-stats-${++n}.test`;
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  // By default the store has no closures in the chosen period.
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ closures: [], more: false }))));
  saveCachedSettings(localStorage, baseUrl, {
    storeName: 'Test shop', currency: 'EUR', location: { id: 'loc', name: 'Main', countryCode: 'IE' },
  });
  store = await openOrderStore(baseUrl);
  vi.mocked(useOutboxContext).mockReturnValue({
    orders: store.orders, state: { pending: 0, sending: false }, recent: [], savesInFlight: 0, stuckCommandIds: [],
    record: vi.fn().mockResolvedValue(undefined), flush: vi.fn().mockResolvedValue(undefined),
    requeue: vi.fn().mockResolvedValue(0), discard: vi.fn(), markAttentionHandled: vi.fn().mockResolvedValue(true), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn().mockResolvedValue(false),
  });
  openRegister();
  vi.mocked(useNetworkOnline).mockReturnValue(true);
  vi.mocked(useFrameMenu).mockReturnValue(undefined);
});
afterEach(async () => { cleanup(); await closeOrderStores(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

function openRegister(live: typeof session | null = session) {
  vi.mocked(useRegister).mockReturnValue({ boundRegisterId: 'register-1',
    registers: [{ id: 'register-1', name: 'Register 1' }], registerName: 'Register 1',
    register: { session: live && { ...live, store_key: baseUrl }, expected: { cash: 4000 }, salesCount: 2, movements: [],
      terms: { floatMinor: 1000, cashSales: { amountMinor: 3000, count: 2 }, cashRefunds: { amountMinor: 0, count: 0 },
        lateCashRefunds: { amountMinor: 0, count: 0 },
        paidIn: { amountMinor: 0, count: 0 }, paidOut: { amountMinor: 0, count: 0 }, noSales: 0, otherTenders: {},
        sessionSalesMinor: 3000, expected: { cash: 4000 } }, blind: false, lastClosure: null },
  } as unknown as ReturnType<typeof useRegister>);
}
function closure(overrides: Partial<Closure> = {}): Closure {
  return {
    id: 'c1', session_id: 'session-1', register_id: 'register-1', store_key: baseUrl, business_day: localDay(new Date()), number: 1,
    opened_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(), closed_at: new Date().toISOString(),
    till_expected: { cash: 1000 }, expected: { cash: 1000 }, counted: { cash: 1000 }, variance: { cash: 0 },
    period_sales_total_minor: 1000, period_refunds_total_minor: 0, perpetual_sales_total_minor: 1000, perpetual_refunds_total_minor: 0,
    unsynced_count: 0, unsynced_total_minor: 0, software_version: 'test', breakdowns: {},
    order_ids: [], movement_ids: [], print_count: 0, ...overrides,
  };
}
/** Test 1's closure: float 10.00, expected 15.00, counted 13.00, 2.00 short. */
const shortClosure = (overrides: Partial<Closure> = {}) => closure({ till_expected: { cash: 1500 }, expected: { cash: 1500 },
  counted: { cash: 1300 }, variance: { cash: -200 }, breakdowns: { opening_float: { expected_minor: 1000, counted_minor: 1000 } },
  ...overrides });
async function mountClosures() {
  saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
  render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
  fireEvent.click(await screen.findByTestId('register-strip-open-closures'));
  await screen.findByTestId('closures-view');
}
const follows = (first: HTMLElement, second: HTMLElement) =>
  !!(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
const ctx = closureContext('EUR', { name: 'Test shop' });
const { formatMoney } = ctx;
const balanced: ClosureStats = { sessions: 2, open: 0, closed: 2, floatsMinor: 2000, floatsKnown: 2,
  activityMinor: 0, activityKnown: 2, countedMinor: 2000, counts: 2, varianceMinor: 0, short: 1, over: 1, exact: 0 };
const value = (id: string) => screen.getByTestId(`closures-stat-${id}-value`);
const detail = (id: string) => screen.getByTestId(`closures-stat-${id}-detail`).textContent;

describe('Closures stat cards', () => {
  it('shows a dash for offsetting variances but signs zero cash activity', () => {
    render(<ClosuresStats stats={balanced} ctx={ctx} online />);
    expect(value('discrepancy').textContent).toBe('—');
    expect(detail('discrepancy')).toBe('1 short · 1 over');
    expect(value('activity').textContent).toBe(`+${formatMoney('0.00')}`);
  });

  it('counts a single session in the singular', () => {
    const stats = { ...balanced, sessions: 1, closed: 1, floatsKnown: 0, activityKnown: 0 };
    render(<ClosuresStats stats={stats} ctx={ctx} online />);
    expect(detail('cash-open')).toBe('floats · 0 of 1 session');
    expect(detail('activity')).toBe('sales − refunds ± movements · 0 of 1 session');
  });

  it('omits absent kinds between short and exact', () => {
    const stats = { ...balanced, sessions: 6, closed: 6, counts: 6, varianceMinor: -500, short: 5, over: 0, exact: 1 };
    render(<ClosuresStats stats={stats} ctx={ctx} online />);
    expect(detail('discrepancy')).toBe('5 short · 1 exact');
  });

  it('colours a positive discrepancy green when online and fully loaded', () => {
    render(<ClosuresStats stats={{ ...balanced, varianceMinor: 100 }} ctx={ctx} online more={false} />);
    expect(value('discrepancy').getAttribute('data-class')).toContain('text-success');
  });

  it.each([
    { varianceMinor: -100, online: true, more: true },
    { varianceMinor: 100, online: true, more: true },
    { varianceMinor: 100, online: false, more: false },
  ])('keeps discrepancy plain for $varianceMinor with online=$online and more=$more', ({ varianceMinor, online, more }) => {
    render(<ClosuresStats stats={{ ...balanced, varianceMinor }} ctx={ctx} online={online} more={more} />);
    const tone = value('discrepancy').getAttribute('data-class');
    expect(tone).not.toContain('text-success');
    expect(tone).not.toContain('text-destructive');
  });

  it('hides all figures, details and discrepancy tone offline', () => {
    const stats = { ...balanced, varianceMinor: -100, activityMinor: 100 };
    render(<ClosuresStats stats={stats} ctx={ctx} online={false} />);
    for (const id of ['discrepancy', 'sessions', 'cash-open', 'activity', 'cash-close']) {
      expect(value(id).textContent).toBe('—');
      expect(detail(id)).toBe('');
    }
    expect(value('discrepancy').getAttribute('data-class')).not.toContain('text-destructive');
  });

  it('shows a dash for sessions when the Closures screen is offline', async () => {
    vi.mocked(useNetworkOnline).mockReturnValue(false);
    await mountClosures();
    expect(value('sessions').textContent).toBe('—');
  });

  it('Today lists another till\'s closure from the store once and not the till\'s own twice', async () => {
    const own = closure({ server_closure_id: 'srv-c1' });
    const today = own.business_day;
    const closures = [{ closureId: 'srv-c1', number: 1 }, { closureId: 'c2', number: 2 }, { closureId: 'o9', number: 9 }]
      .map((row) => ({ ...row, businessDay: today, openedAt: own.opened_at, closedAt: own.closed_at, periodSalesTotalMinor: 1000 }));
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ closures, more: false })));
    vi.stubGlobal('fetch', fetchMock);
    await registerCollections(store.orders).closures.insert(own);
    await registerCollections(store.orders).closures.insert(closure({ id: 'c2', session_id: 'session-2', number: 2 }));
    await mountClosures();
    await screen.findByTestId('closure-row-c1');
    await screen.findByTestId('closure-row-c2');
    await screen.findByTestId('earlier-closure-o9');
    expect(screen.queryByTestId('earlier-closure-srv-c1')).toBeNull();
    expect(screen.queryByTestId('earlier-closure-c2')).toBeNull();
    expect(screen.getByTestId('earlier-closures-heading').textContent).toBe('Other tills today');
    expect(value('sessions').textContent).toBe('4');
    const url = fetchMock.mock.calls.map(([url]) => String(url)).find((url) => url.includes('/registers/register-1/closures?'));
    expect(url).toContain(`from=${today}`);
    expect(url).toContain(`to=${today}`);
  });

  it('Today with nothing on the store shows no store section', async () => {
    await registerCollections(store.orders).closures.insert(shortClosure());
    await mountClosures();
    await screen.findByTestId('closure-row-c1');
    await waitFor(() => expect(value('sessions').textContent).toBe('2'));
    for (const id of ['heading', 'empty', 'loading']) expect(screen.queryByTestId(`earlier-closures-${id}`)).toBeNull();
  });

  it('on a tablet, All sums the open session and today\'s closure between the filters and the tabs', async () => {
    await registerCollections(store.orders).closures.insert(shortClosure());
    await mountClosures();
    await screen.findByTestId('closure-row-c1');
    const stats = screen.getByTestId('closures-stats');
    expect(follows(screen.getByTestId('closures-filters'), stats)).toBe(true);
    expect(follows(stats, screen.getByTestId('closures-tabs'))).toBe(true);
    await waitFor(() => expect(value('sessions').textContent).toBe('2'));
    expect(detail('sessions')).toBe('1 open · 1 closed');
    expect(value('cash-open').textContent).toBe(formatMoney('20.00'));
    expect(detail('cash-open')).toBe('floats');
    expect(value('activity').textContent).toBe(`+${formatMoney('35.00')}`);
    expect(detail('activity')).toBe('sales − refunds ± movements');
    expect(value('cash-close').textContent).toBe(formatMoney('13.00'));
    expect(detail('cash-close')).toBe('1 count');
    expect(value('discrepancy').textContent).toBe(`−${formatMoney('2.00')}`);
    expect(value('discrepancy').getAttribute('data-class')).toContain('text-destructive');
    expect(detail('discrepancy')).toBe('1 short');
  });

  it('on a tablet, Discrepancy leads the strip, larger than the rest', async () => {
    await registerCollections(store.orders).closures.insert(shortClosure());
    await mountClosures();
    await screen.findByTestId('closure-row-c1');
    const figures = ['discrepancy', 'sessions', 'cash-open', 'activity', 'cash-close']
      .map((id) => screen.getByTestId(`closures-stat-${id}`));
    expect(screen.getByTestId('closures-stats').getAttribute('data-class')).toBe('flex-row border-b border-border');
    expect(figures[0].getAttribute('data-class')).toBe('flex-1 gap-0.5 p-3');
    for (const cell of figures.slice(1)) expect(cell.getAttribute('data-class')).toBe('flex-1 gap-0.5 p-3 border-l border-border');
    for (let index = 1; index < figures.length; index++) expect(follows(figures[index - 1], figures[index])).toBe(true);
    expect(value('discrepancy').getAttribute('data-class')).toContain('text-2xl');
    expect(value('discrepancy').getAttribute('data-class')).toContain('text-destructive');
    expect(value('sessions').getAttribute('data-class')).not.toContain('text-2xl');
  });

  it('on a tablet, the tabs and the list sit in one card below the strip', async () => {
    await registerCollections(store.orders).closures.insert(shortClosure());
    await mountClosures();
    await screen.findByTestId('closure-row-c1');
    const card = screen.getByTestId('closures-card');
    for (const id of ['closures-tabs', 'closures-count', 'closures-table']) expect(within(card).getByTestId(id)).toBeTruthy();
    expect(within(card).queryByTestId('closures-stats')).toBeNull();
    expect(follows(screen.getByTestId('closures-stats'), card)).toBe(true);
    const exportButton = screen.getByTestId('closures-export');
    expect(exportButton.querySelector('svg')).not.toBeNull();
    expect(exportButton.textContent).toBe('Export CSV');
  });

  it('exports only the chosen cashier’s closure today', async () => {
    const closures = registerCollections(store.orders).closures;
    await closures.insert(closure({ closed_by: 'user-1', breakdowns: { closed_by_name: 'Ana' } }));
    await closures.insert(closure({ id: 'c2', session_id: 'session-2', number: 2, closed_by: 'user-2', breakdowns: { closed_by_name: 'Ben' } }));
    await mountClosures();
    await screen.findByTestId('closure-row-c1');
    await screen.findByTestId('closure-row-c2');
    fireEvent.click(screen.getByTestId('closures-cashier'));
    fireEvent.click(screen.getByTestId('closures-cashier-option-user-2'));
    fireEvent.click(screen.getByTestId('closures-export'));
    expect(downloadCsv).toHaveBeenCalledOnce();
    const lines = vi.mocked(downloadCsv).mock.calls[0][1].split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('"Ben"');
    expect(lines[1]).not.toContain('"Ana"');
  });

  it('hides Export for a cashier who closed yesterday but has no closures today', async () => {
    const yesterday = dayBefore(localDay(new Date()));
    const row = { closureId: 'h7', number: 7, businessDay: yesterday, closedBy: 'user-2',
      openedAt: `${yesterday}T09:00:00Z`, closedAt: `${yesterday}T18:00:00Z`, periodSalesTotalMinor: 900 };
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url) => new Response(JSON.stringify({
      closures: String(url).includes(`to=${yesterday}`) ? [row] : [], more: false }))));
    await registerCollections(store.orders).closures.insert(closure({ closed_by: 'user-1' }));
    await mountClosures();
    await screen.findByTestId('closures-export');
    fireEvent.click(screen.getByTestId('closures-period'));
    fireEvent.click(await screen.findByTestId('closures-period-yesterday'));
    await screen.findByTestId('earlier-closure-h7');
    fireEvent.click(screen.getByTestId('closures-cashier'));
    fireEvent.click(await screen.findByTestId('closures-cashier-option-user-2'));
    fireEvent.click(screen.getByTestId('closures-period'));
    fireEvent.click(await screen.findByTestId('closures-period-today'));
    await screen.findByTestId('closures-empty');
    expect(screen.queryByTestId('closures-export')).toBeNull();
  });

  it('follow the Closed and Open tabs', async () => {
    await registerCollections(store.orders).closures.insert(shortClosure());
    await mountClosures();
    await screen.findByTestId('closure-row-c1');
    fireEvent.click(screen.getByTestId('closures-tab-closed'));
    await waitFor(() => expect(value('sessions').textContent).toBe('1'));
    expect(detail('sessions')).toBe('0 open · 1 closed');
    fireEvent.click(screen.getByTestId('closures-tab-open'));
    await waitFor(() => expect(detail('sessions')).toBe('1 open · 0 closed'));
    expect(value('sessions').textContent).toBe('1');
    expect(value('cash-close').textContent).toBe('—');
    expect(detail('cash-close')).toBe('nothing closed yet');
    expect(value('discrepancy').textContent).toBe('—');
    expect(detail('discrepancy')).toBe('');
  });

  it('choosing another cashier drops the open session from the cards', async () => {
    await registerCollections(store.orders).closures.insert(shortClosure({ closed_by: 'user-2', breakdowns: {
      closed_by_name: 'Ben', opening_float: { expected_minor: 1000, counted_minor: 1000 } } }));
    await mountClosures();
    await screen.findByTestId('closures-open-session');
    fireEvent.click(screen.getByTestId('closures-cashier'));
    fireEvent.click(screen.getByTestId('closures-cashier-option-user-2'));
    await waitFor(() => expect(screen.queryByTestId('closures-open-session')).toBeNull());
    expect(value('sessions').textContent).toBe('1');
    expect(detail('sessions')).toBe('0 open · 1 closed');
  });

  it('over a period with earlier days, the store\'s closures count too', async () => {
    const [today, yesterday] = [localDay(new Date()), dayBefore(localDay(new Date()))];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ closures: [{ closureId: 'h7', number: 7,
      businessDay: yesterday, openedAt: new Date(Date.now() - 26 * 3600e3).toISOString(),
      closedAt: new Date(Date.now() - 24 * 3600e3).toISOString(), periodSalesTotalMinor: 900,
      counted: { cash: 900 }, tillExpected: { cash: 900 } }], more: false }))));
    await registerCollections(store.orders).closures.insert(shortClosure());
    await mountClosures();
    await screen.findByTestId('closure-row-c1');
    fireEvent.click(screen.getByTestId('closures-period'));
    const day = (d: string) => screen.queryByTestId(`closures-period-calendar-day-${d}`);
    if (!day(yesterday)) fireEvent.click(screen.getByTestId('closures-period-calendar-prev'));
    fireEvent.click(day(yesterday)!);
    if (!day(today)) fireEvent.click(screen.getByTestId('closures-period-calendar-next'));
    fireEvent.click(day(today)!);
    fireEvent.click(screen.getByTestId('closures-period-apply'));
    await screen.findByTestId('earlier-closure-h7');
    await waitFor(() => expect(value('sessions').textContent).toBe('3'));
    expect(detail('cash-open')).toBe('floats · 2 of 3 sessions');
    expect(detail('cash-close')).toBe('2 counts');
  });

  it('a phone wraps the figures above the tabs without a list card', async () => {
    vi.mocked(useFrameMenu).mockReturnValue(() => {});
    await mountClosures();
    const stats = screen.getByTestId('closures-stats');
    expect(follows(screen.getByTestId('closures-filters'), stats)).toBe(true);
    expect(follows(stats, screen.getByTestId('closures-tabs'))).toBe(true);
    expect(screen.queryByTestId('closures-card')).toBeNull();
    expect(stats.getAttribute('data-class')).toContain('flex-wrap');
    expect(screen.getByTestId('closures-stat-discrepancy').getAttribute('data-class')).toBe('w-full gap-0.5 p-3');
    for (const id of ['sessions', 'activity']) {
      expect(screen.getByTestId(`closures-stat-${id}`).getAttribute('data-class')).toBe('w-1/2 gap-0.5 p-3 border-t border-border border-r');
    }
    for (const id of ['cash-open', 'cash-close']) {
      expect(screen.getByTestId(`closures-stat-${id}`).getAttribute('data-class')).toBe('w-1/2 gap-0.5 p-3 border-t border-border');
    }
  });

  it('a phone shows dashes and no details offline', async () => {
    vi.mocked(useFrameMenu).mockReturnValue(() => {});
    vi.mocked(useNetworkOnline).mockReturnValue(false);
    await mountClosures();
    for (const id of ['discrepancy', 'sessions', 'cash-open', 'activity', 'cash-close']) {
      expect(value(id).textContent).toBe('—');
      expect(detail(id)).toBe('');
    }
  });
});
