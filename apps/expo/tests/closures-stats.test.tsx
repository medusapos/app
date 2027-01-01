// @vitest-environment jsdom
// @ts-expect-error no @types/react-dom in this Expo/React Native app
import { createPortal } from 'react-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PortalHost } from '@tallyui/primitives';
import type { Closure } from '@tallyui/pos';
import ReportsScreen from '../components/reports-screen';
import { useFrameMenu } from '../components/app-frame';
import { ClosuresStats } from '../components/closures-stats';
import { closureContext } from '../components/register-close';
import { dayBefore } from '../lib/closure-history';
import type { ClosureStats } from '../lib/closure-stats';
import { openOrderStore, closeOrderStores, registerCollections } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { downloadCsv, localDay } from '../lib/reports';
import { rememberApprover } from '../lib/approval';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { saveCachedSettings } from '../lib/store-settings';
import { useNetworkOnline } from '../lib/use-network-online';
import { setWindowWidth } from './window-width';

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
    requeue: vi.fn().mockResolvedValue(0), discard: vi.fn(), markAttentionHandled: vi.fn().mockResolvedValue(true), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn().mockResolvedValue(false),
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

  describe('Export CSV over any period and register', () => {
    const today = localDay(new Date()), yesterday = dayBefore(today);
    const stored = (number: number, fields: Record<string, unknown> = {}) => ({ closureId: `h${number}`, number, businessDay: yesterday,
      registerId: 'register-1', closedBy: 'user-1', openedAt: `${yesterday}T09:00:00Z`, closedAt: `${yesterday}T18:00:00Z`,
      periodSalesTotalMinor: 900, counted: { cash: 900 }, tillExpected: { cash: 1000 }, ...fields });
    /** The store's closures: those of the asked register, days and cashier, newest first. */
    const serve = (rows: ReturnType<typeof stored>[], more = false) => {
      rememberApprover(localStorage, baseUrl, 'user-1', 'Ana');
      rememberApprover(localStorage, baseUrl, 'user-2', 'Ben');
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
        const url = new URL(String(input)), ask = url.searchParams;
        return new Response(JSON.stringify({ more: more && ask.get('to') === yesterday, closures: rows.filter((row) =>
          url.pathname.includes(`/registers/${row.registerId}/`) && row.businessDay >= (ask.get('from') ?? '') && row.businessDay <= ask.get('to')!
          && (!ask.get('cashier') || row.closedBy === ask.get('cashier'))) }));
      }));
    };
    const choosePeriod = async (preset: 'today' | 'yesterday') => {
      fireEvent.click(screen.getByTestId('closures-period'));
      fireEvent.click(await screen.findByTestId(`closures-period-${preset}`));
    };
    const chooseBothDays = () => {
      fireEvent.click(screen.getByTestId('closures-period'));
      const day = (d: string) => screen.queryByTestId(`closures-period-calendar-day-${d}`);
      if (!day(yesterday)) fireEvent.click(screen.getByTestId('closures-period-calendar-prev'));
      fireEvent.click(day(yesterday)!);
      if (!day(today)) fireEvent.click(screen.getByTestId('closures-period-calendar-next'));
      fireEvent.click(day(today)!);
      fireEvent.click(screen.getByTestId('closures-period-apply'));
    };
    /** Presses Export and reads the file: its name and one record per data row, by column header. */
    const exported = () => {
      fireEvent.click(screen.getByTestId('closures-export'));
      const [name, csv] = vi.mocked(downloadCsv).mock.lastCall!;
      const [head, ...rows] = csv.split('\r\n').map((line) => line.slice(1, -1).split('","'));
      return { name, rows: rows.map((cells) => Object.fromEntries(cells.map((cell, index) => [head[index], cell]))) };
    };
    const numbers = (file: ReturnType<typeof exported>) => file.rows.map((row) => row.Closure);
    const note = () => screen.queryByTestId('closures-export-note')?.textContent;

    it('Yesterday writes the store\'s closures under yesterday\'s name', async () => {
      serve([stored(8, { closedBy: 'user-2', counted: { cash: 1100, card: 500 }, tillExpected: { cash: 1000, card: 500 }, countNote: 'Extra tenner', unsyncedCount: 1 }),
        stored(7, { correctionsCount: 1 })]);
      await mountClosures();
      await choosePeriod('yesterday');
      await screen.findByTestId('earlier-closure-h8');
      const file = exported();
      expect(file.name).toBe(`closures-${yesterday}-${yesterday}.csv`);
      expect(file.rows).toHaveLength(2);
      expect(file.rows[0]).toMatchObject({ 'Business day': yesterday, Closure: '8', Register: 'Register 1', Closer: 'Ben', 'Expected (cash)': '10.00',
        'Counted (cash)': '11.00', 'Variance (cash)': '1.00 over', 'Expected (card)': '5.00', 'Counted (card)': '5.00', 'Variance (card)': '0.00 Exact',
        Status: 'Unsynced', Note: 'Extra tenner' });
      expect(file.rows[1]).toMatchObject({ Closure: '7', Closer: 'Ana', 'Counted (cash)': '9.00', 'Variance (cash)': '1.00 short', Status: 'Corrected', Note: '' });
      expect(note()).toBeUndefined();
    });

    it('today and yesterday write today\'s own row first and each closure once, in the order listed', async () => {
      const closures = registerCollections(store.orders).closures;
      await closures.insert(closure({ number: 10, server_closure_id: 'h10' }));
      await closures.insert(closure({ id: 'c9', session_id: 'session-9', number: 9, server_closure_id: 'h9', business_day: yesterday, breakdowns: { closed_by_name: 'Cleo' } }));
      serve([stored(10, { businessDay: today }), stored(9), stored(8, { businessDay: today, closedBy: 'user-2' }), stored(7)]);
      await mountClosures();
      await screen.findByTestId('closure-row-c1');
      chooseBothDays();
      await screen.findByTestId('earlier-closure-h7');
      const file = exported();
      expect(file.name).toBe(`closures-${yesterday}-${today}.csv`);
      const listed = screen.getAllByTestId(/^(closure-row|earlier-closure)-[^-]+-title$/).map((title) => /Closure (\d+)/.exec(title.textContent!)![1]);
      expect(listed).toEqual(['10', '9', '7', '8']);
      expect(numbers(file)).toEqual(listed);
      expect(file.rows.map((row) => row.Closer)).toEqual(['Cashier', 'Cleo', 'Ana', 'Ben']);
    });

    it('another register writes its closures under its name', async () => {
      vi.mocked(useRegister).mockReturnValue({ ...useRegister(), registers: [{ id: 'register-1', name: 'Register 1' }, { id: 'register-2', name: 'Bar' }] });
      await registerCollections(store.orders).closures.insert(closure());
      serve([stored(4, { registerId: 'register-2', businessDay: today })]);
      await mountClosures();
      await screen.findByTestId('closure-row-c1');
      fireEvent.click(screen.getByTestId('closures-register'));
      fireEvent.click(await screen.findByTestId('closures-register-option-register-2'));
      await screen.findByTestId('earlier-closure-h4');
      expect(exported().rows).toMatchObject([{ Closure: '4', Register: 'Bar' }]);
    });

    it('a chosen cashier keeps only that cashier\'s rows of both kinds', async () => {
      const closures = registerCollections(store.orders).closures;
      await closures.insert(closure({ number: 11, closed_by: 'user-2', breakdowns: { closed_by_name: 'Ben' } }));
      await closures.insert(closure({ id: 'c2', session_id: 'session-2', number: 10, closed_by: 'user-1', breakdowns: { closed_by_name: 'Ana' } }));
      serve([stored(8, { closedBy: 'user-2' }), stored(7)]);
      await mountClosures();
      await screen.findByTestId('closure-row-c2');
      chooseBothDays();
      await screen.findByTestId('earlier-closure-h7');
      fireEvent.click(screen.getByTestId('closures-cashier'));
      fireEvent.click(await screen.findByTestId('closures-cashier-option-user-2'));
      await waitFor(() => expect(screen.queryByTestId('earlier-closure-h7')).toBeNull());
      await screen.findByTestId('earlier-closure-h8');
      expect(numbers(exported())).toEqual(['11', '8']);
    });

    it('leaves out rows without counted figures and says how many', async () => {
      const rows = [stored(8), stored(7, { counted: undefined })];
      serve(rows);
      await mountClosures();
      await choosePeriod('yesterday');
      await screen.findByTestId('earlier-closure-h7');
      expect(numbers(exported())).toEqual(['8']);
      expect(note()).toBe('1 closure without counted figures is not in the file.');
      expect(screen.getByTestId('closures-export-note').getAttribute('aria-live')).toBe('polite');
      rows.push(stored(6, { tillExpected: undefined }));
      await choosePeriod('today');
      await waitFor(() => expect(screen.queryByTestId('earlier-closure-h7')).toBeNull());
      expect(note()).toBeUndefined();
      await choosePeriod('yesterday');
      await screen.findByTestId('earlier-closure-h6');
      expect(note()).toBeUndefined();
      expect(numbers(exported())).toEqual(['8']);
      expect(note()).toBe('2 closures without counted figures are not in the file.');
      const line = screen.getByTestId('closures-export-note');
      exported();
      expect(line.isConnected).toBe(false);
      expect(note()).toBe('2 closures without counted figures are not in the file.');
    });

    it('has no button for a list of only such rows', async () => {
      serve([stored(7, { counted: undefined })]);
      await mountClosures();
      await choosePeriod('yesterday');
      await screen.findByTestId('earlier-closure-h7');
      expect(screen.queryByTestId('closures-export')).toBeNull();
    });

    it('says when more closures can be loaded, until the tab, cashier or period changes', async () => {
      serve([stored(8), stored(7, { counted: undefined })], true);
      await mountClosures();
      await choosePeriod('yesterday');
      await screen.findByTestId('earlier-closures-more');
      const both = 'Only the closures listed are in the file. Load more to add the rest. 1 closure without counted figures is not in the file.';
      exported();
      expect(note()).toBe(both);
      fireEvent.click(screen.getByTestId('closures-tab-closed'));
      expect(note()).toBeUndefined();
      await screen.findByTestId('earlier-closure-h8');
      exported();
      expect(note()).toBe(both);
      fireEvent.click(screen.getByTestId('closures-cashier'));
      fireEvent.click(await screen.findByTestId('closures-cashier-option-user-1'));
      expect(note()).toBeUndefined();
      await screen.findByTestId('earlier-closure-h8');
      exported();
      expect(note()).toBe(both);
      await choosePeriod('today');
      expect(note()).toBeUndefined();
    });

    it('a failed download shows the error and drops the note', async () => {
      serve([stored(8)], true);
      await mountClosures();
      await choosePeriod('yesterday');
      await screen.findByTestId('earlier-closures-more');
      exported();
      expect(note()).toBe('Only the closures listed are in the file. Load more to add the rest.');
      vi.mocked(downloadCsv).mockImplementationOnce(() => { throw new Error('Download failed'); });
      fireEvent.click(screen.getByTestId('closures-export'));
      expect(screen.getByTestId('closures-export-error').textContent).toBe('Export failed. Try again.');
      expect(note()).toBeUndefined();
    });

    it('an own row the table marks Corrected is Corrected in the file', async () => {
      await registerCollections(store.orders).closures.insert(closure({ server_closure_id: 'h1' }));
      serve([stored(1, { businessDay: today, correctionsCount: 1 })]);
      await mountClosures();
      await screen.findByTestId('closure-row-c1-corrected');
      expect(exported().rows).toMatchObject([{ Closure: '1', Status: 'Corrected' }]);
    });

    const both = { cash: 9800, card: 5000 }, cashOnly = { cash: 9800 };
    const recounted = { type: 'recount', figures: { counted: { cash: 10000 } } };
    const refunded = { type: 'late_refund', figures: { expected_delta: { card: 1000 }, refunds_delta: 1000 } };
    const exactCash = { 'Expected (cash)': '100.00', 'Counted (cash)': '100.00', 'Variance (cash)': '0.00 Exact' };
    describe.each(['own', 'store'])('a corrected closure, %s row', (kind) => {
      it.each([
        { row: 'row 2', counted: both, fix: recounted, cells: ['150.00', '150.00', '0.00'], cards: ['—', '1 exact', '150.00'],
          file: { ...exactCash, 'Expected (card)': '50.00', 'Counted (card)': '50.00', 'Variance (card)': '0.00 Exact' } },
        { row: 'row 5', counted: both, fix: refunded, cells: ['160.00', '148.00', '−12.00'], cards: ['−12.00', '1 short', '148.00'],
          file: { 'Expected (cash)': '100.00', 'Counted (cash)': '98.00', 'Variance (cash)': '2.00 short',
            'Expected (card)': '60.00', 'Counted (card)': '50.00', 'Variance (card)': '10.00 short' } },
        // A tender nobody counted is written as 0.00 counted, as the file of the filed closure does.
        { row: 'row 7', counted: cashOnly, fix: recounted, cells: ['100.00', '100.00', '0.00'], cards: ['—', '1 exact', '100.00'],
          file: { ...exactCash, 'Expected (card)': '50.00', 'Counted (card)': '0.00' } },
      ])('$row: the row, the cards and the file carry the corrected figures', async ({ counted, fix, cells, cards, file }) => {
        openRegister(null);
        const expected = { cash: 10000, card: 5000 }, variance = Object.fromEntries(Object.keys(counted).map((key) => [key, key === 'cash' ? -200 : 0]));
        const { closures } = registerCollections(store.orders);
        if (kind === 'own') await closures.insert(closure({ server_closure_id: 'h1', till_expected: expected, expected, counted, variance,
          breakdowns: { opening_float: { expected_minor: 1000, counted_minor: 1000 } } }));
        const filed = (await closures.findOne('c1').exec())?.toJSON();
        serve([stored(1, { businessDay: today, tillExpected: expected, expected, counted, variance, openingFloatMinor: 1000, correctionsCount: 1,
          corrections: [{ id: 1, correctionId: 'k1', createdAt: `${today}T18:00:00.000Z`, actor: { id: 'user-1', name: 'Ana' }, approver: null, reason: 'Again', ...fix }] })]);
        await mountClosures();
        const id = kind === 'own' ? 'closure-row-c1' : 'earlier-closure-h1';
        await screen.findByTestId(`${id}-corrected`);
        const money = (text: string) => text.replace(/[\d.]+/, (amount) => formatMoney(amount));
        expect(['expected', 'counted', 'variance'].map((cell) => screen.getByTestId(`${id}-${cell}`).textContent)).toEqual(cells.map(money));
        await waitFor(() => expect([value('discrepancy').textContent, detail('discrepancy'), value('cash-close').textContent])
          .toEqual([money(cards[0]), cards[1], money(cards[2])]));
        expect([value('activity').textContent, value('cash-open').textContent, detail('sessions')]).toEqual([money('+90.00'), money('10.00'), '0 open · 1 closed']);
        expect(exported().rows).toMatchObject([{ Closure: '1', Status: 'Corrected', ...file }]);
        expect((await closures.findOne('c1').exec())?.toJSON()).toEqual(filed);
      });
    });

    it('offline writes what is still listed and asks the store nothing', async () => {
      serve([stored(8)]);
      await mountClosures();
      await choosePeriod('yesterday');
      await screen.findByTestId('earlier-closure-h8');
      vi.mocked(useNetworkOnline).mockReturnValue(false);
      fireEvent.click(screen.getByTestId('closures-tab-closed'));
      await screen.findByTestId('earlier-closures-offline');
      const asked = vi.mocked(fetch).mock.calls.length;
      expect(numbers(exported())).toEqual(['8']);
      expect(fetch).toHaveBeenCalledTimes(asked);
    });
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

describe('the header stands still above the list', () => {
  const { clientWidth, clientHeight } = document.documentElement;
  afterEach(() => setWindowWidth(clientWidth, clientHeight));
  const headerIds = ['closures-header', 'closures-back', 'closures-register', 'closures-filters', 'closures-export'];
  const listIds = ['closures-stats', 'closures-tabs', 'closures-table'];
  const inScroll = (id: string) => screen.getByTestId('closures-scroll').contains(screen.getByTestId(id));
  async function mountAt(width: number, height: number) {
    setWindowWidth(width, height);
    if (width < 600) vi.mocked(useFrameMenu).mockReturnValue(() => {});
    await registerCollections(store.orders).closures.insert(shortClosure());
    await mountClosures();
    await screen.findByTestId('closure-row-c1');
  }

  it.each([[375, 812], [1280, 800], [375, 480]])('at %i x %i only the figures and the list are in the scroller', async (width, height) => {
    await mountAt(width, height);
    expect(headerIds.filter(inScroll)).toEqual([]);
    expect(listIds.filter(inScroll)).toEqual(listIds);
    expect(screen.getByTestId('reports-scroll').style.display).toBe('none');
  });

  it.each([[800, 400], [800, 479]])('at %i x %i header and list are in one scroller', async (width, height) => {
    await mountAt(width, height);
    expect([...headerIds, ...listIds].filter(inScroll)).toEqual([...headerIds, ...listIds]);
  });

  it('the export note and the export error stand outside the scroller', async () => {
    const yesterday = dayBefore(localDay(new Date()));
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url) => new Response(JSON.stringify(String(url).includes(`to=${yesterday}`) ? {
      closures: [{ closureId: 'h8', number: 8, businessDay: yesterday, registerId: 'register-1', openedAt: `${yesterday}T09:00:00Z`,
        closedAt: `${yesterday}T18:00:00Z`, periodSalesTotalMinor: 900, counted: { cash: 900 }, tillExpected: { cash: 1000 } }],
      more: true } : { closures: [], more: false }))));
    await mountAt(1280, 800);
    fireEvent.click(screen.getByTestId('closures-period'));
    fireEvent.click(await screen.findByTestId('closures-period-yesterday'));
    await screen.findByTestId('earlier-closures-more');
    fireEvent.click(screen.getByTestId('closures-export'));
    expect(inScroll('closures-export-note')).toBe(false);
    vi.mocked(downloadCsv).mockImplementationOnce(() => { throw new Error('Download failed'); });
    fireEvent.click(screen.getByTestId('closures-export'));
    expect(inScroll('closures-export-error')).toBe(false);
  });

  it('a filter, a tab and turning the phone keep the same header and rows', async () => {
    await mountAt(375, 812);
    const kept = ['closures-header', 'closures-filters', 'closures-stats'].map((id) => screen.getByTestId(id));
    const expectKept = () => expect(kept.map((node) => node.isConnected)).toEqual([true, true, true]);
    fireEvent.click(screen.getByTestId('closures-period'));
    fireEvent.click(await screen.findByTestId('closures-period-yesterday'));
    await waitFor(() => expect(screen.queryByTestId('closure-row-c1')).toBeNull());
    fireEvent.click(screen.getByTestId('closures-tab-closed'));
    expectKept();
    act(() => setWindowWidth(812, 375));
    expect(inScroll('closures-header')).toBe(true);
    expectKept();
  });

  it('an open register choice stays open when a closure arrives', async () => {
    await mountAt(1280, 800);
    fireEvent.click(screen.getByTestId('closures-register'));
    const menu = await screen.findByTestId('closures-register-menu');
    await act(async () => { await registerCollections(store.orders).closures.insert(closure({ id: 'c2', session_id: 'session-2', number: 2 })); });
    await screen.findByTestId('closure-row-c2');
    expect(screen.getByTestId('closures-register-menu')).toBe(menu);
  });

  it('a keyboard that shortens the window under an open closure leaves the list as it is until it closes', async () => {
    await mountAt(375, 812);
    fireEvent.click(screen.getByTestId('closure-row-c1-open'));
    await screen.findByTestId('closure-sheet');
    act(() => setWindowWidth(375, 400));
    expect(inScroll('closures-header')).toBe(false);
    fireEvent.click(screen.getByTestId('closure-done'));
    await waitFor(() => expect(inScroll('closures-header')).toBe(true));
  });
});
