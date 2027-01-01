// @vitest-environment jsdom
// @ts-expect-error no @types/react-dom in this Expo/React Native app
import { createPortal } from 'react-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PortalHost } from '@tallyui/primitives';
import type { Closure } from '@tallyui/pos';
import ReportsScreen from '../components/reports-screen';
import { ClosuresTabs } from '../components/closures-tabs';
import { closureContext } from '../components/register-close';
import { rememberApprover } from '../lib/approval';
import { rememberCashierName } from '../lib/cashiers';
import { dayBefore } from '../lib/closure-history';
import { printXReport } from '../lib/closure-print';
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
// `unread` stands for the moment before the sent commands are read.
const sent = vi.hoisted(() => ({ unread: false }));
vi.mock('../lib/use-applied-closures', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/use-applied-closures')>();
  return { ...actual, useAppliedClosures: (...args: Parameters<typeof actual.useAppliedClosures>) => {
    const ids = actual.useAppliedClosures(...args);
    return sent.unread ? null : ids;
  } };
});
vi.mock('../lib/closure-print', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/closure-print')>(), printXReport: vi.fn(),
}));

const session = { id: 's1', register_id: 'register-1', status: 'open', opened_at_gmt: '2026-09-11T08:00:00Z',
  opened_by: 'ana@store.test', expected_float_minor: 1000, counted_float_minor: 1000, opening_variance_minor: 0 };

let n = 0;
let baseUrl: string;
let store: Awaited<ReturnType<typeof openOrderStore>>;
// react-native-web keeps the class names off the DOM in jsdom, so they are read from the component.
type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null; alternate: Fiber | null };
function classes(node: Element) {
  const keys = Object.keys(node);
  const host = (node as unknown as Record<string, Fiber>)[keys.find((name) => name.startsWith('__reactFiber$'))!];
  const props = (node as unknown as Record<string, unknown>)[keys.find((name) => name.startsWith('__reactProps$'))!];
  const current = host.alternate && host.alternate.memoizedProps === props ? host.alternate : host;
  for (let fiber = current.return; fiber && typeof fiber.type !== 'string'; fiber = fiber.return) {
    const value = fiber.memoizedProps?.className;
    if (value) return value.split(/\s+/);
  }
  return [];
}

beforeEach(async () => {
  sent.unread = false;
  vi.mocked(useNetworkOnline).mockReturnValue(true);
  baseUrl = `https://closures-tabs-${++n}.test`;
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  // Earlier closures read the store's list; Today never asks for it, and any ask finds nothing.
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
async function mountClosures() {
  saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
  const view = render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
  fireEvent.click(await screen.findByTestId('register-strip-open-closures'));
  await screen.findByTestId('closures-view');
  return view;
}
const follows = (first: HTMLElement, second: HTMLElement) =>
  !!(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

describe('Closures tabs and the open session row', () => {
  it('draws only the chosen tab as chosen, and reports a press on another tab once', () => {
    const onChange = vi.fn();
    const ids = ['all', 'open', 'closed'] as const;
    const view = render(<ClosuresTabs value="all" onChange={onChange} count={2} />);
    const list = screen.getByRole('tablist', { name: 'Sessions' });
    expect(within(list).getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['All', 'Open', 'Closed']);
    expect(classes(list)).toContain('w-auto');
    expect(classes(list)).not.toContain('w-full');
    expect(within(screen.getByTestId('closures-tabs')).getByTestId('closures-count').textContent).toBe('2 sessions');
    expect(within(list).queryByTestId('closures-count')).toBeNull();
    for (const [index, chosen] of ids.entries()) {
      view.rerender(<ClosuresTabs value={chosen} onChange={onChange} count={2} />);
      for (const id of ids) {
        const tab = screen.getByTestId(`closures-tab-${id}`);
        expect(tab.getAttribute('aria-selected')).toBe(String(id === chosen));
        expect(classes(tab).includes('border-primary')).toBe(id === chosen);
        expect(classes(tab)).toEqual(expect.arrayContaining(['flex-none', 'min-h-11']));
        expect(classes(tab)).not.toContain('flex-1');
      }
      onChange.mockClear();
      fireEvent.click(screen.getByTestId(`closures-tab-${chosen}`));
      expect(onChange).not.toHaveBeenCalled();
      const other = ids[(index + 1) % 3];
      fireEvent.click(screen.getByTestId(`closures-tab-${other}`));
      expect(onChange.mock.calls).toEqual([[other]]);
    }
  });

  it('All lists the open session under Today, ahead of today\'s closures, and counts both', async () => {
    await registerCollections(store.orders).closures.insert(closure());
    await mountClosures();
    const row = await screen.findByTestId('closure-row-c1');
    expect(screen.getByTestId('closures-tab-all').getAttribute('aria-selected')).toBe('true');
    const table = screen.getByTestId('closures-table');
    const open = within(table).getByTestId('closures-open-session');
    expect(follows(within(table).getByTestId(`closures-table-day-${localDay(new Date())}`), open)).toBe(true);
    expect(follows(open, row)).toBe(true);
    expect(screen.getByTestId('closures-open-session-title').textContent).toContain('Open · Register 1');
    expect(screen.getByTestId('closures-open-session-detail').textContent).toContain('since ');
    expect(screen.getByTestId('closures-open-session-detail').textContent).toContain(' · ana@store.test · 2 sales');
    const { formatMoney } = closureContext('EUR', { name: 'Test shop' });
    expect(screen.getByTestId('closures-open-session-expected').textContent).toBe(formatMoney('40.00'));
    expect(screen.getByTestId('closures-count').textContent).toBe('2 sessions');
    expect(follows(screen.getByTestId('closures-filters'), screen.getByTestId('closures-tabs'))).toBe(true);
    expect(follows(screen.getByTestId('closures-tabs'), table)).toBe(true);
  });

  it('Sessions shows the closed count while more pages remain, except on Open', async () => {
    const own = closure();
    await registerCollections(store.orders).closures.insert(own);
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url) => {
      const more = !String(url).includes('before=');
      const number = more ? 7 : 6;
      return new Response(JSON.stringify({ closures: [{ closureId: `h${number}`, number, businessDay: own.business_day,
        openedAt: own.opened_at, closedAt: own.closed_at, periodSalesTotalMinor: 900 }], more }));
    }));
    await mountClosures();
    await screen.findByTestId('closure-row-c1');
    await screen.findByTestId('earlier-closure-h7');
    const detail = screen.getByTestId('closures-stat-sessions-detail');
    expect(detail.textContent).toBe('2 loaded · more to load');
    fireEvent.click(screen.getByTestId('closures-tab-open'));
    expect(detail.textContent).toBe('1 open · 0 closed');
    fireEvent.click(screen.getByTestId('closures-tab-all'));
    fireEvent.click(await screen.findByTestId('earlier-closures-more'));
    await screen.findByTestId('earlier-closure-h6');
    expect(detail.textContent).toBe('1 open · 3 closed');
  });

  it('offline, All and Closed hide the count while Open counts the local session', async () => {
    vi.mocked(useNetworkOnline).mockReturnValue(false);
    await mountClosures();
    expect(screen.getByTestId('earlier-closures-offline')).toBeTruthy();
    expect(screen.getByTestId('closures-stat-sessions-detail').textContent).toBe('');
    expect(screen.queryByTestId('closures-count')).toBeNull();
    fireEvent.click(screen.getByTestId('closures-tab-closed'));
    expect(screen.getByTestId('earlier-closures-offline')).toBeTruthy();
    expect(screen.queryByTestId('closures-count')).toBeNull();
    fireEvent.click(screen.getByTestId('closures-tab-open'));
    expect(screen.queryByTestId('earlier-closures-offline')).toBeNull();
    expect(screen.getByTestId('closures-count').textContent).toBe('1 session');
  });

  it('restores the count on All when the till comes back online', async () => {
    vi.mocked(useNetworkOnline).mockReturnValue(false);
    await registerCollections(store.orders).closures.insert(closure());
    const view = await mountClosures();
    await screen.findByTestId('closure-row-c1');
    expect(screen.queryByTestId('closures-count')).toBeNull();
    vi.mocked(useNetworkOnline).mockReturnValue(true);
    view.rerender(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    expect(screen.queryByTestId('earlier-closures-offline')).toBeNull();
    expect(screen.getByTestId('closures-count').textContent).toBe('2 sessions');
  });

  it('says after 30 seconds that a store that never answers did not load, and Retry reads again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      const own = closure();
      const silent = vi.fn<typeof fetch>(() => new Promise(() => {}));
      vi.stubGlobal('fetch', silent);
      await mountClosures();
      await waitFor(() => expect(silent.mock.calls.some(([url]) => String(url).includes('/closures?'))).toBe(true));
      expect(screen.queryByTestId('earlier-closures-error')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(screen.getByTestId('earlier-closures-error').textContent).toBe('Could not load closures');
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ closures: [{ closureId: 'h7', number: 7, businessDay: own.business_day,
        openedAt: own.opened_at, closedAt: own.closed_at, periodSalesTotalMinor: 900 }], more: false })));
      fireEvent.click(screen.getByTestId('earlier-closures-retry'));
      expect(await screen.findByTestId('earlier-closure-h7')).toBeTruthy();
    } finally { vi.useRealTimers(); }
  });

  it('Open shows only the open session, without Export CSV or earlier closures', async () => {
    await registerCollections(store.orders).closures.insert(closure());
    await mountClosures();
    await screen.findByTestId('closure-row-c1');
    fireEvent.click(screen.getByTestId('closures-tab-open'));
    await waitFor(() => expect(screen.queryByTestId('closure-row-c1')).toBeNull());
    expect(screen.getByTestId('closures-open-session')).toBeTruthy();
    expect(screen.getByTestId('closures-tab-open').getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByTestId('closures-export')).toBeNull();
    expect(screen.queryByTestId('earlier-closures-heading')).toBeNull();
    expect(screen.queryByTestId('earlier-closures-table')).toBeNull();
    expect(screen.getByTestId('closures-count').textContent).toBe('1 session');
  });

  it('Open hides earlier closures even over a period that covers earlier days', async () => {
    const [today, yesterday] = [localDay(new Date()), dayBefore(localDay(new Date()))];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ closures: [{ closureId: 'h7', number: 7,
      businessDay: yesterday, openedAt: new Date(Date.now() - 26 * 3600e3).toISOString(),
      closedAt: new Date(Date.now() - 24 * 3600e3).toISOString(), periodSalesTotalMinor: 900,
      counted: { cash: 900 }, tillExpected: { cash: 900 } }], more: false }))));
    await mountClosures();
    fireEvent.click(screen.getByTestId('closures-period'));
    const day = (d: string) => screen.queryByTestId(`closures-period-calendar-day-${d}`);
    if (!day(yesterday)) fireEvent.click(screen.getByTestId('closures-period-calendar-prev'));
    fireEvent.click(day(yesterday)!);
    if (!day(today)) fireEvent.click(screen.getByTestId('closures-period-calendar-next'));
    fireEvent.click(day(today)!);
    fireEvent.click(screen.getByTestId('closures-period-apply'));
    expect(within(await screen.findByTestId('earlier-closures-table')).getByTestId('earlier-closure-h7')).toBeTruthy();
    expect(screen.getByTestId('earlier-closures-heading')).toBeTruthy();
    expect(screen.getByTestId('closures-export')).toBeTruthy();
    fireEvent.click(screen.getByTestId('closures-tab-open'));
    await waitFor(() => expect(screen.queryByTestId('earlier-closures-table')).toBeNull());
    expect(screen.queryByTestId('closures-export')).toBeNull();
    for (const id of ['heading', 'loading', 'more', 'empty', 'error']) expect(screen.queryByTestId(`earlier-closures-${id}`)).toBeNull();
    expect(screen.getByTestId('closures-open-session')).toBeTruthy();
    expect(screen.getByTestId('closures-count').textContent).toBe('1 session');
  });

  describe('yesterday and today together', () => {
    const [today, yesterday] = [localDay(new Date()), dayBefore(localDay(new Date()))];
    const stored = { closureId: 'h7', number: 7, businessDay: yesterday, openedAt: new Date(Date.now() - 26 * 3600e3).toISOString(),
      closedAt: new Date(Date.now() - 24 * 3600e3).toISOString(), periodSalesTotalMinor: 900, counted: { cash: 900 }, tillExpected: { cash: 900 } };
    /** Answers the read of both days with `answer`; a read of one day finds nothing. */
    const bothDays = async (answer: () => Response | Promise<Response>) => {
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url) => String(url).includes(`from=${yesterday}`) ? answer()
        : new Response(JSON.stringify({ closures: [], more: false }))));
      await mountClosures();
      fireEvent.click(screen.getByTestId('closures-period'));
      const day = (d: string) => screen.queryByTestId(`closures-period-calendar-day-${d}`);
      if (!day(yesterday)) fireEvent.click(screen.getByTestId('closures-period-calendar-prev'));
      fireEvent.click(day(yesterday)!);
      if (!day(today)) fireEvent.click(screen.getByTestId('closures-period-calendar-next'));
      fireEvent.click(day(today)!);
      fireEvent.click(screen.getByTestId('closures-period-apply'));
    };
    const found = (...closures: object[]) => () => new Response(JSON.stringify({ closures, more: false }));
    const earlier = (id: string) => screen.queryByTestId(`earlier-closures-${id}`);
    const noOwnText = () => expect(screen.queryByTestId('closures-empty')).toBeNull();

    it('with none at all says so once, for the period, after Loading…', async () => {
      openRegister(null);
      let answer!: (value: Response) => void;
      await bothDays(() => new Promise<Response>((resolve) => { answer = resolve; }));
      expect((await screen.findByTestId('earlier-closures-loading')).textContent).toBe('Loading…');
      expect(earlier('empty')).toBeNull();
      noOwnText();
      answer(found()());
      await screen.findByTestId('earlier-closures-empty');
      expect(screen.getAllByText(/^No .*closures/).map((text) => text.textContent)).toEqual(['No closures in this period']);
      expect(earlier('heading')).toBeNull();
    });

    it('with only a closure from the store lists it without a heading or an empty text', async () => {
      openRegister(null);
      await bothDays(found(stored));
      await screen.findByTestId('earlier-closure-h7');
      for (const id of ['heading', 'empty']) expect(earlier(id)).toBeNull();
      noOwnText();
    });

    it('with a failed read shows the error and Retry, never an empty text', async () => {
      openRegister(null);
      await bothDays(() => new Response('{}', { status: 500 }));
      await screen.findByTestId('earlier-closures-error');
      expect(earlier('retry')).toBeTruthy();
      for (const id of ['heading', 'empty']) expect(earlier(id)).toBeNull();
      noOwnText();
    });

    it('offline keeps the heading and Unavailable offline, without an empty text', async () => {
      openRegister(null);
      vi.mocked(useNetworkOnline).mockReturnValue(false);
      await bothDays(found());
      await waitFor(() => expect(earlier('heading')?.textContent).toBe('Other tills and earlier days'));
      expect(earlier('offline')?.textContent).toBe('Unavailable offline');
      expect(earlier('empty')).toBeNull();
      noOwnText();
    });

    it('with an own closure or the open session listed has no empty text; Closed without a closure has the period\'s', async () => {
      await bothDays(found());
      await waitFor(() => expect(earlier('loading')).toBeNull());
      expect(screen.getByTestId('closures-open-session')).toBeTruthy();
      for (const id of ['heading', 'empty']) expect(earlier(id)).toBeNull();
      noOwnText();
      fireEvent.click(screen.getByTestId('closures-tab-closed'));
      expect((await screen.findByTestId('earlier-closures-empty')).textContent).toBe('No closures in this period');
      noOwnText();
      await registerCollections(store.orders).closures.insert(closure());
      await screen.findByTestId('closure-row-c1');
      for (const id of ['heading', 'empty']) expect(earlier(id)).toBeNull();
      noOwnText();
    });

    it.each([
      ['an own closure of yesterday the store lacks', yesterday, false, 'No closures yet today'],
      ['the same closure with an applied command', yesterday, true, 'No closures in this period'],
      ['the same closure before the sent commands are read', yesterday, null, 'No closures in this period'],
      ['an unsent closure from before the period', dayBefore(yesterday), false, 'No closures in this period'],
    ])('with %s and an empty answer', async (_, day, applied, text) => {
      openRegister(null);
      sent.unread = applied === null;
      const { closures, commands } = registerCollections(store.orders);
      await closures.insert(closure({ id: 'c0', business_day: day }));
      const at = new Date().toISOString();
      if (applied) await commands.insert({ key: 'closure.submit:c0', registerId: 'register-1', seq: 1, commandId: 'close-c0',
        type: 'register.closure.submit', version: 1, payload: { closureId: 'c0' }, createdAt: at, updatedAt: at, syncStatus: 'applied' });
      await bothDays(found());
      await waitFor(() => expect(earlier('loading')).toBeNull());
      await waitFor(() => expect(screen.getAllByText(/^No .*closures/).map((line) => line.textContent)).toEqual([text]));
    });
  });

  it('Closed shows only the closures, with Export CSV', async () => {
    await registerCollections(store.orders).closures.insert(closure());
    await mountClosures();
    await screen.findByTestId('closure-row-c1');
    fireEvent.click(screen.getByTestId('closures-tab-closed'));
    await waitFor(() => expect(screen.queryByTestId('closures-open-session')).toBeNull());
    expect(screen.getByTestId('closure-row-c1')).toBeTruthy();
    expect(screen.getByTestId('closures-export')).toBeTruthy();
    expect(screen.getByTestId('closures-count').textContent).toBe('1 session');
  });

  it('with no closure today, All still shows the open session under its own Today header', async () => {
    await mountClosures();
    const open = await screen.findByTestId('closures-open-session');
    const day = `closures-table-day-${localDay(new Date())}`;
    expect(screen.getByTestId(`${day}-label`).textContent).toBe('Today');
    expect(screen.queryByTestId(`${day}-total`)).toBeNull();
    expect(follows(screen.getByTestId(day), open)).toBe(true);
    expect(screen.queryByTestId('closures-empty')).toBeNull();
    expect(screen.getByTestId('closures-count').textContent).toBe('1 session');
  });

  it('without an open session All has no session row, and Open says so', async () => {
    openRegister(null);
    await registerCollections(store.orders).closures.insert(closure());
    await mountClosures();
    await screen.findByTestId('closure-row-c1');
    expect(screen.queryByTestId('closures-open-session')).toBeNull();
    fireEvent.click(screen.getByTestId('closures-tab-open'));
    expect((await screen.findByTestId('closures-open-empty')).textContent).toBe('No open session');
    expect(screen.getByTestId('closures-count').textContent).toBe('0 sessions');
  });

  it.each([
    ['another cashier by the remembered name', 'ana@store.test', 'Ana Silva'],
    ['the signed-in cashier as the register panel does', 'admin@store.test', 'admin@store.test'],
    ['nobody when the opener is unknown', undefined, null],
  ])('Print X-report names %s, and hands over the movements', async (_name, openedBy, openedByName) => {
    rememberCashierName(localStorage, baseUrl, 'ana@store.test', 'Ana Silva');
    openRegister({ ...session, opened_by: openedBy as string });
    const { register } = useRegister();
    const movements = [{ id: 'm1', session_id: 's1', type: 'paid_in', amountMinor: 500, reason: 'Change' }] as typeof register.movements;
    vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...register, movements } });
    await mountClosures();
    fireEvent.click(await screen.findByTestId('closures-open-session-print'));
    await waitFor(() => expect(printXReport).toHaveBeenCalledTimes(1));
    expect(vi.mocked(printXReport).mock.calls[0][0]).toMatchObject({ openedByName, movements });
  });

  it('Print X-report prints the open session, and a failed print shows its message', async () => {
    vi.mocked(printXReport).mockResolvedValueOnce(undefined);
    await mountClosures();
    fireEvent.click(await screen.findByTestId('closures-open-session-print'));
    await waitFor(() => expect(printXReport).toHaveBeenCalledTimes(1));
    expect(vi.mocked(printXReport).mock.calls[0][0]).toMatchObject({ session: { id: 's1', status: 'open' },
      expected: { cash: 4000 }, salesCount: 2, registerName: 'Register 1' });
    await waitFor(() => expect(screen.getByTestId('closures-open-session-print').textContent).toContain('Print X-report'));
    vi.mocked(printXReport).mockRejectedValueOnce(new Error('Printer is offline'));
    fireEvent.click(screen.getByTestId('closures-open-session-print'));
    expect((await screen.findByTestId('closures-open-session-print-error')).textContent).toBe('Printer is offline');
    expect(within(screen.getByTestId('closures-open-session')).getByTestId('closures-open-session-print-error')).toBeTruthy();
  });

  it('a counting session shows Counting and offers no print', async () => {
    openRegister({ ...session, status: 'counting' });
    await mountClosures();
    expect((await screen.findByTestId('closures-open-session-title')).textContent).toContain('Counting · Register 1');
    expect(screen.queryByTestId('closures-open-session-print')).toBeNull();
  });

  it('names a remembered cashier in the list, the filter and the open session, and keeps an unknown email', async () => {
    rememberCashierName(localStorage, baseUrl, 'ana@store.test', 'Ana Diaz');
    const closures = registerCollections(store.orders).closures;
    await closures.insert(closure({ closed_by: 'ana@store.test', breakdowns: { closed_by_name: 'ana@store.test' } }));
    await closures.insert(closure({ id: 'c2', number: 2, closed_by: 'ben@store.test', breakdowns: { closed_by_name: 'ben@store.test' } }));
    await mountClosures();
    expect((await screen.findByTestId('closure-row-c1-cashier')).textContent).toBe('Ana Diaz');
    expect(screen.getByTestId('closure-row-c2-cashier').textContent).toBe('ben@store.test');
    expect(screen.getByTestId('closures-open-session-detail').textContent).toContain(' · Ana Diaz · 2 sales');
    // Only the shown words change: the file keeps the text the closure stored.
    fireEvent.click(screen.getByTestId('closures-export'));
    const csv = vi.mocked(downloadCsv).mock.calls[0][1];
    expect(csv).toContain('"ana@store.test"');
    expect(csv).not.toContain('Ana Diaz');
    fireEvent.click(screen.getByTestId('closures-cashier'));
    expect(screen.getByTestId('closures-cashier-option-ben@store.test').textContent).toBe('ben@store.test');
    expect(screen.getAllByText('Ana Diaz', { selector: '[data-testid^="closures-cashier-option-"] *' })).toHaveLength(1);
    fireEvent.click(screen.getByTestId('closures-cashier-option-ana@store.test'));
    await waitFor(() => expect(screen.queryByTestId('closure-row-c2')).toBeNull());
    expect(screen.getByTestId('closure-row-c1')).toBeTruthy();
    expect(screen.getByTestId('closures-open-session')).toBeTruthy();
    expect(screen.getByTestId('closures-cashier').textContent).toBe('Ana Diaz');
  });

  it('names the closers of the store\'s closures from the approvers first, then the cashiers, in the file too', async () => {
    rememberCashierName(localStorage, baseUrl, 'ana@store.test', 'Ana Diaz');
    rememberCashierName(localStorage, baseUrl, 'user_mgr', 'Not Mia');
    rememberApprover(localStorage, baseUrl, 'user_mgr', 'Mia Manager');
    const { business_day: businessDay, opened_at: openedAt, closed_at: closedAt } = closure();
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ more: false,
      closures: ['ana@store.test', 'user_mgr'].map((closedBy, index) => ({ closureId: `h${index}`, number: index + 5, businessDay,
        openedAt, closedAt, closedBy, periodSalesTotalMinor: 900, counted: { cash: 900 }, tillExpected: { cash: 900 } })) }))));
    await mountClosures();
    expect((await screen.findByTestId('earlier-closure-h0')).textContent).toContain('Ana Diaz');
    expect(screen.getByTestId('earlier-closure-h1').textContent).toContain('Mia Manager');
    fireEvent.click(await screen.findByTestId('closures-export'));
    const csv = vi.mocked(downloadCsv).mock.calls[0][1];
    expect(csv).toContain('"Ana Diaz"');
    expect(csv).toContain('"Mia Manager"');
  });

  it('choosing another cashier drops the open session opened by someone else', async () => {
    await registerCollections(store.orders).closures.insert(closure({ closed_by: 'user-2', breakdowns: { closed_by_name: 'Ben' } }));
    await mountClosures();
    await screen.findByTestId('closures-open-session');
    fireEvent.click(screen.getByTestId('closures-cashier'));
    fireEvent.click(screen.getByTestId('closures-cashier-option-user-2'));
    await waitFor(() => expect(screen.queryByTestId('closures-open-session')).toBeNull());
    expect(screen.getByTestId('closure-row-c1')).toBeTruthy();
    expect(screen.getByTestId('closures-count').textContent).toBe('1 session');
  });

  const cashierMenu = () => screen.getAllByTestId(/^closures-cashier-option-/).map((option) => option.textContent);

  it('offers the opener before any closure, and choosing them keeps the open session listed', async () => {
    rememberCashierName(localStorage, baseUrl, 'ana@store.test', 'Ana Diaz');
    await mountClosures();
    fireEvent.click(screen.getByTestId('closures-cashier'));
    expect(cashierMenu()).toEqual(['All cashiers', 'Ana Diaz']);
    fireEvent.click(screen.getByTestId('closures-cashier-option-ana@store.test'));
    await waitFor(() => expect(screen.getByTestId('closures-cashier').textContent).toBe('Ana Diaz'));
    expect(screen.getByTestId('closures-open-session-detail').textContent).toContain(' · Ana Diaz · 2 sales');
    expect(screen.getByTestId('closures-count').textContent).toBe('1 session');
  });

  it('offers an opener who also closed once, in name order, whoever is chosen', async () => {
    const closures = registerCollections(store.orders).closures;
    await closures.insert(closure({ closed_by: 'user-2', breakdowns: { closed_by_name: 'Ben' } }));
    await mountClosures();
    await screen.findByTestId('closure-row-c1');
    fireEvent.click(screen.getByTestId('closures-cashier'));
    expect(cashierMenu()).toEqual(['All cashiers', 'ana@store.test', 'Ben']);
    fireEvent.click(screen.getByTestId('closures-cashier-option-user-2'));
    await waitFor(() => expect(screen.queryByTestId('closures-open-session')).toBeNull());
    fireEvent.click(screen.getByTestId('closures-cashier'));
    expect(cashierMenu()).toEqual(['All cashiers', 'ana@store.test', 'Ben']);
    await closures.insert(closure({ id: 'c2', number: 2, closed_by: 'ana@store.test', breakdowns: { closed_by_name: 'Ana Diaz' } }));
    await waitFor(() => expect(cashierMenu()).toEqual(['All cashiers', 'Ana Diaz', 'Ben']));
  });

  it("a closing report names the payment methods a sale's payment changed between", async () => {
    const changed = { order_id: 'o1', sale: 'A-1', payment_id: 'p1', amount_minor: 1000, from_method: 'cash', to_method: 'external',
      by: 'ana@store.test', at: new Date().toISOString() };
    await registerCollections(store.orders).closures.insert(closure({ breakdowns: { tender_corrections: [changed] } }));
    await mountClosures();
    fireEvent.click(await screen.findByTestId('closure-row-c1-open'));
    const sheet = within(await screen.findByTestId('closure-sheet'));
    expect(sheet.getByTestId('closure-tender-changes').textContent).toContain('Cash to Card terminal');
  });

  it.each([['Ana Diaz', 'Ana Diaz'], [null, 'ana@store.test']])('a chosen cashier who left the list (remembered as %s) reads as %s', async (name, shown) => {
    if (name) rememberCashierName(localStorage, baseUrl, 'ana@store.test', name);
    const view = await mountClosures();
    fireEvent.click(screen.getByTestId('closures-cashier'));
    fireEvent.click(screen.getByTestId('closures-cashier-option-ana@store.test'));
    openRegister(null);
    view.rerender(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    expect(await screen.findByTestId('closures-empty')).toBeTruthy();
    expect(screen.getByTestId('closures-cashier').textContent).toBe(shown);
    fireEvent.click(screen.getByTestId('closures-cashier'));
    expect(cashierMenu()).toEqual(['All cashiers', shown]);
  });
});
