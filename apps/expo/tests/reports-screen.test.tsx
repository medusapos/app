// @vitest-environment jsdom
// @ts-expect-error no @types/react-dom in this Expo/React Native app
import { createPortal } from 'react-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { CustomerServiceError, type ServerCapabilities, type StoreOrder, type StoreOrderPage, type SyncContext } from '@tallyui/core';
import { router } from 'expo-router';
import { PortalHost } from '@tallyui/primitives';
import { createOrderBuilder, finalizeOrder, formatClosureDate, type Closure, type PosOrder, type RegisterSession } from '@tallyui/pos';
import ReportsScreen from '../components/reports-screen';
import { AppFrame, useFrameAccountPublisher } from '../components/app-frame';
import { closureContext } from '../components/register-close';
import { RegisterStrip } from '../components/register-strip';
import { StoreSettingsGate } from '../components/till-catalogue-gate';
import { rememberCashierName } from '../lib/cashiers';
import { publishCatalogue, withdrawCatalogue } from '../lib/catalogue-snapshot';
import { dayBefore } from '../lib/closure-history';
import { PRINT_FAILED, SUMMARY_PRINT_FAILED, X_PRINT_FAILED } from '../lib/closure-print';
import { openOrderStore, closeOrderStores, registerCollections } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { createPosConnector } from '../lib/pos-connector';
import { useRegister } from '../lib/register-context';
import { closureDayLabel, downloadCsv, localDay } from '../lib/reports';
import { varianceLabel } from '../lib/reports';
import { login, saveSession } from '../lib/session';
import { SessionProvider, useSession } from '../lib/session-context';
import { saveCachedSettings, type StoreSettings } from '../lib/store-settings';
import { useNetworkOnline } from '../lib/use-network-online';
import { setWindowWidth } from './window-width';

vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: vi.fn(() => true) }));

const route = vi.hoisted(() => ({ pathname: '/reports' }));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('expo-router', () => ({
  Redirect: ({ href }: { href: string }) => <span>redirect:{href}</span>,
  router: { setParams: vi.fn(), replace: vi.fn(), back: vi.fn(), push: vi.fn(), dismissTo: vi.fn(), canGoBack: vi.fn(() => false) }, usePathname: () => route.pathname,
  useLocalSearchParams: () => ({}),
  Stack: { Screen: ({ options }: { options: { title?: string; headerShown?: boolean; headerLeft?: () => ReactNode; headerRight?: () => ReactNode } }) =>
    <><div data-testid="header-left" data-header-shown={String(options.headerShown)} data-title={options.title}>
      {options.headerLeft?.()}</div>
      {/* The stack draws headerRight only when the header shows, outside the screen's main landmark. */}
      {createPortal(<div data-testid="header-right">{options.headerShown && options.headerRight?.()}</div>, document.body)}</> },
}));

function AccountPublisher({ open }: { open: () => void }) {
  useFrameAccountPublisher({ displayName: 'Dana Cole', initials: 'DC', open });
  return null;
}
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn() }));
vi.mock('../lib/register-context', () => ({ useRegister: vi.fn() }));
vi.mock('../lib/session', async (importOriginal) => ({ ...await importOriginal<typeof import('../lib/session')>(), login: vi.fn() }));
vi.mock('react-native', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-native')>();
  return { ...actual, View: (props: React.ComponentProps<typeof actual.View>) =>
    <actual.View {...props} dataSet={{ class: props.className ?? '', ...props.dataSet }} />,
  Text: (props: React.ComponentProps<typeof actual.Text>) =>
    <actual.Text {...props} {...{ dataSet: { class: props.className ?? '' } }} /> };
});
vi.mock('@tallyui/components', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tallyui/components')>();
  return { ...actual, Text: (props: Parameters<typeof actual.Text>[0]) =>
    <actual.Text {...props} {...{ dataSet: { class: props.className } }} /> };
});
const gate = vi.hoisted(() => ({ publishOnce: false, mount: vi.fn(), unmount: vi.fn() }));
vi.mock('../components/till-catalogue-gate', () => ({ StoreSettingsGate: vi.fn(({ session }: Parameters<typeof StoreSettingsGate>[0]) => {
  useEffect(() => {
    gate.mount();
    if (gate.publishOnce) {
      gate.publishOnce = false;
      publishCatalogue({ owner: 'reports', baseUrl: session.baseUrl, status: 'ready', currency: 'EUR',
        traits: createPosConnector().traits.product, products: [] });
    }
    return () => { gate.unmount(); withdrawCatalogue('reports'); };
  }, [session.baseUrl]);
  return <span data-testid="reports-catalogue-gate" />;
}) }));
// The store's orders read for the Refunds card: the real connector with its listOrders and getOrders replaced.
const listOrders = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<StoreOrderPage>>());
const getOrders = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<StoreOrder[]>>());
vi.mock('../lib/pos-connector', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/pos-connector')>();
  return { ...actual, createPosConnector: () => ({ ...actual.createPosConnector(), listOrders, getOrders }) };
});
vi.mock('../lib/reports', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/reports')>(), downloadCsv: vi.fn(),
}));

// jsdom's window is 0 wide, so a report card's sheet shows its phone rows; these tests read its table.
function wideWindow() {
  const { clientWidth, clientHeight } = document.documentElement;
  setWindowWidth(1024, 768);
  onTestFinished(() => setWindowWidth(clientWidth, clientHeight));
}

let n = 0;
let baseUrl: string;
let store: Awaited<ReturnType<typeof openOrderStore>>;
beforeEach(async () => {
  vi.mocked(useNetworkOnline).mockReturnValue(true);
  listOrders.mockReset();
  getOrders.mockReset();
  baseUrl = `https://reports-${++n}.test`;
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  saveCachedSettings(localStorage, baseUrl, {
    storeName: 'Test shop', currency: 'EUR', location: { id: 'loc', name: 'Main', countryCode: 'IE' },
  });
  store = await openOrderStore(baseUrl);
  vi.mocked(useOutboxContext).mockReturnValue({
    orders: store.orders, state: { pending: 0, sending: false }, recent: [], savesInFlight: 0, stuckCommandIds: [],
    record: vi.fn().mockResolvedValue(undefined), flush: vi.fn().mockResolvedValue(undefined),
    requeue: vi.fn().mockResolvedValue(0), discard: vi.fn(), markAttentionHandled: vi.fn().mockResolvedValue(true), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn().mockResolvedValue(false),
  });
  vi.mocked(useRegister).mockReturnValue({ boundRegisterId: 'register-1',
    registers: [{ id: 'register-1', name: 'Register 1' }],
    register: { session: null, expected: {}, salesCount: 0 }, registerName: 'Register 1' } as ReturnType<typeof useRegister>);
});
afterEach(async () => { cleanup(); withdrawCatalogue('sale'); await closeOrderStores(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

function mount(signedIn = true) {
  if (signedIn) saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
  return render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
}
async function settlePresses(view: ReturnType<typeof render>, ui: ReactNode) {
  // react-native-web's Pressable reads onPress in a passive effect. Store-driven renders commit
  // outside act, leaving effects on React's scheduler; rerendering inside act runs them before the press.
  await act(async () => { view.rerender(ui); });
}
function openRegister(status: RegisterSession['status'] = 'open') {
  vi.mocked(useRegister).mockReturnValue({ boundRegisterId: 'register-1',
    registers: [{ id: 'register-1', name: 'Register 1' }], registerName: 'Register 1',
    register: { session: { id: 's1', register_id: 'register-1', store_key: baseUrl, status,
      opened_at_gmt: '2026-09-11T08:00:00Z', expected_float_minor: 1000, counted_float_minor: 1000, opening_variance_minor: 0 },
      expected: { cash: 2500 }, salesCount: 2, movements: [] },
  } as unknown as ReturnType<typeof useRegister>);
}
async function openClosures() {
  fireEvent.click(await screen.findByTestId('register-strip-open-closures'));
  await screen.findByTestId('closures-view');
}
function order(totalMinor: number, method: 'cash' | 'external', overrides: Partial<PosOrder> = {}): PosOrder {
  const builder = createOrderBuilder({ currency: overrides.currency ?? 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount: totalMinor, currency: overrides.currency ?? 'EUR' } });
  builder.addPayment({ method, amountMinor: totalMinor });
  return { ...finalizeOrder(builder.getSnapshot()), createdAt: new Date().toISOString(), syncStatus: 'applied', ...overrides };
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

describe('register strip', () => {
  describe('status detail and no-sale note', () => {
    const now = '2026-12-11T14:30:00Z';
    const yesterday = '2026-12-11T12:00:00Z';
    const ctx = { ...closureContext('EUR', { name: 'Test shop' }), timezone: 'Australia/Sydney' };
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(now));
    });
    afterEach(() => { vi.useRealTimers(); });

    it.each([
      [{ closed_by_name: 'Ben' }, 'Ben'], [{}, 'Cashier'],
    ] as const)('shows the closed time and cashier for %j', (breakdowns, name) => {
      const lastClosure = closure({ closed_at: yesterday, breakdowns });
      render(<RegisterStrip register={{ ...useRegister().register, lastClosure }} ctx={ctx} />);
      expect(screen.getByTestId('register-strip-since').textContent)
        .toBe(`Closed ${formatClosureDate(lastClosure.closed_at, ctx).time} · ${name}`);
    });

    it.each([
      ['ana@store.test', 'Ana Diaz'], ['ben@store.test', 'ben@store.test'], ['Ana (stored)', 'Ana (stored)'], [undefined, 'Cashier'],
    ])('names the closer of a closed register, stored as %s: %s', (stored, name) => {
      rememberCashierName(localStorage, baseUrl, 'ana@store.test', 'Ana Diaz');
      const lastClosure = closure({ closed_at: yesterday, closed_by: stored?.includes('@') ? stored : 'ana@store.test',
        breakdowns: stored ? { closed_by_name: stored } : {} });
      vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...useRegister().register, lastClosure } });
      mount();
      expect(screen.getByTestId('register-strip-since').textContent).toMatch(/^Closed /);
      expect(screen.getByTestId('register-strip-since').textContent?.split(' · ')[1]).toBe(name);
    });

    it('omits the closed line without a last closure', () => {
      render(<RegisterStrip register={useRegister().register} ctx={ctx} />);
      expect(screen.queryByTestId('register-strip-since')).toBeNull();
    });

    it.each([yesterday, '2026-12-11T13:15:00Z'])('shows a weekday only for an earlier local day: %s', (openedAt) => {
      openRegister();
      const { register } = useRegister();
      const session = { ...register.session!, opened_at_gmt: openedAt, opened_by: 'Ana' };
      render(<RegisterStrip register={{ ...register, session }} ctx={ctx} />);
      const line = screen.getByTestId('register-strip-since').textContent;
      if (openedAt === yesterday) {
        const weekday = new Intl.DateTimeFormat(ctx.locale, { weekday: 'short', timeZone: ctx.timezone }).format(new Date(openedAt));
        expect(line).toBe(`since ${weekday} ${formatClosureDate(openedAt, ctx).time} · Ana`);
      } else expect(line).toMatch(/^since \d/);
    });

    it.each([yesterday, '2026-12-08T14:30:00Z'])('labels the last closure by its local day: %s', (closedAt) => {
      render(<RegisterStrip register={{ ...useRegister().register, lastClosure: closure({ closed_at: closedAt }) }} ctx={ctx} />);
      const line = screen.getByTestId('register-strip-last-closure').textContent;
      if (closedAt === yesterday) expect(line).toContain('Yesterday');
      else {
        expect(line).toContain(closureDayLabel(formatClosureDate(closedAt, ctx).date_ymd, formatClosureDate(now, ctx).date_ymd, ctx.locale));
        expect(line).not.toMatch(/Today|Yesterday/);
      }
    });

    it.each([
      [1, 0, false, '1 no-sale'], [2, 0, false, '2 no-sales'], [0, 0, false, null], [2, 0, true, null],
      [0, 1, false, '1 void'], [0, 3, false, '3 voids'], [2, 1, false, '2 no-sales · 1 void'],
      [1, 2, true, null], [0, undefined, false, null],
    ] as const)('shows the note for noSales %i, voids %s, blind %s: %s', (noSales, voids, blind, expected) => {
      openRegister();
      const zero = { count: 0, amountMinor: 0 };
      const terms = { floatMinor: 0, cashSales: zero, cashRefunds: zero, lateCashRefunds: zero, paidIn: zero,
        paidOut: zero, noSales, ...(voids === undefined ? {} : { voids }), otherTenders: {}, sessionSalesMinor: 0, expected: { cash: 0 } };
      render(<RegisterStrip register={{ ...useRegister().register, terms, blind }} ctx={ctx} />);
      const note = screen.queryByTestId('register-strip-note');
      if (expected === null) expect(note).toBeNull();
      else expect(note?.textContent).toBe(expected);
    });
  });

  it('shows the open session and formatted drawer equation', () => {
    vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: {
      session: { status: 'open', opened_at_gmt: '2026-09-11T08:00:00Z', opened_by: 'Ana' },
      terms: { floatMinor: 1000, cashSales: { amountMinor: 3000, count: 2 },
        cashRefunds: { amountMinor: 0, count: 0 }, lateCashRefunds: { amountMinor: 0, count: 0 },
        paidIn: { amountMinor: 0, count: 0 },
        paidOut: { amountMinor: 0, count: 0 }, noSales: 0, otherTenders: {}, sessionSalesMinor: 3000,
        expected: { cash: 4000 } },
      lastClosure: null, blind: false, expected: {}, movements: [],
    } } as unknown as ReturnType<typeof useRegister>);
    mount();
    const ctx = closureContext('EUR', { name: 'Test shop' });
    expect(screen.getByTestId('register-strip-status').textContent).toBe('Open');
    expect(screen.getByTestId('register-strip-since').textContent).toMatch(/^since /);
    expect(screen.getByTestId('register-strip-since').textContent).toContain(' · Ana');
    expect(screen.getByTestId('register-strip-float').textContent).toContain(ctx.formatMoney('10.00'));
    expect(screen.getByTestId('register-strip-cash-sales').textContent).toContain('Cash sales · 2');
    expect(screen.getByTestId('register-strip-cash-sales').textContent).toContain(ctx.formatMoney('30.00'));
    expect(screen.getByTestId('register-strip-expected').textContent).toContain(ctx.formatMoney('40.00'));
    expect(screen.queryByTestId('register-strip-cash-refunds')).toBeNull();
    expect(within(screen.getByTestId('register-strip')).getByTestId('reports-x-print')).toBeTruthy();
  });

  it('keeps the bound register and remembered opener names when switching to yesterday', async () => {
    openRegister();
    const { register } = useRegister();
    const email = 'ana@store.test';
    rememberCashierName(localStorage, baseUrl, email, 'Ana Diaz');
    vi.mocked(useRegister).mockReturnValue({ ...useRegister(), registerName: 'Front counter',
      registers: [{ id: 'register-1', name: 'Front counter' }],
      register: { ...register, session: { ...register.session!, opened_by: email } } });
    mount();
    expect(screen.getByTestId('register-strip-name').textContent).toBe('Front counter');
    const line = screen.getByTestId('register-strip-since').textContent;
    expect(line).toMatch(/ · Ana Diaz$/);
    expect(line).not.toContain(email);

    fireEvent.click(await screen.findByTestId('sales-filter-period'));
    fireEvent.click(await screen.findByTestId('sales-filter-period-yesterday'));
    expect(screen.getByTestId('sales-filter-period-preset').textContent).toBe('Yesterday');
    expect(screen.getByTestId('register-strip-name').textContent).toBe('Front counter');
    expect(screen.getByTestId('register-strip-since').textContent).toBe(line);
  });

  it('falls back to Register and the opener email when names are missing', () => {
    openRegister();
    const { register } = useRegister();
    vi.mocked(useRegister).mockReturnValue({ ...useRegister(), registerName: null,
      register: { ...register, session: { ...register.session!, opened_by: 'ana@store.test' } } });
    mount();
    expect(screen.getByTestId('register-strip-name').textContent).toBe('Register');
    expect(screen.getByTestId('register-strip-since').textContent).toMatch(/ · ana@store\.test$/);
  });

  it.each([390, 1024])('keeps drawer signs inside terms only on phones at %i px', (width) => {
    const { clientWidth, clientHeight } = document.documentElement;
    setWindowWidth(width);
    onTestFinished(() => setWindowWidth(clientWidth, clientHeight));
    openRegister();
    const ctx = closureContext('EUR', { name: 'Test shop' });
    const terms = { floatMinor: 1000, cashSales: { amountMinor: 3000, count: 2 },
      cashRefunds: { amountMinor: 500, count: 1 }, lateCashRefunds: { amountMinor: 0, count: 0 },
      paidIn: { amountMinor: 200, count: 1 }, paidOut: { amountMinor: 100, count: 1 },
      noSales: 0, otherTenders: {}, sessionSalesMinor: 3000, expected: { cash: 3600 } };
    render(<RegisterStrip register={{ ...useRegister().register, terms }} ctx={ctx} />);
    const equation = screen.getByTestId('register-strip-equation');
    const rows = [
      ['float', '', 'Opening float', '10.00'],
      ['cash-sales', '+', 'Cash sales · 2', '30.00'],
      ['cash-refunds', '−', 'Cash refunds · 1', '5.00'],
      ['paid-in', '+', 'Paid in · 1', '2.00'],
      ['paid-out', '−', 'Paid out · 1', '1.00'],
      ['expected', '=', 'Expected', '36.00'],
    ] as const;
    for (const [key, sign, label, amount] of rows) {
      const term = within(equation).getByTestId(`register-strip-${key}`);
      expect(term.textContent).toBe((width === 390 ? sign : '') + label + ctx.formatMoney(amount));
    }
    expect(equation.textContent).toBe(rows.map(([, sign, label, amount]) => sign + label + ctx.formatMoney(amount)).join(''));
    if (width === 390) {
      expect(within(equation).getByTestId('register-strip-expected').getAttribute('data-class')?.split(' ')).toContain('bg-primary');
    }
  });

  it.each([390, 1024])('names a pay-in on one line and shows a late refund, never on a blind register, at %i px', (width) => {
    const { clientWidth, clientHeight } = document.documentElement;
    setWindowWidth(width);
    onTestFinished(() => setWindowWidth(clientWidth, clientHeight));
    openRegister();
    const ctx = closureContext('EUR', { name: 'Test shop' });
    const zero = { amountMinor: 0, count: 0 };
    const register = { ...useRegister().register,
      terms: { floatMinor: 1000, cashSales: zero, cashRefunds: zero, lateCashRefunds: { amountMinor: 300, count: 1 },
        paidIn: { amountMinor: 200, count: 1 }, paidOut: zero, noSales: 0, otherTenders: {}, sessionSalesMinor: 0, expected: { cash: 900 } },
      movements: [{ id: 'm1', session_id: 's1', type: 'paid_in' as const, amountMinor: 200, reason: 'Change from the bank',
        created_at_gmt: '2026-09-11T09:00:00Z' }] };
    const view = render(<RegisterStrip register={register} ctx={ctx} />);
    expect(screen.getByTestId('register-strip-equation').textContent).toBe(['Opening float', ctx.formatMoney('10.00'),
      '+Cash sales · 0', ctx.formatMoney('0.00'), '−Late refunds · 1', ctx.formatMoney('3.00'),
      '+Paid in · Change from the bank', ctx.formatMoney('2.00'), '=Expected', ctx.formatMoney('9.00')].join(''));
    const chip = screen.getByTestId('register-strip-paid-in');
    // react-native-web's numberOfLines={1}: one line that ends in an ellipsis.
    const { whiteSpace, textOverflow } = getComputedStyle(within(chip).getByText('Paid in · Change from the bank'));
    expect([whiteSpace, textOverflow]).toEqual(['nowrap', 'ellipsis']);
    expect(getComputedStyle(within(chip).getByText(ctx.formatMoney('2.00'))).textOverflow).not.toBe('ellipsis');
    if (width === 1024) expect(chip.getAttribute('data-class')?.split(' ')).toContain('max-w-[240px]');

    view.rerender(<RegisterStrip register={{ ...register, blind: true }} ctx={ctx} />);
    expect(screen.getByTestId('register-strip-status').textContent).toBe('Open');
    expect(screen.getByTestId('register-strip').textContent).not.toMatch(/Change from the bank|Paid in|Late refunds/);
  });

  it('shows Closed without an equation when there is no session', () => {
    mount();
    expect(screen.getByTestId('register-strip-status').textContent).toBe('Closed');
    expect(screen.queryByTestId('register-strip-equation')).toBeNull();
  });

  it('shows the last closure number, Today and its variance', () => {
    vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...useRegister().register,
      lastClosure: closure({ number: 3, closed_at: new Date().toISOString(), variance: { cash: 1000 } }),
    } });
    mount();
    const ctx = closureContext('EUR', { name: 'Test shop' });
    const line = screen.getByTestId('register-strip-last-closure').textContent;
    expect(line).toContain('#3');
    expect(line).toContain('Today');
    expect(line).toContain(varianceLabel(1000, ctx));
  });

  describe.each([390, 1024])('a closed register at %i px', (width) => {
    const ctx = closureContext('EUR', { name: 'Test shop' });
    const strip = (register: object, lastClosure = closure()) => render(<RegisterStrip ctx={ctx}
      register={{ ...useRegister().register, lastClosure, ...register }}
      action={<span data-testid="strip-action" />} onOpenClosures={vi.fn()} />);
    beforeEach(() => {
      const { clientWidth, clientHeight } = document.documentElement;
      setWindowWidth(width);
      return () => setWindowWidth(clientWidth, clientHeight);
    });

    it.each([
      [0, '10.00', 'Exact', 'text-foreground'],
      [-500, '5.00', `${ctx.formatMoney('5.00')} short`, 'text-destructive'],
      [500, '15.00', `${ctx.formatMoney('5.00')} over`, 'text-success'],
    ])('shows expected, counted and the cash result for a variance of %i', (cash, counted, result, tone) => {
      strip({}, closure({ expected: { cash: 1000, card: 900 }, counted: { cash: 1000 + cash, card: 200 },
        variance: { cash, card: -700 } }));
      expect(screen.getByTestId('register-strip-closed-figures').textContent)
        .toBe(`Expected${ctx.formatMoney('10.00')}·Counted${ctx.formatMoney(counted)}=Drawer result${result}`);
      expect(screen.getByTestId('register-strip-closed-counted').textContent?.startsWith('·')).toBe(width === 390);
      expect(within(screen.getByTestId('register-strip-closed-result')).getByText(result)
        .getAttribute('data-class')?.split(' ')).toContain(tone);
    });

    it('shows no figures while blind, open or counting', () => {
      const session = (status: string) => ({ session: { status, opened_at_gmt: '2026-09-11T08:00:00Z' } });
      for (const register of [{ blind: true }, session('open'), session('counting')]) {
        strip(register);
        expect(screen.getByTestId('register-strip-last-closure')).toBeTruthy();
        expect(screen.queryByTestId('register-strip-closed-figures')).toBeNull();
        cleanup();
      }
    });

    it('puts the action and › below the figures on a phone only', () => {
      strip({});
      const figures = screen.getByTestId('register-strip-closed-figures');
      for (const id of ['strip-action', 'register-strip-open-closures']) {
        const control = screen.getByTestId(id);
        expect(screen.getByTestId('register-strip-header').contains(control)).toBe(width !== 390);
        expect(!!(figures.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(width === 390);
      }
    });
  });

  it('hides the equation for a blind open session', () => {
    vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: {
      session: { status: 'open', opened_at_gmt: '2026-09-11T08:00:00Z' },
      terms: { floatMinor: 1000, cashSales: { amountMinor: 3000, count: 2 },
        cashRefunds: { amountMinor: 0, count: 0 }, lateCashRefunds: { amountMinor: 0, count: 0 },
        paidIn: { amountMinor: 0, count: 0 },
        paidOut: { amountMinor: 0, count: 0 }, noSales: 0, otherTenders: {}, sessionSalesMinor: 3000,
        expected: { cash: 4000 } },
      lastClosure: null, blind: true, expected: {}, movements: [],
    } } as unknown as ReturnType<typeof useRegister>);
    mount();
    expect(screen.getByTestId('register-strip-status').textContent).toBe('Open');
    expect(screen.queryByTestId('register-strip-equation')).toBeNull();
  });

  it('hides the strip and print action on an unbound till', () => {
    vi.mocked(useRegister).mockReturnValue({ ...useRegister(), boundRegisterId: null, register: {
      session: { status: 'open', opened_at_gmt: '2026-09-11T08:00:00Z' },
    } } as unknown as ReturnType<typeof useRegister>);
    mount();
    expect(screen.queryByTestId('register-strip')).toBeNull();
    expect(screen.queryByTestId('reports-x-print')).toBeNull();
  });

  it('ends with v2\'s chevron, which opens Closures in place of the strip and sales, and back returns', async () => {
    vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: {
      session: { status: 'open', opened_at_gmt: '2026-09-11T08:00:00Z', opened_by: 'Ana' },
      terms: { floatMinor: 1000, cashSales: { amountMinor: 3000, count: 2 },
        cashRefunds: { amountMinor: 0, count: 0 }, lateCashRefunds: { amountMinor: 0, count: 0 },
        paidIn: { amountMinor: 0, count: 0 },
        paidOut: { amountMinor: 0, count: 0 }, noSales: 0, otherTenders: {}, sessionSalesMinor: 3000,
        expected: { cash: 4000 } },
      lastClosure: null, blind: false, expected: {}, movements: [],
    } } as unknown as ReturnType<typeof useRegister>);
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    const strip = screen.getByTestId('register-strip');
    const buttons = within(strip).getAllByRole('button').map((button) => button.getAttribute('data-testid'));
    expect(buttons.slice(-2)).toEqual(['reports-x-print', 'register-strip-open-closures']);
    expect(within(strip).getByTestId('register-strip-open-closures').getAttribute('aria-label')).toBe('Open closures');
    expect(await screen.findByTestId('sales-room')).toBeTruthy();
    fireEvent.click(within(strip).getByTestId('register-strip-open-closures'));
    expect(await screen.findByTestId('closures-view')).toBeTruthy();
    expect(screen.queryByTestId('register-strip')).toBeNull();
    expect(screen.queryByTestId('sales-room')).toBeNull();
    expect(screen.getByTestId('closures-back').getAttribute('aria-label')).toBe('Back to Reports');
    fireEvent.click(screen.getByTestId('closures-back'));
    expect(await screen.findByTestId('sales-room')).toBeTruthy();
    expect(screen.getByTestId('register-strip')).toBeTruthy();
    expect(screen.queryByTestId('closures-view')).toBeNull();
  });

  it('the strip\'s Register block opens the register panel', async () => {
    vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: {
      session: { status: 'open', opened_at_gmt: '2026-09-11T08:00:00Z', opened_by: 'Ana' },
      terms: { floatMinor: 1000, cashSales: { amountMinor: 3000, count: 2 },
        cashRefunds: { amountMinor: 0, count: 0 }, lateCashRefunds: { amountMinor: 0, count: 0 },
        paidIn: { amountMinor: 0, count: 0 },
        paidOut: { amountMinor: 0, count: 0 }, noSales: 0, otherTenders: {}, sessionSalesMinor: 3000,
        expected: { cash: 4000 } },
      lastClosure: null, blind: false, expected: {}, movements: [],
    } } as unknown as ReturnType<typeof useRegister>);
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    fireEvent.click(screen.getByTestId('register-strip-open-panel'));
    expect((await screen.findByTestId('register-panel-title')).textContent).toBe('Register 1');
    expect(router.dismissTo).not.toHaveBeenCalled();
  });

  it('while counting, the strip\'s Register block goes to the count at the till and opens no panel', async () => {
    openRegister('counting');
    mount();
    await act(async () => { fireEvent.click(screen.getByTestId('register-strip-open-panel')); });
    expect(router.dismissTo).toHaveBeenCalledExactlyOnceWith('/');
    expect(screen.queryByTestId('register-panel')).toBeNull();
  });

  it('Close register in the strip\'s panel goes to the till once the count started, not when it was refused', async () => {
    openRegister();
    const startCounting = vi.fn().mockRejectedValueOnce(new Error('The count could not start.')).mockResolvedValue({});
    const value = useRegister();
    vi.mocked(useRegister).mockReturnValue({ ...value, register: { ...value.register, actions: { startCounting } } } as unknown as ReturnType<typeof useRegister>);
    mount();
    fireEvent.click(screen.getByTestId('register-strip-open-panel'));
    const close = await screen.findByTestId('register-panel-close');
    await act(async () => { fireEvent.click(close); });
    expect(router.dismissTo).not.toHaveBeenCalled();
    expect(within(screen.getByTestId('register-panel')).getByText('The count could not start.')).toBeTruthy();
    await act(async () => { fireEvent.click(close); });
    expect(router.dismissTo).toHaveBeenCalledExactlyOnceWith('/');
  });

  describe('the last closure is recounted in the store', () => {
    const signedIn = () => {
      saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token', capabilities: { orderCreate: 1, pluginContract: 16 } });
      vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...useRegister().register,
        lastClosure: closure({ till_expected: { cash: 10000 }, expected: { cash: 10000 }, counted: { cash: 9800 }, variance: { cash: -200 } }) } });
      const reads: string[] = [];
      const recount = { id: 1, type: 'recount', createdAt: new Date().toISOString(), actor: { id: 'admin', name: 'Admin' },
        approver: null, reason: 'Again', figures: { counted: { cash: 10100 } } };
      const store = { corrections: [] as (typeof recount)[] };
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (!url.endsWith('/tally/v1/closures/c1')) return Response.json({ closures: [], more: false });
        reads.push(url);
        const { id, number, opened_at, closed_at, expected, counted, variance } = useRegister().register.lastClosure!;
        return Response.json({ closure: { closureId: id, number, registerId: 'register-1', sessionId: 'session-1', openedAt: opened_at,
          closedAt: closed_at, unsyncedCount: 0, tillExpected: expected, expected, counted, variance,
          correctionsCount: store.corrections.length, corrections: store.corrections } });
      }));
      return { reads, recounted: () => { store.corrections = [recount]; } };
    };
    const page = <SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>;
    const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 30)); });
    const line = () => screen.getByTestId('register-strip-last-closure').textContent!.split(' · ').at(-1);
    const figures = () => screen.getByTestId('register-strip-closed-figures').textContent;

    it('row 3: the strip shows the recount on the way back from Closures, and the Last closure sheet stays as filed', async () => {
      const { reads, recounted } = signedIn();
      render(page);
      await settle();
      expect(line()).toBe('€2.00 short');
      expect(reads).toHaveLength(1);
      await openClosures();
      recounted();
      fireEvent.click(screen.getByTestId('closures-back'));
      await waitFor(() => expect(line()).toBe('€1.00 over'));
      expect(figures()).toBe('Expected€100.00·Counted€101.00=Drawer result€1.00 over');
      await settle();
      expect(reads).toHaveLength(2);
      fireEvent.click(screen.getByTestId('register-strip-open-panel'));
      expect((await screen.findByTestId('last-closure-counted-cash')).textContent).toBe('€98.00');
    });

    it('asks nothing for a till without a register, which has no strip', async () => {
      const { reads } = signedIn();
      vi.mocked(useRegister).mockReturnValue({ ...useRegister(), boundRegisterId: null });
      render(page);
      await settle();
      expect(screen.queryByTestId('register-strip-last-closure')).toBeNull();
      expect(reads).toEqual([]);
    });

    it('reads once more on the network\'s return and on the way back from another area, and nothing when they go', async () => {
      onTestFinished(() => { route.pathname = '/reports'; });
      const { reads, recounted } = signedIn();
      const view = render(page);
      await settle();
      recounted();
      const change = async (online: boolean, pathname = '/reports') => {
        vi.mocked(useNetworkOnline).mockReturnValue(online);
        route.pathname = pathname;
        await settlePresses(view, <SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
        await settle();
      };
      await change(false);
      expect([reads.length, line()]).toEqual([1, '€2.00 short']);
      await change(true);
      expect([reads.length, line()]).toEqual([2, '€1.00 over']);
      await change(false);
      expect([reads.length, line()]).toEqual([2, '€1.00 over']);
      await change(true, '/orders');
      expect(reads).toHaveLength(2);
      await change(true);
      expect([reads.length, line()]).toEqual([3, '€1.00 over']);
    });
  });

  it('without a session or a last closure the strip opens no register panel, and its › still opens Closures', () => {
    mount();
    expect(screen.getByTestId('register-strip')).toBeTruthy();
    expect(screen.queryByTestId('register-strip-open-panel')).toBeNull();
    expect(screen.getByTestId('register-strip-open-closures')).toBeTruthy();
  });

  it('for a conflict session the strip opens no register panel, and its › still opens Closures', () => {
    openRegister('conflict');
    mount();
    expect(screen.getByTestId('register-strip-status')).toBeTruthy();
    expect(screen.queryByTestId('register-strip-open-panel')).toBeNull();
    expect(screen.getByTestId('register-strip-open-closures')).toBeTruthy();
  });

  it('the strip is v2\'s three rows: Register and Last closure on the left, the action and › at the top right, the chips below', () => {
    wideWindow();
    vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: {
      session: { status: 'open', opened_at_gmt: '2026-09-11T08:00:00Z', opened_by: 'Ana' },
      terms: { floatMinor: 1000, cashSales: { amountMinor: 3000, count: 2 },
        cashRefunds: { amountMinor: 0, count: 0 }, lateCashRefunds: { amountMinor: 0, count: 0 },
        paidIn: { amountMinor: 0, count: 0 },
        paidOut: { amountMinor: 0, count: 0 }, noSales: 0, otherTenders: {}, sessionSalesMinor: 3000,
        expected: { cash: 4000 } },
      lastClosure: closure({ number: 3 }), blind: false, expected: {}, movements: [],
    } } as unknown as ReturnType<typeof useRegister>);
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    const header = screen.getByTestId('register-strip-header');
    const equation = screen.getByTestId('register-strip-equation');
    const [status, last, print, chevron] = ['register-strip-status', 'register-strip-last-closure', 'reports-x-print',
      'register-strip-open-closures'].map((id) => within(header).getByTestId(id));
    expect(status).toBeTruthy();
    expect(header.contains(equation)).toBe(false);
    expect(header.compareDocumentPosition(equation) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(last.compareDocumentPosition(print) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(print.compareDocumentPosition(chevron) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('ReportsScreen', () => {
  it('shows the Offline mark on sales without an account button while offline', async () => {
    vi.mocked(useNetworkOnline).mockReturnValue(false);
    mount();
    expect((await screen.findByTestId('reports-offline')).textContent).toBe('Offline');
  });

  it('hides the Offline mark on sales while online', async () => {
    mount();
    await screen.findByTestId('sales-room');
    expect(screen.queryByTestId('reports-offline')).toBeNull();
  });

  it('keeps its catalogue gate mounted after its own snapshot is published', async () => {
    gate.publishOnce = true;
    mount();
    await waitFor(() => expect(gate.publishOnce).toBe(false));
    expect(screen.getByTestId('reports-catalogue-gate')).toBeTruthy();
    expect(gate.mount).toHaveBeenCalledTimes(1);
    expect(gate.unmount).not.toHaveBeenCalled();
  });

  it('requests a hidden catalogue gate', async () => {
    mount();
    await screen.findByTestId('reports-catalogue-gate');
    expect(vi.mocked(StoreSettingsGate).mock.lastCall?.[0].hidden).toBe(true);
  });

  it('reads its own catalogue until Sale publishes, then shows the sale line\'s category', async () => {
    await store.orders.insert(order(300, 'cash'));
    mount();
    expect(await screen.findByTestId('reports-catalogue-gate')).toBeTruthy();
    const card = await screen.findByTestId('card-categories');
    await waitFor(() => expect(card.textContent).toContain('Uncategorised'));
    act(() => publishCatalogue({ owner: 'sale', baseUrl, status: 'ready', currency: 'EUR', traits: createPosConnector().traits.product,
      products: [{ id: 'shirt', categories: [{ id: 'drinks', name: 'Drinks' }] }] }));
    expect(screen.queryByTestId('reports-catalogue-gate')).toBeNull();
    expect(card.textContent).toContain('Drinks');
    expect(card.textContent).not.toContain('Uncategorised');
  });

  it('shows today\'s sales room and the other currencies separately', async () => {
    await store.orders.insert(order(1200, 'cash'));
    await store.orders.insert(order(800, 'external', { syncStatus: 'pending' }));
    await store.orders.insert(order(500, 'cash', { currency: 'USD' }));
    mount();
    const ctx = closureContext('EUR', { name: 'Test shop' });
    expect(await screen.findByTestId('sales-room')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('hero-total').textContent).toBe(ctx.formatMoney('20.00')));
    expect(screen.getByTestId('card-orders-figure').textContent).toBe('2');
    expect(screen.getByTestId('reports-not-sent').textContent).toBe('1 sale not sent yet');
    expect(screen.getByTestId('reports-cards-currency').textContent).toBe('CurrencyEUR');
    expect(screen.getByTestId('reports-currency-note').textContent).toBe('Other currencies, not in the figures above');
    const usd = closureContext('USD', { name: 'Test shop' }).formatMoney('5.00');
    expect(screen.getByTestId('reports-currency-USD').textContent).toBe(`USD: ${usd} · 1 order · average ${usd}`);
  });
  it('counts a sale of five days ago and one dated tomorrow, both sent again today', async () => {
    const days = (by: number) => new Date(Date.now() + by * 86_400_000).toISOString();
    await store.orders.insert(order(1200, 'cash', { createdAt: days(-5), sendAt: days(0) }));
    await store.orders.insert(order(800, 'cash', { createdAt: days(1), sendAt: days(0) }));
    await store.orders.insert(order(300, 'cash', { createdAt: days(0), sendAt: days(-5) }));
    mount();
    await waitFor(() => expect(screen.getByTestId('hero-total').textContent).toBe(closureContext('EUR', { name: 'Test shop' }).formatMoney('20.00')));
    expect(screen.getByTestId('card-orders-figure').textContent).toBe('2');
  });

  it.each([false, true])('counts a refused sale once with a replacement present: %s', async (replaced) => {
    const refused = order(900, 'cash', { syncStatus: 'rejected' });
    await store.orders.insert(order(1550, 'cash'));
    await store.orders.insert(refused);
    if (replaced) await store.orders.insert(order(900, 'cash', { saleId: refused.id }));
    mount();
    const total = closureContext('EUR', { name: 'Test shop' }).formatMoney('24.50');
    await waitFor(() => expect(screen.getByTestId('hero-total').textContent).toBe(total));
    expect(screen.getByTestId('card-orders-figure').textContent).toBe('2');
  });

  it('shows yen totals and averages without decimals', async () => {
    await store.orders.insert(order(1200, 'cash'));
    await store.orders.insert(order(500, 'cash', { currency: 'JPY' }));
    await store.orders.insert(order(300, 'cash', { currency: 'JPY' }));
    mount();
    const yen = closureContext('JPY', { name: 'Test shop' });
    expect((await screen.findByTestId('reports-currency-JPY')).textContent)
      .toBe(`JPY: ${yen.formatMoney('800')} · 2 orders · average ${yen.formatMoney('400')}`);
  });
  it('shows no currency note or lines for store-currency orders only', async () => {
    await store.orders.insert(order(1200, 'cash'));
    mount();
    await waitFor(() => expect(screen.getByTestId('card-orders-figure').textContent).toBe('1'));
    expect(screen.queryByTestId('reports-cards-currency')).toBeNull();
    expect(screen.queryAllByTestId(/^reports-currency-/)).toHaveLength(0);
  });
  it('opens Sales by cashier with the signed-in cashier’s name and keeps Brands hidden', async () => {
    const email = 'admin@store.test';
    await store.orders.insert(order(1200, 'cash', { cashierRef: email }));
    saveSession(localStorage, { baseUrl, email, name: 'Ann Smith', token: 'token' });
    render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('card-orders-figure').textContent).toBe('1'));
    expect(screen.getByTestId('card-orders')).toBeTruthy();
    expect(screen.getByTestId('card-where-sold')).toBeTruthy();
    expect(screen.queryByTestId('card-brands')).toBeNull();
    expect(screen.getByTestId('card-cashiers-legend-0').textContent).toContain('Ann Smith');
    fireEvent.click(screen.getByTestId('card-cashiers-open'));
    const sheet = await screen.findByTestId('report-sheet');
    expect(within(sheet).getByTestId('report-sheet-title').textContent).toBe('Sales by cashier');
    expect(within(sheet).getByTestId('report-sheet-row').textContent).toContain('Ann Smith');
  });
  it('opens Channels from Where sold and lists a till sale as In store', async () => {
    await store.orders.insert(order(1200, 'cash'));
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('card-orders-figure').textContent).toBe('1'));
    fireEvent.click(screen.getByTestId('card-where-sold-open'));
    const sheet = await screen.findByTestId('report-sheet');
    expect(within(sheet).getByTestId('report-sheet-title').textContent).toBe('Channels');
    expect(within(sheet).getByTestId('report-sheet-row').textContent).toContain('In store');
  });
  it('shows empty states when there are no sales or closures today', async () => {
    mount();
    expect(await screen.findByTestId('sales-room')).toBeTruthy();
    expect(screen.getByTestId('card-orders-empty')).toBeTruthy();
    await openClosures();
    expect((await screen.findByTestId('closures-empty')).textContent).toBe('No closures yet today');
    expect(screen.queryByTestId('closures-export')).toBeNull();
  });
  it('the Reports view has no Sales or Closures headings and no closures filters', async () => {
    mount();
    expect(await screen.findByTestId('sales-room')).toBeTruthy();
    for (const id of ['reports-sales-heading', 'closures-heading', 'closures-filters', 'closures-empty'])
      expect(screen.queryByTestId(id)).toBeNull();
  });
  it('limits the sales room to pending orders when Not sent is chosen', async () => {
    await store.orders.insert(order(1200, 'cash'));
    await store.orders.insert(order(800, 'external', { syncStatus: 'pending' }));
    await store.orders.insert(order(500, 'cash', { currency: 'USD', syncStatus: 'pending' }));
    mount();
    const ctx = closureContext('EUR', { name: 'Test shop' });
    await waitFor(() => expect(screen.getByTestId('hero-total').textContent).toBe(ctx.formatMoney('20.00')));
    fireEvent.click(screen.getByTestId('sales-filter-status'));
    fireEvent.click(screen.getByTestId('sales-filter-status-option-pending'));
    await waitFor(() => expect(screen.getByTestId('hero-total').textContent).toBe(ctx.formatMoney('8.00')));
    expect(screen.getByTestId('card-orders-figure').textContent).toBe('1');
  });
  it('lists today\'s closures of the bound register, newest first, with variance', async () => {
    const closures = registerCollections(store.orders).closures;
    await closures.insert(closure({ variance: { cash: -200 }, counted: { cash: 800 }, closed_at: new Date(Date.now() - 60 * 60 * 1000).toISOString() }));
    await closures.insert(closure({ id: 'c2', number: 2, breakdowns: { closed_by_name: 'Ana' } }));
    await closures.insert(closure({ id: 'c3', register_id: 'register-2' }));
    mount();
    await openClosures();
    await screen.findByTestId('closure-row-c2');
    expect(screen.getAllByTestId(/^closure-row-[^-]+$/).map((row) => row.getAttribute('data-testid'))).toEqual(['closure-row-c2', 'closure-row-c1']);
    const { formatMoney } = closureContext('EUR', { name: 'Test shop' });
    expect(screen.getByTestId('closure-row-c1-title').textContent).toBe('Closure 1 · Register 1');
    expect(screen.getByTestId('closure-row-c1-counted').textContent).toBe(formatMoney('8.00'));
    expect(screen.getByTestId('closure-row-c1-variance').textContent).toBe(`−${formatMoney('2.00')}`);
    expect(screen.getByTestId('closure-row-c2-variance').textContent).toBe(formatMoney('0.00'));
    expect(screen.getByTestId('closure-row-c2-result').textContent).toBe('Exact');
    expect(screen.getByTestId('closure-row-c2-cashier').textContent).toBe('Ana');
    for (const label of ['Closed', 'Sales'])
      expect(within(screen.getByTestId('closures-table')).queryByText(label)).toBeNull();
    expect(screen.queryByTestId('closure-row-c3')).toBeNull();
  });
  it('groups today\'s closures under a Today header with the day\'s counted and variance totals', async () => {
    const closures = registerCollections(store.orders).closures;
    await closures.insert(closure({ variance: { cash: -200 }, counted: { cash: 800 }, closed_at: new Date(Date.now() - 60 * 60 * 1000).toISOString() }));
    await closures.insert(closure({ id: 'c2', number: 2 }));
    mount();
    await openClosures();
    const day = `closures-table-day-${localDay(new Date())}`;
    expect((await screen.findByTestId(`${day}-label`)).textContent).toBe('Today');
    const { formatMoney } = closureContext('EUR', { name: 'Test shop' });
    expect(screen.getByTestId(`${day}-total`).textContent).toBe(`${formatMoney('18.00')} counted · ${formatMoney('2.00')} short`);
    expect(screen.getByTestId(day)).toBeTruthy();
  });
  it('a closure row opens that closure in the closure sheet until Done', async () => {
    const closures = registerCollections(store.orders).closures;
    await closures.insert(closure());
    await closures.insert(closure({ id: 'c2', number: 2 }));
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    await openClosures();
    fireEvent.click(await screen.findByTestId('closure-row-c2-open'));
    expect(await screen.findByTestId('closure-sheet')).toBeTruthy();
    expect(screen.getByTestId('closure-number').textContent).toBe('Closure #2');
    fireEvent.click(screen.getByTestId('closure-done'));
    await waitFor(() => expect(screen.queryByTestId('closure-sheet')).toBeNull());
  });
  it('Export CSV downloads today\'s rows and reports a failure', async () => {
    await registerCollections(store.orders).closures.insert(closure());
    const today = localDay(new Date());
    mount();
    await openClosures();
    fireEvent.click(await screen.findByTestId('closures-export'));
    expect(downloadCsv).toHaveBeenCalledTimes(1);
    const [filename, csv] = vi.mocked(downloadCsv).mock.calls[0];
    expect(filename).toBe(`closures-${today}-${today}.csv`);
    expect(csv.split('\r\n')[0]).toMatch(/^"Business day","Closure","Register"/);
    expect(csv.split('\r\n')[1]).toContain('"Register 1"');
    vi.mocked(downloadCsv).mockImplementationOnce(() => { throw new Error('Download failed'); });
    fireEvent.click(screen.getByTestId('closures-export'));
    expect((await screen.findByTestId('closures-export-error')).textContent).toBe('Export failed. Try again.');
  });
  it('choosing a cashier keeps only that cashier\'s closures', async () => {
    const closures = registerCollections(store.orders).closures;
    await closures.insert(closure({ closed_by: 'user-1', breakdowns: { closed_by_name: 'Ana' } }));
    await closures.insert(closure({ id: 'c2', number: 2, closed_by: 'user-2', breakdowns: { closed_by_name: 'Ben' } }));
    mount();
    await openClosures();
    await screen.findByTestId('closure-row-c2');
    fireEvent.click(screen.getByTestId('closures-cashier'));
    expect(screen.getByTestId('closures-cashier-option-user-1').textContent).toBe('Ana');
    fireEvent.click(screen.getByTestId('closures-cashier-option-user-2'));
    await waitFor(() => expect(screen.queryByTestId('closure-row-c1')).toBeNull());
    expect(screen.getByTestId('closure-row-c2')).toBeTruthy();
    expect(screen.getByTestId('closures-cashier').textContent).toBe('Ben');
  });
  it('Today reads the till\'s own closures and asks the store for today; Yesterday reads the store list', async () => {
    const today = localDay(new Date()), yesterday = dayBefore(today);
    const fetchMock = vi.fn<typeof fetch>(async (url) => new Response(JSON.stringify({ closures: String(url).includes(`to=${yesterday}`) ? [{ closureId: 'h7', number: 7,
      businessDay: yesterday, openedAt: new Date(Date.now() - 26 * 3600e3).toISOString(),
      closedAt: new Date(Date.now() - 24 * 3600e3).toISOString(), periodSalesTotalMinor: 900 }] : [], more: false })));
    vi.stubGlobal('fetch', fetchMock);
    await registerCollections(store.orders).closures.insert(closure());
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    await openClosures();
    await screen.findByTestId('closure-row-c1');
    const storeCalls = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/tally/v1/registers/'));
    expect(storeCalls()).toHaveLength(1);
    expect(storeCalls()[0]).toContain(`from=${today}`);
    expect(storeCalls()[0]).toContain(`to=${today}`);
    fireEvent.click(screen.getByTestId('closures-period'));
    fireEvent.click(await screen.findByTestId('closures-period-yesterday'));
    await screen.findByTestId('earlier-closure-h7');
    expect(screen.queryByTestId('closures-table')).toBeNull();
    expect(screen.queryByTestId('closures-empty')).toBeNull();
    expect(screen.queryByTestId('earlier-closures-heading')).toBeNull();
    expect(storeCalls()).toHaveLength(2);
    expect(storeCalls()[1]).toContain(`from=${yesterday}`);
    expect(storeCalls()[1]).toContain(`to=${yesterday}`);
  });
  it('the Closures header is the back arrow, then the store · register select; Export CSV ends the filter row', async () => {
    await registerCollections(store.orders).closures.insert(closure());
    mount();
    await openClosures();
    const header = screen.getByTestId('closures-header');
    const [back, select] = ['closures-back', 'closures-register'].map((id) => within(header).getByTestId(id));
    expect(back.compareDocumentPosition(select) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(select.textContent).toBe('Test shop · Register 1');
    fireEvent.click(select);
    expect(header.contains(await screen.findByTestId('closures-register-menu'))).toBe(false);
    const filters = screen.getByTestId('closures-filters');
    const exportButton = await within(filters).findByTestId('closures-export');
    expect(within(filters).getByTestId('closures-cashier').compareDocumentPosition(exportButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
  it('Closures has its own scroller; Back shows the sales page in reports-scroll again', async () => {
    wideWindow();
    mount();
    const sales = await screen.findByTestId('reports-scroll');
    expect(screen.queryByTestId('closures-scroll')).toBeNull();
    await openClosures();
    expect(screen.getByTestId('closures-scroll').scrollTop).toBe(0);
    expect(sales.contains(screen.getByTestId('closures-view'))).toBe(false);
    expect(sales.style.display).toBe('none');
    fireEvent.click(screen.getByTestId('closures-back'));
    expect(screen.queryByTestId('closures-scroll')).toBeNull();
    expect(screen.getByTestId('reports-scroll')).toBe(sales);
    expect(sales.style.display).not.toBe('none');
    expect(sales.contains(screen.getByTestId('sales-room'))).toBe(true);
  });
  it('an unbound till opens Closures from the Closures button', async () => {
    vi.mocked(useRegister).mockReturnValue({ ...useRegister(), boundRegisterId: null });
    mount();
    expect(screen.queryByTestId('register-strip')).toBeNull();
    fireEvent.click(await screen.findByTestId('reports-open-closures'));
    expect(await screen.findByTestId('closures-view')).toBeTruthy();
    expect(screen.getByTestId('closures-register').textContent).toBe('Test shop · Register 1');
  });
  it('redirects to login without a session', () => {
    mount(false);
    expect(screen.getByText('redirect:/login')).toBeTruthy();
  });

  it('shows Print X-report only while the register session is open', () => {
    document.getElementById('closure-print-frame')?.remove();
    mount();
    expect(screen.queryByTestId('reports-x-print')).toBeNull();
    cleanup();
    openRegister();
    mount();
    expect(screen.getByTestId('reports-x-print').textContent).toBe('Print X-report');
    cleanup();
    openRegister('counting');
    mount();
    expect(screen.queryByTestId('reports-x-print')).toBeNull();
  });

  type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null; alternate: Fiber | null };
  function classes(node: Element): string[] {
    const keys = Object.keys(node);
    const host = (node as unknown as Record<string, Fiber>)[keys.find((name) => name.startsWith('__reactFiber$'))!];
    const props = (node as unknown as Record<string, unknown>)[keys.find((name) => name.startsWith('__reactProps$'))!];
    let fiber = (host.alternate && host.alternate.memoizedProps === props ? host.alternate : host).return;
    while (fiber && typeof fiber.type !== 'string' && !fiber.memoizedProps?.className) fiber = fiber.return;
    return fiber && typeof fiber.type !== 'string' ? fiber.memoizedProps!.className!.split(/\s+/) : [];
  }

  it.each(['reports-x-print', 'reports-closure-print', 'reports-print-summary', 'reports-open-closures'])(
    '%s has outline press feedback and is not dimmed at rest', async (testID) => {
      if (testID === 'reports-x-print') openRegister();
      if (testID === 'reports-closure-print') vi.mocked(useRegister).mockReturnValue({ ...useRegister(),
        register: { ...useRegister().register, lastClosure: closure({ number: 3 }) } });
      if (testID === 'reports-open-closures') vi.mocked(useRegister).mockReturnValue({ ...useRegister(), boundRegisterId: null });
      mount();
      const buttonClasses = classes(await screen.findByTestId(testID));
      expect(buttonClasses).toEqual(expect.arrayContaining(['active:bg-accent']));
      expect(buttonClasses).not.toContain('opacity-50');
    });

  it('dims and disables Print X-report until the frame prints', async () => {
    document.getElementById('closure-print-frame')?.remove();
    openRegister();
    mount();
    const button = screen.getByTestId('reports-x-print');
    fireEvent.click(button);
    expect(button.textContent).toBe('Printing…');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(classes(button)).toEqual(expect.arrayContaining(['opacity-50']));
    const frame = document.getElementById('closure-print-frame') as HTMLIFrameElement;
    const print = vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => {});
    await waitFor(() => expect(print).toHaveBeenCalledOnce());
    await waitFor(() => expect(button.textContent).toBe('Print X-report'));
    expect(button.getAttribute('aria-disabled')).not.toBe('true');
  });

  it('Print X-report prints the open session in a frame', async () => {
    document.getElementById('closure-print-frame')?.remove();
    openRegister();
    mount();
    fireEvent.click(screen.getByTestId('reports-x-print'));
    const frame = document.getElementById('closure-print-frame') as HTMLIFrameElement;
    const print = vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => {});
    await waitFor(() => expect(print).toHaveBeenCalledOnce());
    const page = frame.contentDocument!;
    const row = (scope: ParentNode, label: string) => Array.from(scope.querySelectorAll('tr'))
      .find((tr) => tr.querySelector('th')?.textContent === label)?.querySelector('td')?.textContent;
    expect(page.querySelector('h2')?.textContent).toBe('X-report');
    expect(row(page, 'Register')).toBe('Register 1');
    expect(row(page, 'Sales')).toBe('2 sales');
    const cash = Array.from(page.querySelectorAll('section.tender')).find((tender) => tender.querySelector('h3')?.textContent === 'Cash');
    expect(row(cash!, 'Expected')).toBe('€25.00');
    expect(screen.getByTestId('reports-x-print').textContent).toBe('Print X-report');
  });

  it.each([
    ['another cashier', 'ana@store.test', 'Ana Silva'],
    ['the signed-in cashier', 'admin@store.test', 'admin@store.test'],
    ['nobody', undefined, undefined],
  ])('the printed X-report names %s as the opener and lists the movements', async (_name, openedBy, printed) => {
    rememberCashierName(localStorage, baseUrl, 'ana@store.test', 'Ana Silva');
    openRegister();
    const { register } = useRegister();
    vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...register, session: { ...register.session!, opened_by: openedBy },
      movements: [{ id: 'm1', session_id: 's1', type: 'paid_out', amountMinor: 500, reason: 'Petty cash', created_at_gmt: '2026-09-11T10:00:00Z' }] } });
    mount();
    fireEvent.click(screen.getByTestId('reports-x-print'));
    const frame = document.getElementById('closure-print-frame') as HTMLIFrameElement;
    const print = vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => {});
    await waitFor(() => expect(print).toHaveBeenCalledOnce());
    const rows = Array.from(frame.contentDocument!.querySelectorAll('tr'), (tr) => [tr.cells[0].textContent, tr.cells[1].textContent]);
    expect(rows.find(([label]) => label === 'Opened by')?.[1]).toBe(printed);
    expect(rows.find(([label]) => label?.endsWith('Paid out'))?.[1]).toBe('€5.00 · Petty cash');
  });

  it('a failed X-report print says why', async () => {
    document.getElementById('closure-print-frame')?.remove();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    openRegister();
    mount();
    fireEvent.click(screen.getByTestId('reports-x-print'));
    const frame = document.getElementById('closure-print-frame') as HTMLIFrameElement;
    vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => { throw new Error('boom'); });
    expect((await screen.findByTestId('reports-x-print-error')).textContent).toBe(X_PRINT_FAILED);
    warn.mockRestore();
  });

  it('Print summary opens the Sales summary sheet with the period and scope before printing', async () => {
    document.getElementById('closure-print-frame')?.remove();
    mount();
    fireEvent.click(await screen.findByTestId('reports-print-summary'));
    const sheet = within(await screen.findByTestId('receipt-dialog'));
    expect(sheet.getByRole('heading').textContent).toBe('Sales summary');
    expect(sheet.getByTestId('reports-summary-sheet-scope').textContent).toMatch(/^Today · .+ · This till · Everyone · All orders$/);
    expect(sheet.getByTestId('receipt-print-button').textContent).toBe('Print summary');
    expect(document.getElementById('closure-print-frame')).toBeNull();
  });

  it('the register filter and the summary sheet say This till until a register is chosen, then its name', async () => {
    mount();
    const pill = await screen.findByTestId('sales-filter-register');
    expect(pill.textContent).toBe('This till');
    fireEvent.click(pill);
    expect((await screen.findByTestId('sales-filter-register-option-all')).textContent).toBe('This till');
    expect(document.body.textContent).not.toContain('All registers');
    fireEvent.click(screen.getByTestId('sales-filter-register-option-register-1'));
    await waitFor(() => expect(screen.getByTestId('sales-filter-register').textContent).toBe('Register 1'));
    expect(screen.getByTestId('sales-filter-cashier').textContent).toBe('Everyone');
    fireEvent.click(screen.getByTestId('reports-print-summary'));
    const sheet = within(await screen.findByTestId('receipt-dialog'));
    expect(sheet.getByTestId('reports-summary-sheet-scope').textContent).toMatch(/^Today · .+ · Register 1 · Everyone · All orders$/);
  });

  it('Print summary names the chosen cashier without the email domain on the sheet and printed page', async () => {
    await store.orders.insert(order(1200, 'cash', { cashierRef: 'ana@store.test' }));
    localStorage.setItem('medusapos.cashiers.' + baseUrl, JSON.stringify({ 'ana@store.test': 'Ana Smith@store.test' }));
    mount();
    await waitFor(() => expect(screen.getByTestId('card-orders-figure').textContent).toBe('1'));
    fireEvent.click(screen.getByTestId('sales-filter-cashier'));
    fireEvent.click(screen.getByTestId('sales-filter-cashier-option-ana@store.test'));
    fireEvent.click(screen.getByTestId('reports-print-summary'));
    const sheet = within(await screen.findByTestId('receipt-dialog'));
    const scope = 'This till · Ana Smith · All orders';
    expect(sheet.getByTestId('reports-summary-sheet-scope').textContent).toMatch(/^Today · .+ · This till · Ana Smith · All orders$/);
    fireEvent.click(sheet.getByTestId('receipt-print-button'));
    const frame = document.getElementById('closure-print-frame') as HTMLIFrameElement;
    const print = vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => {});
    await waitFor(() => expect(print).toHaveBeenCalledOnce());
    expect(frame.contentDocument!.querySelector('p.scope')?.textContent).toBe(scope);
  });

  it('Print summary prints the previewed heading and totals', async () => {
    mount();
    fireEvent.click(await screen.findByTestId('reports-print-summary'));
    const sheet = within(await screen.findByTestId('receipt-dialog'));
    const preview = sheet.getByTestId('reports-summary-preview') as HTMLIFrameElement;
    const page = new DOMParser().parseFromString(preview.srcdoc, 'text/html');
    fireEvent.click(sheet.getByTestId('receipt-print-button'));
    const frame = document.getElementById('closure-print-frame') as HTMLIFrameElement;
    const print = vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => {});
    await waitFor(() => expect(print).toHaveBeenCalledOnce());
    for (const selector of ['h2', 'table.total']) {
      expect(frame.contentDocument!.querySelector(selector)!.textContent).toBe(page.querySelector(selector)!.textContent);
    }
  });

  it('closing the Sales summary sheet prints nothing', async () => {
    document.getElementById('closure-print-frame')?.remove();
    mount();
    fireEvent.click(await screen.findByTestId('reports-print-summary'));
    fireEvent.click(within(await screen.findByTestId('receipt-dialog')).getByTestId('receipt-close-button'));
    await waitFor(() => expect(screen.queryByTestId('receipt-dialog')).toBeNull());
    expect(document.getElementById('closure-print-frame')).toBeNull();
  });

  it('a failed summary print shows the error inside the still-open sheet', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mount();
    fireEvent.click(await screen.findByTestId('reports-print-summary'));
    const dialog = await screen.findByTestId('receipt-dialog');
    fireEvent.click(within(dialog).getByTestId('receipt-print-button'));
    const frame = document.getElementById('closure-print-frame') as HTMLIFrameElement;
    vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => { throw new Error('boom'); });
    expect((await within(dialog).findByTestId('reports-summary-print-error')).textContent).toBe(SUMMARY_PRINT_FAILED);
    expect(screen.getByTestId('receipt-dialog')).toBe(dialog);
    warn.mockRestore();
  });

  it('Print summary names the registers and cashiers without exposing email addresses', async () => {
    await store.orders.insert(order(1200, 'cash', { registerId: 'register-1', cashierRef: 'ana@store.test' }));
    await store.orders.insert(order(800, 'external', { cashierRef: 'ben@store.test' }));
    const view = mount();
    await waitFor(() => expect(screen.getByTestId('hero-total').textContent).toBe(closureContext('EUR', { name: 'Test shop' }).formatMoney('20.00')));
    await settlePresses(view, <SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    fireEvent.click(screen.getByTestId('reports-print-summary'));
    fireEvent.click(within(await screen.findByTestId('receipt-dialog')).getByTestId('receipt-print-button'));
    const frame = document.getElementById('closure-print-frame') as HTMLIFrameElement;
    const print = vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => {});
    await waitFor(() => expect(print).toHaveBeenCalledOnce());
    const sections = Array.from(frame.contentDocument!.querySelectorAll('section'));
    const headings = sections.map((section) => section.querySelector('h3')?.textContent);
    expect(headings).toEqual(expect.arrayContaining(['Registers', 'Cashiers']));
    for (const [heading, labels] of [['Registers', ['Register 1', 'No register']], ['Cashiers', ['ana', 'ben']]] as const) {
      const group = sections.find((section) => section.querySelector('h3')?.textContent === heading)!;
      expect(Array.from(group.querySelectorAll('th'), (cell) => cell.textContent)).toEqual(labels);
      expect(group.textContent).not.toContain('@');
    }
  });

  it('Print summary leaves left-out orders out', async () => {
    wideWindow();
    await store.orders.insert(order(1200, 'cash', { registerId: 'register-1', cashierRef: 'ana@store.test' }));
    await store.orders.insert(order(800, 'external', { cashierRef: 'ben@store.test' }));
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    const view = render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('card-orders-figure').textContent).toBe('2'));
    await settlePresses(view, <SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    fireEvent.click(screen.getByTestId('card-orders-open'));
    const sheet = within(await screen.findByTestId('report-sheet'));
    const ben = sheet.getAllByTestId('report-sheet-row').find((row) => within(row).queryByText('Card terminal'))!;
    fireEvent.click(within(ben).getByTestId('report-sheet-tick'));
    fireEvent.click(sheet.getByTestId('report-sheet-close'));
    fireEvent.click(screen.getByTestId('reports-print-summary'));
    fireEvent.click(within(await screen.findByTestId('receipt-dialog')).getByTestId('receipt-print-button'));
    const frame = document.getElementById('closure-print-frame') as HTMLIFrameElement;
    const print = vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => {});
    await waitFor(() => expect(print).toHaveBeenCalledOnce());
    const page = frame.contentDocument!;
    const ctx = closureContext('EUR', { name: 'Test shop' });
    expect(page.querySelector('table.total td:last-child')?.textContent).toBe(ctx.formatMoney('12.00'));
    expect(page.body.textContent).not.toContain(ctx.formatMoney('8.00'));
    const headings = Array.from(page.querySelectorAll('h3'), (heading) => heading.textContent);
    expect(headings).not.toContain('Registers');
    expect(headings).not.toContain('Cashiers');
  });

  it('at 390 px the filter action shows just the printer icon and opens the print sheet', async () => {
    const { clientWidth, clientHeight } = document.documentElement;
    setWindowWidth(390, 844);
    onTestFinished(() => setWindowWidth(clientWidth, clientHeight));
    document.getElementById('closure-print-frame')?.remove();
    mount();
    const actions = within(await screen.findByTestId('sales-filters-actions'));
    const button = actions.getByTestId('reports-print-summary');
    expect(actions.getByRole('button', { name: 'Print summary' })).toBe(button);
    expect(within(button).getByTestId('reports-print-summary-icon').querySelector('svg')).toBeTruthy();
    expect(button.textContent).toBe('');
    expect(classes(button)).toEqual(expect.arrayContaining(['min-h-11', 'min-w-11']));
    fireEvent.click(button);
    const sheet = within(await screen.findByTestId('receipt-dialog'));
    expect(actions.getByRole('button', { name: 'Print summary' })).toBe(button);
    expect(button.textContent).toBe('');
    fireEvent.click(sheet.getByTestId('receipt-print-button'));
    const frame = document.getElementById('closure-print-frame') as HTMLIFrameElement;
    const print = vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => {});
    await waitFor(() => expect(print).toHaveBeenCalledOnce());
    await waitFor(() => expect(actions.getByRole('button', { name: 'Print summary' })).toBe(button));
  });

  it('Print summary shows v2\'s printer icon before its label', async () => {
    wideWindow();
    mount();
    const button = await screen.findByTestId('reports-print-summary');
    expect(within(screen.getByTestId('sales-filters-actions')).getByTestId('reports-print-summary')).toBe(button);
    const icon = within(button).getByTestId('reports-print-summary-icon');
    expect(icon.querySelector('svg')).toBeTruthy();
    const label = within(button).getByText('Print summary');
    expect(icon.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(button.textContent).toBe('Print summary');
  });

  it('the closed strip offers Print closure, with v2\'s printer icon before its label, in place of Print X-report', () => {
    wideWindow();
    vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...useRegister().register,
      lastClosure: closure({ number: 3 }) } });
    mount();
    const button = within(screen.getByTestId('register-strip-header')).getByTestId('reports-closure-print');
    const icon = within(button).getByTestId('reports-closure-print-icon');
    expect(icon.querySelector('svg')).toBeTruthy();
    const label = within(button).getByText('Print closure');
    expect(icon.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(button.textContent).toBe('Print closure');
    expect(screen.queryByTestId('reports-x-print')).toBeNull();
    cleanup();
    openRegister();
    mount();
    expect(screen.queryByTestId('reports-closure-print')).toBeNull();
    cleanup();
    vi.mocked(useRegister).mockReturnValue({ boundRegisterId: 'register-1', registers: [{ id: 'register-1', name: 'Register 1' }],
      register: { session: null, expected: {}, salesCount: 0 }, registerName: 'Register 1' } as ReturnType<typeof useRegister>);
    mount();
    expect(screen.getByTestId('register-strip')).toBeTruthy();
    expect(screen.queryByTestId('reports-closure-print')).toBeNull();
  });

  it.each(['counting', 'conflict'] as const)('Print closure stays hidden while the register is %s', (status) => {
    openRegister(status);
    const base = vi.mocked(useRegister)();
    vi.mocked(useRegister).mockReturnValue({ ...base, register: { ...base.register, lastClosure: closure({ number: 3 }) } });
    mount();
    expect(screen.getByTestId('register-strip')).toBeTruthy();
    expect(screen.queryByTestId('reports-closure-print')).toBeNull();
  });

  it('Print closure prints the last closure in the frame', async () => {
    document.getElementById('closure-print-frame')?.remove();
    vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...useRegister().register,
      lastClosure: closure({ number: 3 }) } });
    mount();
    fireEvent.click(screen.getByTestId('reports-closure-print'));
    const frame = document.getElementById('closure-print-frame') as HTMLIFrameElement;
    const print = vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => {});
    await waitFor(() => expect(print).toHaveBeenCalledOnce());
    expect(frame.contentDocument!.querySelector('h2')?.textContent).toBe('Z report · Closure #3');
    await waitFor(() => expect(screen.getByTestId('reports-closure-print').textContent).toBe('Print closure'));
  });

  describe.each([
    ['the whole address, its lines close together', 'Street 1\n2nd floor\n1165 Copenhagen\nDK', ['Street 1', '2nd floor', '1165 Copenhagen', 'DK']],
    ['the short line when the stored settings lack the whole address', undefined, ['Street 1, Copenhagen']],
  ])('prints %s', (_name, receiptAddress, lines) => {
    it.each([
      ['Print closure', async () => { fireEvent.click(screen.getByTestId('reports-closure-print')); }],
      ['a closure in Closures', async () => {
        await openClosures();
        fireEvent.click(await screen.findByTestId('closure-row-c1-open'));
        fireEvent.click(await screen.findByTestId('closure-print'));
      }],
      ['the last closure in the register panel', async () => {
        fireEvent.click(screen.getByTestId('register-strip-open-panel'));
        fireEvent.click(await screen.findByTestId('last-closure-print'));
      }],
      ['Print X-report', async () => { fireEvent.click(screen.getByTestId('reports-x-print')); }],
    ])('from %s', async (name, press) => {
      document.getElementById('closure-print-frame')?.remove();
      saveCachedSettings(localStorage, baseUrl, { storeName: 'Test shop', currency: 'EUR',
        location: { id: 'loc', name: 'Main', countryCode: 'dk', addressLine: 'Street 1, Copenhagen', ...(receiptAddress && { receiptAddress }) } });
      await registerCollections(store.orders).closures.insert(closure());
      if (name === 'Print X-report') openRegister();
      else vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...useRegister().register, lastClosure: closure() } });
      mount();
      await press();
      const frame = document.getElementById('closure-print-frame') as HTMLIFrameElement;
      const print = vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => {});
      await waitFor(() => expect(print).toHaveBeenCalledOnce());
      const printed = Array.from(frame.contentDocument!.querySelectorAll('header p'));
      expect(printed.map((line) => line.textContent)).toEqual(lines);
      // jsdom can't compute any style beside an @page rule, the sheet's first.
      const sheet = frame.contentDocument!.styleSheets[0]!;
      expect(sheet.cssRules[0]!.cssText).toContain('@page');
      sheet.deleteRule(0);
      // No gap between the lines; the gaps before the first and after the last stay.
      const gaps = printed.map((line) => frame.contentWindow!.getComputedStyle(line))
        .map(({ marginTop, marginBottom }) => [marginTop !== '0px', marginBottom !== '0px']);
      expect(gaps).toEqual(lines.map((_line, index) => [index === 0, index === lines.length - 1]));
    });
  });

  it('a failed Print closure says why', async () => {
    document.getElementById('closure-print-frame')?.remove();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...useRegister().register,
      lastClosure: closure({ number: 3 }) } });
    mount();
    fireEvent.click(screen.getByTestId('reports-closure-print'));
    const frame = document.getElementById('closure-print-frame') as HTMLIFrameElement;
    vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => { throw new Error('boom'); });
    expect((await screen.findByTestId('reports-closure-print-error')).textContent).toBe(PRINT_FAILED);
    warn.mockRestore();
  });

  it('Print X-report shows v2\'s printer icon before its label', async () => {
    openRegister();
    mount();
    const button = await screen.findByTestId('reports-x-print');
    const icon = within(button).getByTestId('reports-x-print-icon');
    expect(icon.querySelector('svg')).toBeTruthy();
    const label = within(button).getByText('Print X-report');
    expect(icon.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(button.textContent).toBe('Print X-report');
  });

  describe('Orders at 390 px', () => {
    beforeEach(async () => {
      const { clientWidth, clientHeight } = document.documentElement;
      setWindowWidth(390, 844);
      onTestFinished(() => setWindowWidth(clientWidth, clientHeight));
      await store.orders.insert(order(1200, 'cash'));
      mount();
      await waitFor(() => expect(screen.getByTestId('card-orders-figure').textContent).toBe('1'));
      fireEvent.click(screen.getByTestId('card-orders-open'));
    });

    it('hides the mounted Sales room until Sales brings it back', () => {
      const main = within(screen.getByRole('main', { name: 'Reports' }));
      const scroll = main.getByTestId('reports-scroll');
      const room = within(scroll).getByTestId('sales-room');
      expect(scroll.style.display).toBe('none');
      const page = main.getByTestId('report-sheet');
      expect(page.parentElement).toBe(scroll.parentElement);
      expect(within(page).getByRole('heading', { name: 'Orders' })).toBeTruthy();
      fireEvent.click(within(page).getByRole('button', { name: 'Sales' }));
      expect(screen.queryByTestId('report-sheet')).toBeNull();
      expect(main.getByTestId('sales-room')).toBe(room);
      expect(scroll.style.display).not.toBe('none');
    });

    it('keeps an order left out after returning to Sales and reopening Orders', () => {
      fireEvent.click(screen.getByTestId('report-sheet-tick'));
      fireEvent.click(screen.getByRole('button', { name: 'Sales' }));
      fireEvent.click(screen.getByTestId('card-orders-open'));
      expect(screen.getByTestId('report-sheet-tick').getAttribute('aria-checked')).toBe('false');
    });

    it('Escape closes the print sheet first, then the report page', async () => {
      fireEvent.click(screen.getByTestId('report-sheet-print'));
      await screen.findByTestId('receipt-dialog');
      fireEvent.keyDown(document, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByTestId('receipt-dialog')).toBeNull());
      expect(screen.getByTestId('report-sheet')).toBeTruthy();
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByTestId('report-sheet')).toBeNull();
    });

    it('Escape leaves the report open while another overlay is over it', () => {
      const overlay = document.body.appendChild(document.createElement('div'));
      overlay.setAttribute('role', 'dialog');
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.getByTestId('report-sheet')).toBeTruthy();
      overlay.remove();
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByTestId('report-sheet')).toBeNull();
    });

    it('keeps Orders and its ticks open as a dialog at 1024 px', async () => {
      expect(screen.queryByRole('dialog')).toBeNull();
      fireEvent.click(screen.getByTestId('report-sheet-tick'));
      act(() => setWindowWidth(1024, 768));
      const dialog = within(await screen.findByRole('dialog'));
      expect(dialog.getByTestId('report-sheet-title').textContent).toBe('Orders');
      expect(dialog.getByTestId('report-sheet-tick').getAttribute('aria-checked')).toBe('false');
      expect(screen.getByTestId('reports-scroll').style.display).not.toBe('none');
    });
  });

  async function openProductsReport() {
    await store.orders.insert(order(1200, 'cash'));
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    const ctx = closureContext('EUR', { name: 'Test shop' });
    await waitFor(() => expect(screen.getByTestId('hero-total').textContent).toBe(ctx.formatMoney('12.00')));
    fireEvent.click(screen.getByTestId('card-products-open'));
    return screen.findByTestId('report-sheet');
  }

  it('at 390 px Escape dismisses the category menu and leaves the report open', async () => {
    const { clientWidth, clientHeight } = document.documentElement;
    setWindowWidth(390, 844);
    onTestFinished(() => setWindowWidth(clientWidth, clientHeight));
    const page = await openProductsReport();
    fireEvent.click(within(page).getByTestId('report-sheet-category'));
    fireEvent.keyDown(await screen.findByTestId('report-sheet-category-all'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('report-sheet-category-all')).toBeNull());
    expect(screen.getByTestId('report-sheet')).toBe(page);
  });

  it('a Sales card opens its report in the side sheet until Close', async () => {
    const sheet = await openProductsReport();
    expect(within(sheet).getByTestId('report-sheet-title').textContent).toBe('Top products');
    expect(within(sheet).queryByTestId('report-sheet-tick-all')).toBeNull();
    const covers = within(sheet).getByTestId('report-sheet-covers').textContent ?? '';
    expect(covers.startsWith('Today')).toBe(true);
    expect(covers.endsWith('· This till')).toBe(true);
    expect(within(sheet).getAllByTestId('report-sheet-row')).toHaveLength(1);
    fireEvent.click(within(sheet).getByTestId('report-sheet-close'));
    await waitFor(() => expect(screen.queryByTestId('report-sheet')).toBeNull());
  });

  it('the report sheet\'s Export CSV downloads the listed rows', async () => {
    const today = localDay(new Date());
    const sheet = await openProductsReport();
    fireEvent.click(within(sheet).getByTestId('report-sheet-export'));
    expect(downloadCsv).toHaveBeenCalledTimes(1);
    const [filename, csv] = vi.mocked(downloadCsv).mock.calls[0];
    expect(filename).toBe(`top-products-${today}-${today}.csv`);
    // csvFromCells quotes every cell.
    expect(csv.split('\r\n')[0]).toBe('"Product","Qty","Amount"');
  });

  it('reports a failed CSV export until it succeeds or the panel closes', async () => {
    const sheet = within(await openProductsReport());
    const actual = await vi.importActual<typeof import('../lib/reports')>('../lib/reports');
    const createObjectURL = vi.fn(() => 'blob:report');
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = vi.fn();
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    onTestFinished(() => { click.mockRestore(); });
    vi.mocked(downloadCsv).withImplementation(actual.downloadCsv, () => {
      const button = sheet.getByTestId('report-sheet-export');
      createObjectURL.mockImplementationOnce(() => { throw new Error('Download failed'); });
      fireEvent.click(button);
      const error = sheet.getByTestId('report-sheet-export-error');
      expect(sheet.getByRole('alert')).toBe(error);
      expect(error.textContent).toBe('Export failed. Try again.');
      fireEvent.click(button);
      expect(click).toHaveBeenCalledOnce();
      expect(sheet.queryByTestId('report-sheet-export-error')).toBeNull();
      createObjectURL.mockImplementationOnce(() => { throw new Error('Download failed'); });
      fireEvent.click(button);
      expect(sheet.getByTestId('report-sheet-export-error')).toBeTruthy();
    });
    fireEvent.click(sheet.getByTestId('report-sheet-close'));
    fireEvent.click(screen.getByTestId('card-orders-open'));
    const orders = within(await screen.findByTestId('report-sheet'));
    expect(orders.getByTestId('report-sheet-title').textContent).toBe('Orders');
    expect(orders.queryByTestId('report-sheet-export-error')).toBeNull();
  });

  it('narrows Top products to the chosen category until the sheet closes', async () => {
    wideWindow();
    const tea = order(300, 'cash');
    await store.orders.insert({ ...tea, lines: tea.lines.map((line) => ({ ...line, productId: 'tea', name: 'Tea' })) });
    await store.orders.insert(order(1200, 'cash'));
    await store.orders.insert(order(500, 'cash', { currency: 'USD' }));
    const drinks = { id: 'drinks', name: 'Drinks' };
    publishCatalogue({ owner: 'sale', baseUrl, status: 'ready', currency: 'EUR', traits: createPosConnector().traits.product,
      products: [{ id: 'tea', categories: [drinks] }] });
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('card-categories').textContent).toContain('Drinks'));
    const usdLine = screen.getByTestId('reports-currency-USD').textContent;
    fireEvent.click(screen.getByTestId('card-products-open'));
    const sheet = within(await screen.findByTestId('report-sheet'));
    const trigger = sheet.getByTestId('report-sheet-category');
    expect(trigger.textContent).toBe('All categories');
    expect(trigger.getAttribute('aria-label')).toBe('Category: All categories');
    const ctx = closureContext('EUR', { name: 'Test shop' });
    expect(sheet.getAllByTestId('report-sheet-row')).toHaveLength(2);
    expect(sheet.getByTestId('report-sheet-status').textContent).toBe(`2 orders · ${ctx.formatMoney('15.00')}`);
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTestId('report-sheet-category-drinks'));
    expect(trigger.textContent).toBe('Drinks');
    expect(screen.getByTestId('reports-currency-USD').textContent).toBe(usdLine);
    expect(trigger.getAttribute('aria-label')).toBe('Category: Drinks');
    expect(sheet.getAllByTestId('report-sheet-row').map((row) => within(row).getAllByRole('cell')[0].textContent)).toEqual(['Tea']);
    expect(sheet.getByTestId('report-sheet-status').textContent).toBe(`1 product · ${ctx.formatMoney('3.00')} net`);
    fireEvent.click(sheet.getByTestId('report-sheet-export'));
    const today = localDay(new Date());
    expect(downloadCsv).toHaveBeenCalledWith(`top-products-drinks-${today}-${today}.csv`,
      `"Product","Qty","Amount"\r\n"Tea","1","${ctx.formatMoney('3.00')}"\r\n"All products","1","${ctx.formatMoney('3.00')}"`);
    fireEvent.click(sheet.getByTestId('report-sheet-close'));
    await waitFor(() => expect(screen.queryByTestId('report-sheet')).toBeNull());
    fireEvent.click(screen.getByTestId('card-products-open'));
    expect((await screen.findByTestId('report-sheet-category')).textContent).toBe('All categories');
    expect(screen.getAllByTestId('report-sheet-row')).toHaveLength(2);
  });

  it('highlights the chosen Top products category, checks its row and clears it in one press', async () => {
    wideWindow();
    publishCatalogue({ owner: 'sale', baseUrl, status: 'ready', currency: 'EUR', traits: createPosConnector().traits.product,
      products: [{ id: 'shirt', categories: [{ id: 'clothing', name: 'Clothing' }] }] });
    const sheet = within(await openProductsReport());
    const trigger = sheet.getByTestId('report-sheet-category');
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTestId('report-sheet-category-clothing'));
    expect(trigger.parentElement!.getAttribute('data-class')?.split(' ')).toContain('bg-primary/10');
    expect(sheet.getByTestId('report-sheet-category-clear')).toBeTruthy();
    fireEvent.click(trigger);
    const chosen = await screen.findByTestId('report-sheet-category-clothing');
    expect(chosen.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('report-sheet-category-all').getAttribute('aria-checked')).toBe('false');
    fireEvent.click(chosen);
    fireEvent.click(sheet.getByTestId('report-sheet-category-clear'));
    expect(trigger.getAttribute('aria-label')).toBe('Category: All categories');
    expect(sheet.queryByTestId('report-sheet-category-clear')).toBeNull();
  });

  it('exports only ticked orders and keeps the ticks when the sheet closes', async () => {
    wideWindow();
    await store.orders.insert(order(1200, 'cash'));
    await store.orders.insert(order(800, 'external'));
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('card-orders-figure').textContent).toBe('2'));
    fireEvent.click(screen.getByTestId('card-orders-open'));
    const sheet = within(await screen.findByTestId('report-sheet'));
    expect(sheet.queryByTestId('report-sheet-category')).toBeNull();
    const rows = sheet.getAllByTestId('report-sheet-row');
    expect(rows).toHaveLength(2);
    const ticks = rows.map((row) => within(row).getByTestId('report-sheet-tick'));
    const tickAllRow = within(sheet.getByTestId('report-sheet-tick-all-row'));
    const tickAll = tickAllRow.getByTestId('report-sheet-tick-all');
    expect(tickAllRow.getByText('All orders')).toBeTruthy();
    expect(sheet.queryByTestId('report-sheet-left-out')).toBeNull();
    const checked = () => [tickAll, ...ticks].map((tick) => tick.getAttribute('aria-checked'));
    expect(checked()).toEqual(['true', 'true', 'true']);
    const firstRef = ticks[0].getAttribute('aria-label')!.slice('Include '.length);
    fireEvent.click(ticks[0]);
    const status = sheet.getByTestId('report-sheet-status');
    expect(status.textContent).toBe('1 of 2 counted · the numbers follow');
    expect(status.textContent).not.toContain('left out');
    expect(tickAllRow.getByTestId('report-sheet-left-out').textContent).toBe('1 left out');
    expect(checked()).toEqual(['mixed', 'false', 'true']);
    expect(rows[0].getAttribute('data-class')).toContain('opacity-50');
    expect(within(rows[0]).getByText(firstRef).getAttribute('data-class')).toContain('text-foreground');
    fireEvent.click(sheet.getByTestId('report-sheet-export'));
    const [, csv] = vi.mocked(downloadCsv).mock.calls[0];
    expect(csv.split('\r\n')).toHaveLength(3);
    expect(csv).not.toContain(`"${firstRef}"`);

    fireEvent.click(tickAll);
    expect(checked()).toEqual(['true', 'true', 'true']);
    expect(sheet.queryByTestId('report-sheet-left-out')).toBeNull();
    expect(status.textContent).toBe('2 of 2 counted');
    expect(status.textContent).not.toContain('left out');
    fireEvent.click(tickAll);
    expect(checked()).toEqual(['false', 'false', 'false']);
    expect(tickAllRow.getByTestId('report-sheet-left-out').textContent).toBe('2 left out');
    fireEvent.click(sheet.getByTestId('report-sheet-close'));
    await waitFor(() => expect(screen.queryByTestId('report-sheet')).toBeNull());
    fireEvent.click(screen.getByTestId('card-orders-open'));
    const reopened = within(await screen.findByTestId('report-sheet'));
    expect(reopened.getAllByRole('checkbox', { checked: false })).toHaveLength(3);
    expect(reopened.getByTestId('report-sheet-left-out').textContent).toBe('2 left out');
    expect(reopened.getByTestId('report-sheet-status').textContent).not.toContain('left out');
  });

  it('All orders unticks and ticks all 61 orders while the sheet lists 60', async () => {
    for (let i = 0; i < 61; i++) await store.orders.insert(order(100, 'cash'));
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('card-orders-figure').textContent).toBe('61'));
    fireEvent.click(screen.getByTestId('card-orders-open'));
    const sheet = within(await screen.findByTestId('report-sheet'));
    expect(sheet.getAllByTestId('report-sheet-row')).toHaveLength(60);
    expect(sheet.getByTestId('report-sheet-more').textContent).toBe('and 1 more');
    expect(sheet.getByTestId('report-sheet-status').textContent).toBe('61 of 61 counted');
    const ctx = closureContext('EUR', { name: 'Test shop' });
    fireEvent.click(sheet.getByTestId('report-sheet-tick-all'));
    expect(sheet.getByTestId('report-sheet-left-out').textContent).toBe('61 left out');
    expect(sheet.getByTestId('report-sheet-status').textContent).toBe('0 of 61 counted · the numbers follow');
    fireEvent.click(sheet.getByTestId('report-sheet-export'));
    expect(vi.mocked(downloadCsv).mock.calls[0][1].split('\r\n')).toEqual([
      '"Order","Time","Payment","Total"', `"Counted","","","${ctx.formatMoney('0.00')}"`,
    ]);
    fireEvent.click(sheet.getByTestId('report-sheet-tick-all'));
    expect(sheet.queryByTestId('report-sheet-left-out')).toBeNull();
    fireEvent.click(sheet.getByTestId('report-sheet-export'));
    const lines = vi.mocked(downloadCsv).mock.calls[1][1].split('\r\n');
    expect(lines).toHaveLength(63);
    expect(lines.at(-1)).toBe(`"Counted","","","${ctx.formatMoney('61.00')}"`);
  });

  it('a left-out order leaves the cards and returns with ×', async () => {
    wideWindow();
    await store.orders.insert(order(1200, 'cash'));
    await store.orders.insert(order(800, 'external'));
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('card-orders-figure').textContent).toBe('2'));
    fireEvent.click(screen.getByTestId('card-orders-open'));
    const cardPaymentTick = () => within(screen.getAllByTestId('report-sheet-row').find((row) => within(row).queryByText('Card terminal'))!).getByTestId('report-sheet-tick');
    fireEvent.click(cardPaymentTick());
    fireEvent.click(screen.getByTestId('report-sheet-close'));
    expect(screen.getByTestId('card-orders-figure').textContent).toBe('1');
    expect(screen.getByTestId('hero-total').textContent).toBe(closureContext('EUR', { name: 'Test shop' }).formatMoney('12.00'));
    fireEvent.click(screen.getByTestId('hero-compare'));
    fireEvent.click(screen.getByTestId('hero-compare-week'));
    expect(screen.getByTestId('reports-orders-left-out').textContent).toBe('1 order left out');
    fireEvent.click(screen.getByTestId('reports-orders-left-out'));
    expect(cardPaymentTick().getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByTestId('report-sheet-close'));
    fireEvent.click(screen.getByTestId('reports-orders-left-out-clear'));
    expect(screen.queryByTestId('reports-orders-left-out')).toBeNull();
    expect(screen.getByTestId('card-orders-figure').textContent).toBe('2');
    fireEvent.click(screen.getByTestId('card-orders-open'));
    fireEvent.click(screen.getByTestId('report-sheet-tick-all'));
    fireEvent.click(screen.getByTestId('report-sheet-close'));
    expect(screen.getByTestId('reports-orders-left-out').textContent).toBe('2 orders left out');
    expect(screen.getByTestId('card-orders-empty').textContent).toBe('Every order is left out');
  });

  it('the orders-left-out chip joins the filter chips at 390 and 1024 px and both presses work on a phone', async () => {
    const { clientWidth, clientHeight } = document.documentElement;
    setWindowWidth(390, 844);
    try {
      await store.orders.insert(order(1200, 'cash'));
      saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
      render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
      await waitFor(() => expect(screen.getByTestId('card-orders-figure').textContent).toBe('1'));
      fireEvent.click(screen.getByTestId('card-orders-open'));
      fireEvent.click(screen.getByTestId('report-sheet-tick'));
      fireEvent.click(screen.getByTestId('report-sheet-close'));
      const chips = within(screen.getByTestId('sales-filters-chips'));
      fireEvent.click(chips.getByTestId('reports-orders-left-out'));
      expect(screen.getByTestId('report-sheet-title').textContent).toBe('Orders');
      expect(screen.getByTestId('report-sheet-tick').getAttribute('aria-checked')).toBe('false');
      fireEvent.click(screen.getByTestId('report-sheet-close'));
      act(() => setWindowWidth(1024, 768));
      expect(within(screen.getByTestId('sales-filters-chips')).getByTestId('reports-orders-left-out').textContent).toBe('1 order left out');
      act(() => setWindowWidth(390, 844));
      fireEvent.click(within(screen.getByTestId('sales-filters-chips')).getByTestId('reports-orders-left-out-clear'));
      expect(screen.queryByTestId('reports-orders-left-out')).toBeNull();
      expect(screen.getByTestId('card-orders-figure').textContent).toBe('1');
    } finally {
      act(() => setWindowWidth(clientWidth, clientHeight));
    }
  });

  it('a filter change counts left-out orders again', async () => {
    await store.orders.insert(order(1200, 'cash'));
    await store.orders.insert(order(800, 'external', { syncStatus: 'pending' }));
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('card-orders-figure').textContent).toBe('2'));
    fireEvent.click(screen.getByTestId('card-orders-open'));
    fireEvent.click(screen.getAllByTestId('report-sheet-tick')[0]);
    fireEvent.click(screen.getByTestId('report-sheet-close'));
    expect(screen.getByTestId('reports-orders-left-out').textContent).toBe('1 order left out');
    fireEvent.click(screen.getByTestId('sales-filter-status'));
    fireEvent.click(screen.getByTestId('sales-filter-status-option-pending'));
    expect(screen.queryByTestId('reports-orders-left-out')).toBeNull();
    fireEvent.click(screen.getByTestId('sales-filter-status'));
    fireEvent.click(screen.getByTestId('sales-filter-status-option-all'));
    expect(screen.getByTestId('card-orders-figure').textContent).toBe('2');
    fireEvent.click(screen.getByTestId('card-orders-open'));
    expect(within(screen.getByTestId('report-sheet')).getAllByRole('checkbox', { checked: true })).toHaveLength(3);
  });

  // 20 June 2026 is a Saturday: at midnight This Week gets a new last day, the other two keep their days.
  it.each([
    { period: 'thisWeek', left: null, figure: '2' },
    { period: 'lastWeek', left: '1 order left out', figure: '1' },
    { period: 'custom', left: '1 order left out', figure: '1' },
  ])('at midnight orders left out on $period count again only if its days changed', async ({ period, left, figure }) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      vi.setSystemTime(new Date(2026, 5, 20, 23, 55));
      for (const day of [10, 11, 16, 17]) {
        await store.orders.insert(order(1200, 'cash', { createdAt: new Date(2026, 5, day, 12).toISOString() }));
      }
      mount();
      fireEvent.click(await screen.findByTestId('sales-filter-period'));
      if (period === 'custom') {
        fireEvent.click(screen.getByTestId('sales-filter-period-calendar-day-2026-06-10'));
        fireEvent.click(screen.getByTestId('sales-filter-period-calendar-day-2026-06-12'));
        fireEvent.click(screen.getByTestId('sales-filter-period-apply'));
      } else fireEvent.click(screen.getByTestId(`sales-filter-period-${period}`));
      await waitFor(() => expect(screen.getByTestId('card-orders-figure').textContent).toBe('2'));
      fireEvent.click(screen.getByTestId('card-orders-open'));
      fireEvent.click(screen.getAllByTestId('report-sheet-tick')[0]);
      fireEvent.click(screen.getByTestId('report-sheet-close'));
      expect(screen.getByTestId('reports-orders-left-out').textContent).toBe('1 order left out');
      await act(async () => { vi.advanceTimersByTime(6 * 60_000); });
      await waitFor(() => expect(screen.getByTestId('card-orders-figure').textContent).toBe(figure));
      expect(screen.queryByTestId('reports-orders-left-out')?.textContent ?? null).toBe(left);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a period or cashier change counts left-out orders again', async () => {
    await store.orders.insert(order(1200, 'cash', { cashierRef: 'ana@store.test' }));
    await store.orders.insert(order(800, 'external', { cashierRef: 'ben@store.test' }));
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('card-orders-figure').textContent).toBe('2'));

    fireEvent.click(screen.getByTestId('card-orders-open'));
    fireEvent.click(screen.getAllByTestId('report-sheet-tick')[0]);
    fireEvent.click(screen.getByTestId('report-sheet-close'));
    expect(screen.getByTestId('reports-orders-left-out').textContent).toBe('1 order left out');
    fireEvent.click(await screen.findByTestId('sales-filter-period'));
    fireEvent.click(await screen.findByTestId('sales-filter-period-yesterday'));
    await waitFor(() => expect(screen.queryByTestId('reports-orders-left-out')).toBeNull());
    fireEvent.click(await screen.findByTestId('sales-filter-period'));
    fireEvent.click(await screen.findByTestId('sales-filter-period-today'));
    await waitFor(() => expect(screen.getByTestId('card-orders-figure').textContent).toBe('2'));
    expect(screen.queryByTestId('reports-orders-left-out')).toBeNull();

    fireEvent.click(screen.getByTestId('card-orders-open'));
    fireEvent.click(screen.getAllByTestId('report-sheet-tick')[0]);
    fireEvent.click(screen.getByTestId('report-sheet-close'));
    expect(screen.getByTestId('reports-orders-left-out').textContent).toBe('1 order left out');
    fireEvent.click(await screen.findByTestId('sales-filter-cashier'));
    fireEvent.click(await screen.findByTestId('sales-filter-cashier-option-ana@store.test'));
    await waitFor(() => expect(screen.queryByTestId('reports-orders-left-out')).toBeNull());
    fireEvent.click(await screen.findByTestId('sales-filter-cashier'));
    fireEvent.click(await screen.findByTestId('sales-filter-cashier-option-all'));
    await waitFor(() => expect(screen.getByTestId('card-orders-figure').textContent).toBe('2'));
    expect(screen.queryByTestId('reports-orders-left-out')).toBeNull();
  });
});

describe('without stored store settings', () => {
  const read: StoreSettings = { storeName: 'Read shop', currency: 'DKK', location: { id: 'loc', name: 'Main', countryCode: 'dk', addressLine: 'Torvet 1' } };
  const forget = () => localStorage.removeItem(`medusapos.settings.${baseUrl}`);
  // The gate's block: 'none' while it is out of sight.
  const block = () => getComputedStyle(screen.getByTestId('reports-settings-gate')).display;
  const gateProps = () => vi.mocked(StoreSettingsGate).mock.lastCall![0];
  // Hands settings over without storing them, as on a device that refuses the write.
  const handOver = () => act(async () => { gateProps().onSettings!(read); });
  const expectOnlyGate = () => {
    expect(block()).not.toBe('none');
    expect(gateProps()).toMatchObject({ hidden: true, showUntilSettings: true });
    for (const id of ['sales-room', 'closures-view', 'reports-loading', 'reports-no-currency']) expect(screen.queryByTestId(id)).toBeNull();
    expect(document.body.textContent).not.toContain('not loaded yet');
  };
  const expectOutOfSight = () => expect([block(), gateProps().showUntilSettings]).toEqual(['none', false]);

  it('Sales shows the gate until it hands settings over, then the report in their currency, on the same gate', async () => {
    forget();
    await store.orders.insert(order(1200, 'cash', { currency: 'DKK' }));
    mount();
    expectOnlyGate();
    await handOver();
    const total = closureContext('DKK', { name: 'Read shop' }).formatMoney('12.00');
    await waitFor(() => expect(screen.getByTestId('hero-total').textContent).toBe(total));
    expectOutOfSight();
    expect(gate.mount).toHaveBeenCalledOnce();
    expect(gate.unmount).not.toHaveBeenCalled();
  });

  it('Closures shows the gate too, then the closures under the name handed over', async () => {
    mount();
    await openClosures();
    cleanup();
    for (const mock of [gate.mount, gate.unmount]) mock.mockClear();
    forget();
    mount();
    expectOnlyGate();
    await handOver();
    expect((await screen.findByTestId('closures-register')).textContent).toBe('Read shop · Register 1');
    expectOutOfSight();
    expect(gate.mount).toHaveBeenCalledOnce();
    expect(gate.unmount).not.toHaveBeenCalled();
  });

  it('shows the gate, not Loading…, while the order store is still opening', async () => {
    forget();
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), orders: null });
    mount();
    expectOnlyGate();
    await handOver();
    expect(screen.getByTestId('reports-loading')).toBeTruthy();
    expectOutOfSight();
  });

  it('takes the currency of the Sale\'s catalogue, and mounts no gate', async () => {
    forget();
    publishCatalogue({ owner: 'sale', baseUrl, status: 'loading', currency: 'DKK', traits: createPosConnector().traits.product, products: [] });
    await store.orders.insert(order(1200, 'cash', { currency: 'DKK' }));
    mount();
    const total = closureContext('DKK', { name: '' }).formatMoney('12.00');
    await waitFor(() => expect(screen.getByTestId('hero-total').textContent).toBe(total));
    expect(screen.queryByTestId('reports-settings-gate')).toBeNull();
    expect(gate.mount).not.toHaveBeenCalled();
  });

  it('with stored settings the gate stays out of sight, and they win over what it hands over and the catalogue', async () => {
    gate.publishOnce = true;
    saveCachedSettings(localStorage, baseUrl, { ...read, storeName: 'Stored shop', currency: 'SEK' });
    mount();
    expectOutOfSight();
    await handOver();
    expectOutOfSight();
    await openClosures();
    expect(screen.getByTestId('closures-register').textContent).toBe('Stored shop · Register 1');
    fireEvent.click(screen.getByTestId('closures-back'));
    const total = closureContext('SEK', { name: 'Stored shop' }).formatMoney('0.00');
    await waitFor(() => expect(screen.getByTestId('hero-total').textContent).toBe(total));
  });

  it('what one store handed over is not used for the next store', async () => {
    forget();
    let signIn!: ReturnType<typeof useSession>['signIn'];
    function Probe() { ({ signIn } = useSession()); return null; }
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    render(<SessionProvider><Probe /><ReportsScreen /><PortalHost /></SessionProvider>);
    await handOver();
    expect(await screen.findByTestId('sales-room')).toBeTruthy();
    vi.mocked(login).mockResolvedValueOnce({ baseUrl: `${baseUrl}.other`, email: 'admin@store.test', token: 'token' });
    await act(async () => { await signIn(`${baseUrl}.other`, 'admin@store.test', 'secret'); });
    expectOnlyGate();
  });
});

describe('the header', () => {
  it('on a wide window there is no title bar; the main landmark is named Reports', async () => {
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    setWindowWidth(1024, 768);
    render(<SessionProvider><AppFrame signedIn><ReportsScreen /></AppFrame></SessionProvider>);
    expect(await screen.findByTestId('sales-room')).toBeTruthy();
    const header = screen.getByTestId('header-left');
    expect(header.dataset.headerShown).toBe('false');
    expect(header.dataset.title).toBe('Reports');
    expect(screen.queryByTestId('frame-menu')).toBeNull();
    expect(screen.getByRole('main', { name: 'Reports' }).contains(screen.getByTestId('sales-room'))).toBe(true);
  });

  it('on a phone the header stays, with the frame\'s Menu', async () => {
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    setWindowWidth(390, 844);
    render(<SessionProvider><AppFrame signedIn><ReportsScreen /></AppFrame></SessionProvider>);
    expect(await screen.findByTestId('sales-room')).toBeTruthy();
    const header = screen.getByTestId('header-left');
    expect(header.dataset.headerShown).toBe('true');
    expect(header.contains(screen.getByTestId('frame-menu'))).toBe(true);
  });
  it('the account avatar sits in a top row on a wide window and is the header\'s right button on a phone (row 14a)', async () => {
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    const open = vi.fn();
    const mountFramed = () => render(<SessionProvider><AppFrame signedIn><AccountPublisher open={open} /><ReportsScreen /></AppFrame></SessionProvider>);
    setWindowWidth(1024, 768);
    const { unmount } = mountFramed();
    expect(await screen.findByTestId('sales-room')).toBeTruthy();
    const avatar = screen.getByTestId('area-user-menu');
    expect(screen.getByRole('main', { name: 'Reports' }).contains(avatar)).toBe(true);
    expect(avatar.compareDocumentPosition(screen.getByTestId('sales-room')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(avatar);
    expect(open).toHaveBeenCalledOnce();
    unmount();
    setWindowWidth(390, 844);
    mountFramed();
    expect(await screen.findByTestId('sales-room')).toBeTruthy();
    const phoneAvatar = screen.getByTestId('area-user-menu');
    expect(screen.getByRole('main', { name: 'Reports' }).contains(phoneAvatar)).toBe(false);
    expect(screen.getByTestId('header-right').contains(phoneAvatar)).toBe(true);
  });
  it('on a wide window the Closures header carries the avatar; on a phone it stays in the stack header', async () => {
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    const mountFramed = () => render(<SessionProvider><AppFrame signedIn><AccountPublisher open={vi.fn()} /><ReportsScreen /></AppFrame></SessionProvider>);
    setWindowWidth(1024, 768);
    const { unmount } = mountFramed();
    await openClosures();
    expect(screen.getAllByTestId('area-user-menu')).toHaveLength(1);
    expect(screen.getByTestId('closures-header').contains(screen.getByTestId('area-user-menu'))).toBe(true);
    unmount();
    setWindowWidth(390, 844);
    mountFramed();
    // The area keeps the cashier's view (#1542), so the remount is already on Closures.
    await screen.findByTestId('closures-header');
    expect(screen.getByTestId('closures-header').contains(screen.queryByTestId('area-user-menu'))).toBe(false);
  });

});

describe('the Sales cashier menu', () => {
  const menuOptions = () => screen.getAllByTestId(/^sales-filter-cashier-option-(?!.*-check$)/);
  const seedTwoCashiers = async () => {
    await store.orders.insert(order(1200, 'cash', { cashierRef: 'ana@store.test' }));
    await store.orders.insert(order(800, 'external', { cashierRef: 'ben@store.test' }));
  };

  it('lists a cashier who signed in today with no sale, by their remembered name', async () => {
    localStorage.setItem('medusapos.cashier-signins.' + baseUrl, JSON.stringify([{ email: 'cy@store.test', at: new Date().toISOString() }]));
    localStorage.setItem('medusapos.cashiers.' + baseUrl, JSON.stringify({ 'cy@store.test': 'Cy Young' }));
    mount();
    fireEvent.click(await screen.findByTestId('sales-filter-cashier'));
    expect(screen.getByTestId('sales-filter-cashier-option-cy@store.test').textContent).toBe('Cy Young');
  });

  it('a past period lists only that period\'s cashiers', async () => {
    const [year, month, date] = dayBefore(localDay(new Date())).split('-').map(Number);
    await store.orders.insert(order(1200, 'cash', { cashierRef: 'ana@store.test', createdAt: new Date(year, month - 1, date, 23, 50).toISOString() }));
    await store.orders.insert(order(800, 'external', { cashierRef: 'ben@store.test' }));
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    fireEvent.click(await screen.findByTestId('sales-filter-period'));
    fireEvent.click(await screen.findByTestId('sales-filter-period-yesterday'));
    fireEvent.click(screen.getByTestId('sales-filter-cashier'));
    await waitFor(() => expect(menuOptions().map((option) => option.getAttribute('data-testid')))
      .toEqual(['sales-filter-cashier-option-all', 'sales-filter-cashier-option-ana@store.test']));
  });

  it('lists Everyone, the cashiers in the till\'s sales and the signed-in user, with no email in any item', async () => {
    await seedTwoCashiers();
    mount();
    const ctx = closureContext('EUR', { name: 'Test shop' });
    await waitFor(() => expect(screen.getByTestId('hero-total').textContent).toBe(ctx.formatMoney('20.00')));
    fireEvent.click(screen.getByTestId('sales-filter-cashier'));
    expect(menuOptions().map((option) => option.getAttribute('data-testid'))).toEqual(['sales-filter-cashier-option-all',
      'sales-filter-cashier-option-admin@store.test', 'sales-filter-cashier-option-ana@store.test',
      'sales-filter-cashier-option-ben@store.test']);
    expect(menuOptions().slice(1).map((option) => option.textContent)).toEqual(['admin', 'ana', 'ben']);
    for (const option of menuOptions()) expect(option.textContent).not.toContain('@');
  });

  it('narrows the figures to the chosen cashier\'s sales, keeps them listed, and Everyone shows them all again', async () => {
    await seedTwoCashiers();
    mount();
    const ctx = closureContext('EUR', { name: 'Test shop' });
    await waitFor(() => expect(screen.getByTestId('hero-total').textContent).toBe(ctx.formatMoney('20.00')));
    fireEvent.click(screen.getByTestId('sales-filter-cashier'));
    fireEvent.click(screen.getByTestId('sales-filter-cashier-option-ben@store.test'));
    await waitFor(() => expect(screen.getByTestId('hero-total').textContent).toBe(ctx.formatMoney('8.00')));
    expect(screen.getByTestId('card-orders-figure').textContent).toBe('1');
    expect(screen.getByTestId('sales-filter-cashier').textContent).toBe('ben');
    fireEvent.click(screen.getByTestId('sales-filter-cashier'));
    expect(menuOptions().map((option) => option.textContent)).toEqual(['Everyone', 'admin', 'ana', 'ben']);
    fireEvent.click(screen.getByTestId('sales-filter-cashier-option-all'));
    await waitFor(() => expect(screen.getByTestId('hero-total').textContent).toBe(ctx.formatMoney('20.00')));
    expect(screen.getByTestId('card-orders-figure').textContent).toBe('2');
  });

  it('lists Everyone and the signed-in user when the till has no sales, and asks the store for no cashier list', async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () => new Response('{}', { status: 404 }));
    vi.stubGlobal('fetch', fetchSpy);
    mount();
    expect(await screen.findByTestId('sales-room')).toBeTruthy();
    fireEvent.click(screen.getByTestId('sales-filter-cashier'));
    expect(menuOptions().map((option) => option.getAttribute('data-testid')))
      .toEqual(['sales-filter-cashier-option-all', 'sales-filter-cashier-option-admin@store.test']);
    expect(screen.getByTestId('sales-filter-cashier-option-admin@store.test').textContent).toBe('admin');
    expect(fetchSpy.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('cashier'))).toEqual([]);
  });
});

describe('the Refunds card', () => {
  const ctx = closureContext('EUR', { name: 'Test shop' });
  function storeOrder(overrides: Partial<StoreOrder> = {}): StoreOrder {
    return { id: 'store-1', reference: '1001', status: 'completed', placedAt: new Date().toISOString(), currency: 'EUR',
      pricesIncludeTax: false, customer: null, lines: [], fees: [], shipping: [], coupons: [], taxLines: [], discountMinor: 0,
      discountTaxMinor: 0, taxMinor: 0, totalMinor: 1200, payments: [], refunds: [], ...overrides };
  }
  async function mountRefundable(capabilities: ServerCapabilities = { orderCreate: 1, orderRefund: 1, pluginContract: 5 },
    sale: Partial<PosOrder> = {}) {
    await store.orders.insert(order(1200, 'cash', { id: 'sale-1', ...sale }));
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token', capabilities });
    const view = render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('hero-total').textContent).toBe(ctx.formatMoney('12.00')));
    return view;
  }

  it('hides the Refunds card and reads nothing when the store cannot refund', async () => {
    // A reopened sale with a store order: the off state still reads nothing by id.
    listOrders.mockResolvedValue({ orders: [storeOrder({ id: 'web-1', totalMinor: 800 })], hasMore: false });
    await mountRefundable({ orderCreate: 1, orderRefund: 1, pluginContract: 4 }, { storeOrderId: 'store-old' });
    expect(screen.getByTestId('card-where-sold-figure').textContent).toBe(ctx.formatMoney('12.00'));
    expect(screen.getByTestId('card-where-sold').textContent).toContain('In store');
    expect(screen.getByTestId('card-where-sold').textContent).not.toContain('Online');
    expect(screen.getByTestId('card-orders')).toBeTruthy();
    expect(screen.queryByTestId('card-refunds')).toBeNull();
    cleanup();
    mount();
    await waitFor(() => expect(screen.getByTestId('hero-total').textContent).toBe(ctx.formatMoney('12.00')));
    expect(screen.queryByTestId('card-refunds')).toBeNull();
    expect(listOrders).not.toHaveBeenCalled();
    expect(getOrders).not.toHaveBeenCalled();
    expect(screen.queryByTestId('reports-refunds-unread')).toBeNull();
    expect(screen.queryByTestId('reports-refunds-retry')).toBeNull();
  });

  it('reads by id a reopened sale\'s store order the range missed, and counts its refund', async () => {
    listOrders.mockResolvedValue({ orders: [], hasMore: false });
    getOrders.mockResolvedValue([storeOrder({ id: 'store-old', refunds: [{ id: 'r1', amountMinor: 500 }] })]);
    await mountRefundable(undefined, { storeOrderId: 'store-old' });
    await waitFor(() => expect(screen.getByTestId('card-refunds-figure').textContent).toBe(ctx.formatMoney('5.00')));
    expect(getOrders).toHaveBeenCalledOnce();
    expect(getOrders.mock.calls[0][1]).toEqual(['store-old']);
    expect(screen.queryByTestId('reports-refunds-reading')).toBeNull();
    expect(screen.queryByTestId('reports-refunds-unread')).toBeNull();
  });

  it('stays reading while the by-id read is pending', async () => {
    listOrders.mockResolvedValue({ orders: [], hasMore: false });
    getOrders.mockReturnValue(new Promise<StoreOrder[]>(() => {}));
    await mountRefundable(undefined, { storeOrderId: 'store-old' });
    await waitFor(() => expect(getOrders).toHaveBeenCalled());
    expect(screen.getByTestId('reports-refunds-reading')).toBeTruthy();
    expect(screen.queryByTestId('reports-refunds-unread')).toBeNull();
    fireEvent.click(screen.getByTestId('card-refunds-open'));
    const sheet = await screen.findByTestId('report-sheet');
    expect(within(sheet).getByTestId('report-sheet-empty').textContent).toBe('Refunds are still being read from the store.');
  });

  it('says the refunds could not be read when the by-id read fails', async () => {
    listOrders.mockResolvedValue({ orders: [], hasMore: false });
    getOrders.mockRejectedValue(new TypeError('Failed to fetch'));
    await mountRefundable(undefined, { storeOrderId: 'store-old' });
    expect((await screen.findByTestId('reports-refunds-unread')).textContent)
      .toBe("Refunds couldn't be read from the store, so the Refunds card may be short.");
    expect(getOrders).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('reports-refunds-reading')).toBeNull();
    fireEvent.click(screen.getByTestId('card-refunds-open'));
    const sheet = await screen.findByTestId('report-sheet');
    expect(within(sheet).getByTestId('report-sheet-empty').textContent).toBe("Refunds couldn't be read from the store.");
  });

  it('shows the reading note on the Sales screen while the store read is pending', async () => {
    listOrders.mockReturnValue(new Promise<StoreOrderPage>(() => {}));
    await mountRefundable();
    await waitFor(() => expect(listOrders).toHaveBeenCalled());
    expect(screen.getByTestId('reports-refunds-reading').textContent)
      .toBe('Refunds are still being read from the store, so the Refunds card may be short.');
    expect(screen.queryByTestId('reports-refunds-unread')).toBeNull();
  });

  it('counts the store\'s refund on the till\'s sale', async () => {
    wideWindow();
    listOrders.mockResolvedValue({ orders: [storeOrder({ clientOrderId: 'sale-1', refunds: [{ id: 'r1', amountMinor: 500 }] })], hasMore: false });
    await mountRefundable();
    await waitFor(() => expect(screen.getByTestId('card-refunds-figure').textContent).toBe(ctx.formatMoney('5.00')));
    expect(screen.getByTestId('hero-total').textContent).toBe(ctx.formatMoney('12.00'));
    fireEvent.click(screen.getByTestId('card-refunds-open'));
    const sheet = await screen.findByTestId('report-sheet');
    expect(within(sheet).getAllByTestId('report-sheet-row').map((row) => row.textContent))
      .toEqual([`sale-1——${ctx.formatMoney('5.00')}`]);
    expect(screen.queryByTestId('reports-refunds-retry')).toBeNull();
  });

  it('counts the store\'s web order as Online in Where sold only', async () => {
    wideWindow();
    listOrders.mockResolvedValue({ orders: [storeOrder({ id: 'web-1', totalMinor: 800 }),
      storeOrder({ id: 'web-usd', currency: 'USD', totalMinor: 500 })], hasMore: false });
    await mountRefundable();
    await waitFor(() => expect(screen.getByTestId('card-where-sold').textContent).toContain('Online'));
    expect(screen.queryByTestId('reports-currency-USD')).toBeNull();
    expect(screen.queryByTestId('reports-currency-note')).toBeNull();
    expect(screen.getByTestId('hero-total').textContent).toBe(ctx.formatMoney('12.00'));
    expect(screen.getByTestId('card-where-sold-figure').textContent).toBe(ctx.formatMoney('20.00'));
    expect(screen.getByTestId('card-where-sold-ring-label').textContent).toBe('2 channels');
    expect(screen.getByTestId('card-where-sold-ring').querySelectorAll('circle')).toHaveLength(2);
    expect(screen.getByTestId('card-where-sold-ring-figure').textContent).toContain('20');
    expect(screen.queryByTestId('report-where-sold-online-note')).toBeNull();
    fireEvent.click(screen.getByTestId('card-where-sold-open'));
    const sheet = await screen.findByTestId('report-sheet');
    expect(within(sheet).getByTestId('report-sheet-status').textContent).toBe(`2 orders · ${ctx.formatMoney('20.00')}`);
    expect(within(sheet).getAllByTestId('report-sheet-row').map((row) => row.textContent))
      .toEqual([`In store1${ctx.formatMoney('12.00')}60.0%`, `Online1${ctx.formatMoney('8.00')}40.0%`]);
  });

  it('says online orders could not be read when the store read fails, and keeps Where sold In store', async () => {
    listOrders.mockRejectedValue(new TypeError('Failed to fetch'));
    await mountRefundable();
    expect((await screen.findByTestId('report-where-sold-online-note')).textContent)
      .toBe("Online orders couldn't be read, so Where sold shows this till's sales only.");
    expect(screen.getByTestId('card-where-sold').textContent).not.toContain('Online');
  });

  it('says the refunds could not be read when the store read fails', async () => {
    listOrders.mockRejectedValue(new TypeError('Failed to fetch'));
    await mountRefundable();
    expect((await screen.findByTestId('reports-refunds-unread')).textContent)
      .toBe("Refunds couldn't be read from the store, so the Refunds card may be short.");
    expect(screen.getByTestId('card-refunds-none')).toBeTruthy();
    fireEvent.click(screen.getByTestId('card-refunds-open'));
    const sheet = await screen.findByTestId('report-sheet');
    expect(within(sheet).getByTestId('report-sheet-empty').textContent).toBe("Refunds couldn't be read from the store.");
  });

  it('says the refunds could not be read when the store has not answered for 30 seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
      listOrders.mockImplementation((context) => (context as SyncContext).fetch!('https://store.test/admin/orders') as Promise<never>);
      await mountRefundable();
      await waitFor(() => expect(listOrders).toHaveBeenCalled());
      expect(screen.queryByTestId('reports-refunds-unread')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(screen.getByTestId('reports-refunds-unread')).toBeTruthy();
      listOrders.mockReset().mockResolvedValue({ orders: [refunded()], hasMore: false });
      fireEvent.click(screen.getByTestId('reports-refunds-retry'));
      await waitFor(() => expect(screen.getByTestId('card-refunds-figure').textContent).toBe(ctx.formatMoney('5.00')));
    } finally { vi.useRealTimers(); }
  });

  const refunded = (id = 'store-1') => storeOrder({ id, clientOrderId: 'sale-1', refunds: [{ id: 'r1', amountMinor: 500 }] });

  it('Try again reads the refunds again after a failed range read', async () => {
    listOrders.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await mountRefundable();
    const retry = await screen.findByTestId('reports-refunds-retry');
    expect(retry.textContent).toBe('Try again');
    const text = screen.getByTestId('reports-refunds-unread');
    expect(text.getAttribute('role')).toBe('alert');
    expect(text.nextElementSibling).toBe(retry);
    expect(listOrders).toHaveBeenCalledOnce();
    listOrders.mockResolvedValue({ orders: [refunded()], hasMore: false });
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByTestId('card-refunds-figure').textContent).toBe(ctx.formatMoney('5.00')));
    expect(screen.queryByTestId('reports-refunds-unread')).toBeNull();
    expect(screen.queryByTestId('reports-refunds-retry')).toBeNull();
    expect(screen.queryByTestId('report-where-sold-online-note')).toBeNull();
    expect(listOrders).toHaveBeenCalledTimes(2);
  });

  it('Try again after a failed by-id read reads the range and then the ids again', async () => {
    listOrders.mockResolvedValue({ orders: [], hasMore: false });
    getOrders.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue([refunded('store-old')]);
    await mountRefundable(undefined, { storeOrderId: 'store-old' });
    const retry = await screen.findByTestId('reports-refunds-retry');
    expect(listOrders).toHaveBeenCalledOnce();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByTestId('card-refunds-figure').textContent).toBe(ctx.formatMoney('5.00')));
    expect(listOrders).toHaveBeenCalledTimes(2);
    expect(getOrders.mock.calls.map(([, ids]) => ids)).toEqual([['store-old'], ['store-old']]);
    expect(listOrders.mock.invocationCallOrder[1]).toBeLessThan(getOrders.mock.invocationCallOrder[1]);
    expect(screen.queryByTestId('reports-refunds-retry')).toBeNull();
  });

  it('shows no Try again while the second read runs, and brings it back when that fails too', async () => {
    let fail!: (error: Error) => void;
    listOrders.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockReturnValueOnce(new Promise<StoreOrderPage>((_, reject) => { fail = reject; }));
    await mountRefundable();
    fireEvent.click(await screen.findByTestId('reports-refunds-retry'));
    await screen.findByTestId('reports-refunds-reading');
    expect(screen.queryByTestId('reports-refunds-retry')).toBeNull();
    expect(screen.queryByTestId('reports-refunds-unread')).toBeNull();
    await waitFor(() => expect(listOrders).toHaveBeenCalledTimes(2));
    await act(async () => { fail(new TypeError('Failed to fetch')); });
    expect(await screen.findByTestId('reports-refunds-retry')).toBeTruthy();
    expect(screen.getByTestId('reports-refunds-unread')).toBeTruthy();
    expect(listOrders).toHaveBeenCalledTimes(2);
  });

  describe('when the connection returns', () => {
    const page = (...orders: StoreOrder[]): StoreOrderPage => ({ orders, hasMore: false });
    const failure = () => new TypeError('Failed to fetch');
    // Renders the page with the new network state, then gives a read it would start the time to reach the store.
    async function setOnline(view: ReturnType<typeof render>, online: boolean) {
      vi.mocked(useNetworkOnline).mockReturnValue(online);
      await settlePresses(view, <SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
      expect(!!screen.queryByTestId('reports-offline')).toBe(!online);
      await act(async () => { await new Promise((done) => setTimeout(done, 30)); });
    }

    it.each([['opened offline', false], ['that lost its connection while open', true]])('a page %s reads failed refunds and web orders again', async (_name, openedOnline) => {
      vi.mocked(useNetworkOnline).mockReturnValue(openedOnline);
      listOrders.mockRejectedValueOnce(failure());
      const view = await mountRefundable();
      await screen.findByTestId('reports-refunds-retry');
      if (openedOnline) await setOnline(view, false);
      expect(listOrders).toHaveBeenCalledOnce();
      let answer!: (orders: StoreOrderPage) => void;
      listOrders.mockReturnValue(new Promise<StoreOrderPage>((resolve) => { answer = resolve; }));
      await setOnline(view, true);
      expect(screen.getByTestId('reports-refunds-reading')).toBeTruthy();
      expect(screen.queryByTestId('reports-refunds-retry')).toBeNull();
      await act(async () => { answer(page(refunded(), storeOrder({ id: 'web-1', totalMinor: 800 }))); });
      await waitFor(() => expect(screen.getByTestId('card-refunds-figure').textContent).toBe(ctx.formatMoney('5.00')));
      expect(screen.getByTestId('card-where-sold').textContent).toContain('Online');
      expect(screen.queryByTestId('reports-refunds-unread')).toBeNull();
      expect(screen.queryByTestId('reports-refunds-retry')).toBeNull();
      expect(screen.queryByTestId('report-where-sold-online-note')).toBeNull();
      expect(listOrders).toHaveBeenCalledTimes(2);
      expect(listOrders.mock.calls[1][1]).toEqual(listOrders.mock.calls[0][1]);
    });

    it('reads nothing after a failed read while the connection stays, or once it goes away', async () => {
      listOrders.mockRejectedValue(failure());
      const view = await mountRefundable();
      await screen.findByTestId('reports-refunds-retry');
      await setOnline(view, true);
      expect(listOrders).toHaveBeenCalledOnce();
      await setOnline(view, false);
      await setOnline(view, false);
      expect(listOrders).toHaveBeenCalledOnce();
      expect(screen.getByTestId('reports-refunds-retry')).toBeTruthy();
      await setOnline(view, true);
      expect(listOrders).toHaveBeenCalledTimes(2);
    });

    it('says so when the new read fails too, and reads once more on the next return', async () => {
      vi.mocked(useNetworkOnline).mockReturnValue(false);
      listOrders.mockRejectedValue(failure());
      const view = await mountRefundable();
      await screen.findByTestId('reports-refunds-retry');
      await setOnline(view, true);
      expect(await screen.findByTestId('reports-refunds-retry')).toBeTruthy();
      expect(screen.getByTestId('reports-refunds-unread')).toBeTruthy();
      expect(listOrders).toHaveBeenCalledTimes(2);
      await setOnline(view, false);
      listOrders.mockResolvedValue(page(refunded()));
      await setOnline(view, true);
      await waitFor(() => expect(screen.getByTestId('card-refunds-figure').textContent).toBe(ctx.formatMoney('5.00')));
      expect(listOrders).toHaveBeenCalledTimes(3);
    });

    it('starts no second read while the first is still running', async () => {
      listOrders.mockReturnValue(new Promise<StoreOrderPage>(() => {}));
      const view = await mountRefundable();
      await waitFor(() => expect(listOrders).toHaveBeenCalledOnce());
      await setOnline(view, false);
      await setOnline(view, true);
      expect(screen.getByTestId('reports-refunds-reading')).toBeTruthy();
      expect(listOrders).toHaveBeenCalledOnce();
    });

    it('reads nothing for a complete read of a period that ended before today', async () => {
      listOrders.mockResolvedValue(page(refunded()));
      const view = await mountRefundable();
      fireEvent.click(screen.getByTestId('sales-filter-period'));
      fireEvent.click(await screen.findByTestId('sales-filter-period-yesterday'));
      await waitFor(() => expect(listOrders).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.queryByTestId('reports-refunds-reading')).toBeNull());
      expect(screen.queryByTestId('reports-refunds-unread')).toBeNull();
      await setOnline(view, false);
      await setOnline(view, true);
      expect(listOrders).toHaveBeenCalledTimes(2);
    });

    it('reads nothing when the store\'s refunds can\'t be read', async () => {
      const view = await mountRefundable({ orderCreate: 1, orderRefund: 1, pluginContract: 4 });
      await setOnline(view, false);
      await setOnline(view, true);
      expect(screen.queryByTestId('card-refunds')).toBeNull();
      expect(listOrders).not.toHaveBeenCalled();
    });
  });

  it('the Refunds sheet says the refunds are still being read while the store read is pending', async () => {
    listOrders.mockReturnValue(new Promise<StoreOrderPage>(() => {}));
    await mountRefundable();
    await waitFor(() => expect(listOrders).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('card-refunds-open'));
    const sheet = await screen.findByTestId('report-sheet');
    expect(within(sheet).getByTestId('report-sheet-empty').textContent).toBe('Refunds are still being read from the store.');
  });

  it('the Refunds sheet disables Print report while the store read is pending', async () => {
    listOrders.mockReturnValue(new Promise<StoreOrderPage>(() => {}));
    await mountRefundable();
    await waitFor(() => expect(listOrders).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('card-refunds-open'));
    const sheet = within(await screen.findByTestId('report-sheet'));
    expect(sheet.getByTestId('report-sheet-print').getAttribute('aria-disabled')).toBe('true');
    expect(sheet.getByTestId('report-sheet-print-waiting').textContent).toBe('Still loading refunds for this range');
  });

  async function printedSummaryWarnings() {
    document.getElementById('closure-print-frame')?.remove();
    fireEvent.click(screen.getByTestId('reports-print-summary'));
    fireEvent.click(within(await screen.findByTestId('receipt-dialog')).getByTestId('receipt-print-button'));
    const frame = document.getElementById('closure-print-frame') as HTMLIFrameElement;
    const print = vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => {});
    await waitFor(() => expect(print).toHaveBeenCalledOnce());
    return Array.from(frame.contentDocument!.querySelectorAll('p.warning')).map((p) => p.textContent);
  }

  it('Print summary carries the refunds note when the store\'s refunds couldn\'t be read', async () => {
    listOrders.mockRejectedValue(new TypeError('Failed to fetch'));
    await mountRefundable();
    await screen.findByTestId('reports-refunds-unread');
    expect(await printedSummaryWarnings())
      .toEqual(["Refunds couldn't be read from the store, so the Refunded figure may be short."]);
  });

  it('Print summary carries the reading note while the store\'s refunds are still being read', async () => {
    listOrders.mockReturnValue(new Promise<StoreOrderPage>(() => {}));
    await mountRefundable();
    await waitFor(() => expect(listOrders).toHaveBeenCalled());
    expect(await printedSummaryWarnings())
      .toEqual(['Refunds were still being read from the store, so the Refunded figure may be short.']);
  });

  it('says under the cards, in the summary and in the sheet that one order is left out, with no Try again', async () => {
    listOrders.mockResolvedValue({ orders: [], hasMore: false });
    getOrders.mockRejectedValue(new CustomerServiceError('server', 'unexpected response'));
    await mountRefundable(undefined, { storeOrderId: 'store-old' });
    expect((await screen.findByTestId('reports-refunds-skipped')).textContent)
      .toBe("1 order couldn't be read from the store, so the Refunds card may be short.");
    expect(screen.queryByTestId('reports-refunds-unread')).toBeNull();
    expect(screen.queryByTestId('reports-refunds-retry')).toBeNull();
    // The page can read once more while it mounts: print again until that read is done too.
    await vi.waitFor(async () => expect(await printedSummaryWarnings())
      .toEqual(["1 order couldn't be read from the store, so the Refunded figure may be short."]), { timeout: 5_000 });
    fireEvent.click(screen.getByTestId('card-refunds-open'));
    expect((await screen.findByTestId('report-sheet-refunds-skipped')).textContent)
      .toBe("1 order couldn't be read from the store, so refunds may be missing here.");
  });

  it('Print summary carries no refunds note once the store\'s refunds are read', async () => {
    listOrders.mockResolvedValue({ orders: [storeOrder({ clientOrderId: 'sale-1', refunds: [{ id: 'r1', amountMinor: 500 }] })], hasMore: false });
    await mountRefundable();
    await waitFor(() => expect(screen.getByTestId('card-refunds-figure').textContent).toBe(ctx.formatMoney('5.00')));
    expect(await printedSummaryWarnings()).toEqual([]);
  });

  it('says the refunds could not be read when a store order in the window is unreadable', async () => {
    // The medusa connector leaves an order it cannot parse out of `orders` and counts it in the page's `unreadable`.
    listOrders.mockResolvedValue({ orders: [storeOrder({ clientOrderId: 'sale-1', refunds: [{ id: 'r1', amountMinor: 500 }] })],
      hasMore: false, unreadable: 1 });
    await mountRefundable();
    expect((await screen.findByTestId('reports-refunds-unread')).textContent)
      .toBe("Refunds couldn't be read from the store, so the Refunds card may be short.");
    expect(screen.getByTestId('card-refunds-none')).toBeTruthy();
    expect(screen.getByTestId('card-refunds-figure').textContent).not.toBe(ctx.formatMoney('5.00'));
  });

  it('attaches refunds only once the store read is complete', async () => {
    let finish!: (page: StoreOrderPage) => void;
    listOrders
      .mockResolvedValueOnce({ orders: [storeOrder({ clientOrderId: 'sale-1', refunds: [{ id: 'r1', amountMinor: 500 }] })], hasMore: true, total: 2 })
      .mockReturnValueOnce(new Promise<StoreOrderPage>((resolve) => { finish = resolve; }));
    await mountRefundable();
    await waitFor(() => expect(listOrders).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('card-refunds-none')).toBeTruthy();
    expect(screen.queryByTestId('reports-refunds-unread')).toBeNull();
    finish({ orders: [storeOrder({ id: 'store-2' })], hasMore: false });
    await waitFor(() => expect(screen.getByTestId('card-refunds-figure').textContent).toBe(ctx.formatMoney('5.00')));
    expect(listOrders).toHaveBeenCalledTimes(2);
  });

  // The store's `created_at` is when a sale reached the store; the read's bounds are `modifiedAfter` or `dateRange.after`.
  function readWindow(query: unknown): { after: string; before: string } {
    const q = query as { modifiedAfter?: string; dateRange: { after?: string; before: string } };
    return { after: (q.modifiedAfter ?? q.dateRange.after)!, before: q.dateRange.before };
  }
  async function mountYesterday() {
    const yesterday = dayBefore(localDay(new Date()));
    const [year, month, date] = yesterday.split('-').map(Number);
    await store.orders.insert(order(1200, 'cash', { id: 'sale-1', createdAt: new Date(year, month - 1, date, 23, 50).toISOString() }));
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token',
      capabilities: { orderCreate: 1, orderRefund: 1, pluginContract: 5 } });
    render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
    fireEvent.click(await screen.findByTestId('sales-filter-period'));
    fireEvent.click(await screen.findByTestId('sales-filter-period-yesterday'));
    await waitFor(() => expect(screen.getByTestId('hero-total').textContent).toBe(ctx.formatMoney('12.00')));
    return yesterday;
  }

  it('reads the store\'s orders up to today, so a sale that synced after the range still counts its refund', async () => {
    const now = new Date();
    const syncedAt = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 10).toISOString();
    listOrders.mockImplementation(async (_context, query) => {
      const { after, before } = readWindow(query);
      const covered = Date.parse(after) <= Date.parse(syncedAt) && Date.parse(syncedAt) < Date.parse(before);
      return { orders: covered ? [storeOrder({ clientOrderId: 'sale-1', placedAt: syncedAt,
        refunds: [{ id: 'r1', amountMinor: 500 }] })] : [], hasMore: false };
    });
    await mountYesterday();
    await waitFor(() => expect(screen.getByTestId('card-refunds-figure').textContent).toBe(ctx.formatMoney('5.00')));
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
    expect(Date.parse(readWindow(listOrders.mock.calls.at(-1)![1]).before)).toBeGreaterThanOrEqual(tomorrow);
  });

  it('reads from the day before the range, for a store clock behind the till\'s', async () => {
    listOrders.mockResolvedValue({ orders: [], hasMore: false });
    const yesterday = await mountYesterday();
    // Yesterday's window starts at its compare day, the day before; the read starts the day before that.
    const [year, month, date] = dayBefore(dayBefore(yesterday)).split('-').map(Number);
    await waitFor(() => expect(Date.parse(readWindow(listOrders.mock.calls.at(-1)![1]).after))
      .toBeLessThanOrEqual(new Date(year, month - 1, date).getTime()));
    expect(screen.getByTestId('card-refunds-none')).toBeTruthy();
  });

  it('the Refunds sheet has no Try again when the refunds were read', async () => {
    wideWindow();
    listOrders.mockResolvedValue({ orders: [refunded()], hasMore: false });
    await mountRefundable();
    await waitFor(() => expect(screen.getByTestId('card-refunds-figure').textContent).toBe(ctx.formatMoney('5.00')));
    fireEvent.click(screen.getByTestId('card-refunds-open'));
    expect((await screen.findByTestId('report-sheet-row')).textContent).toBe(`sale-1——${ctx.formatMoney('5.00')}`);
    expect(screen.queryByTestId('report-sheet-refunds-retry')).toBeNull();
  });

  it('Try again in the Refunds sheet reads again, and the open sheet shows the refunds', async () => {
    wideWindow();
    let answer!: (page: StoreOrderPage) => void;
    listOrders.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockReturnValue(new Promise<StoreOrderPage>((resolve) => { answer = resolve; }));
    await mountRefundable();
    await screen.findByTestId('reports-refunds-unread');
    fireEvent.click(screen.getByTestId('card-orders-open'));
    expect(within(await screen.findByTestId('report-sheet')).queryByTestId('report-sheet-refunds-retry')).toBeNull();
    fireEvent.click(screen.getByTestId('card-refunds-open'));
    // A press can come before the button has its handler, so it is repeated, five times at most.
    const pressUntil = async (reads: number) => {
      for (let press = 0; press < 5 && listOrders.mock.calls.length < reads; press += 1) {
        const button = screen.queryByTestId('report-sheet-refunds-retry');
        await act(async () => { if (button) fireEvent.click(button); });
      }
      await waitFor(() => expect(listOrders).toHaveBeenCalledTimes(reads));
    };
    await screen.findByTestId('report-sheet-refunds-retry');
    expect(screen.queryByTestId('report-sheet-refunds-unread')).toBeNull();
    await pressUntil(2);
    // That read failed too, so the button is back for another.
    expect(await screen.findByTestId('report-sheet-refunds-retry')).toBeTruthy();
    expect(screen.getByTestId('report-sheet-empty').textContent).toBe("Refunds couldn't be read from the store.");
    await pressUntil(3);
    await waitFor(() => expect(screen.queryByTestId('report-sheet-refunds-retry')).toBeNull());
    expect(screen.getByTestId('report-sheet-empty').textContent).toBe('Refunds are still being read from the store.');
    await act(async () => { answer({ orders: [refunded()], hasMore: false }); });
    await waitFor(() => expect(screen.getByTestId('report-sheet-row').textContent).toBe(`sale-1——${ctx.formatMoney('5.00')}`));
    expect(screen.queryByTestId('report-sheet-refunds-retry')).toBeNull();
  });

  describe('left open', () => {
    const page = (...orders: StoreOrder[]): StoreOrderPage => ({ orders, hasMore: false });
    const refundOf = (amountMinor: number, id = 'store-1') => storeOrder({ id, clientOrderId: 'sale-1', refunds: [{ id: 'r1', amountMinor }] });
    const web = () => storeOrder({ id: 'web-1', totalMinor: 800 });
    const later = <T,>() => {
      let resolve!: (value: T) => void;
      return { promise: new Promise<T>((done) => { resolve = done; }), resolve: (value: T) => act(async () => { resolve(value); }) };
    };
    const refundsFigure = () => screen.getByTestId('card-refunds-figure').textContent;
    const soldFigure = () => screen.getByTestId('card-where-sold-figure').textContent;
    const showsRefund = (amount: string) => waitFor(() => expect(refundsFigure()).toBe(ctx.formatMoney(amount)));
    // Only the interval and the date are fake, so the wait for whatever a tick started is a real one.
    const elapse = (ms: number) => act(async () => {
      vi.advanceTimersByTime(ms);
      await new Promise((done) => setTimeout(done, 30));
    });
    let visibility: DocumentVisibilityState;
    const show = async (state: DocumentVisibilityState) => {
      visibility = state;
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      await elapse(0);
    };
    const pick = async (preset: string) => {
      fireEvent.click(screen.getByTestId('sales-filter-period'));
      fireEvent.click(await screen.findByTestId(`sales-filter-period-${preset}`));
      await elapse(0);
    };
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: new Date(2026, 11, 16, 12) }); // a Wednesday
      visibility = 'visible';
      vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    });
    afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); route.pathname = '/reports'; });

    const contract23 = { orderCreate: 1, orderRefund: 1, pluginContract: 23 };
    const warning = 'Not every changed order could be read from the store';
    const older = () => storeOrder({ id: 'store-old', clientOrderId: 'old', placedAt: new Date(2026, 9, 1).toISOString(),
      refunds: [{ id: 'r-old', amountMinor: 400, refundedAt: new Date().toISOString() }] });
    const shortRead = async (url: RequestInfo | URL) => {
      const first = new URL(String(url)).searchParams.get('page') === '1';
      return new Response(JSON.stringify({ orders: first ? [older()] : [], hasMore: first, total: 2 }));
    };
    const wholeRead = async () => new Response(JSON.stringify({ orders: [older()], hasMore: false, total: 1 }));

    it('h, k: Today shows what was found, waits ten minutes, then clears the warning and reads every minute', async () => {
      await store.orders.insert(order(400, 'cash', { id: 'old', createdAt: older().placedAt }));
      listOrders.mockResolvedValue(page());
      getOrders.mockImplementation(async () => [older()]);
      vi.stubGlobal('fetch', shortRead);
      await mountRefundable(contract23);
      await showsRefund('4.00');
      expect(screen.getByTestId('reports-refunds-skipped').textContent).toBe(`${warning}, so the Refunds card may be short.`);
      vi.stubGlobal('fetch', wholeRead);
      await elapse(60_000);
      expect(listOrders).toHaveBeenCalledOnce();
      await elapse(539_000);
      expect(listOrders).toHaveBeenCalledOnce();
      await elapse(1_000);
      expect(listOrders).toHaveBeenCalledTimes(2);
      await waitFor(() => expect(screen.queryByTestId('reports-refunds-skipped')).toBeNull());
      await elapse(60_000);
      expect(listOrders).toHaveBeenCalledTimes(3);
    });

    it('i, m: only the incomplete warning appears on the card, printed summary and sheet when one order is unreadable too', async () => {
      vi.stubGlobal('fetch', shortRead);
      listOrders.mockResolvedValue(page());
      getOrders.mockRejectedValue(new CustomerServiceError('server', 'unexpected response'));
      await mountRefundable(contract23, { storeOrderId: 'bad' });
      await screen.findByTestId('reports-refunds-skipped');
      expect(await printedSummaryWarnings()).toEqual([`${warning}, so the Refunded figure may be short.`]);
      expect(screen.getByTestId('reports-refunds-skipped').textContent).toBe(`${warning}, so the Refunds card may be short.`);
      fireEvent.click(screen.getByTestId('card-refunds-open'));
      expect((await screen.findByTestId('report-sheet-refunds-skipped')).textContent).toBe(`${warning}, so refunds may be missing here.`);
      expect(screen.queryByText(/1 order couldn't be read/)).toBeNull();
    });

    it('j: This week reads at ten minutes and counts a new refund, yesterday stays put', async () => {
      listOrders.mockResolvedValue(page(refundOf(500)));
      await mountRefundable();
      await pick('thisWeek');
      await showsRefund('5.00');
      listOrders.mockResolvedValue(page(refundOf(900)));
      await elapse(599_000);
      expect(listOrders).toHaveBeenCalledTimes(2);
      await elapse(1_000);
      expect(listOrders).toHaveBeenCalledTimes(3);
      await showsRefund('9.00');
      await pick('yesterday');
      await waitFor(() => expect(screen.queryByTestId('reports-refunds-reading')).toBeNull());
      await elapse(600_000);
      expect(listOrders).toHaveBeenCalledTimes(4);
    });

    it('starts a new ten-minute wait on changing period', async () => {
      listOrders.mockResolvedValue(page(refundOf(500)));
      await mountRefundable();
      await pick('thisWeek');
      await showsRefund('5.00');
      await elapse(540_000);
      await pick('thisMonth');
      await showsRefund('5.00');
      await elapse(599_000);
      expect(listOrders).toHaveBeenCalledTimes(3);
      await elapse(1_000);
      expect(listOrders).toHaveBeenCalledTimes(4);
    });

    it('l: returning after an incomplete read starts another immediately', async () => {
      vi.stubGlobal('fetch', shortRead);
      listOrders.mockResolvedValue(page(refundOf(500)));
      await mountRefundable(contract23);
      await showsRefund('5.00');
      await show('hidden');
      vi.stubGlobal('fetch', wholeRead);
      listOrders.mockResolvedValue(page(refundOf(700)));
      await show('visible');
      expect(listOrders).toHaveBeenCalledTimes(2);
      await showsRefund('7.00');
      expect(screen.queryByTestId('reports-refunds-skipped')).toBeNull();
    });

    it('n: contract 22 shows no changed-order warning and makes no older request', async () => {
      const fetch = vi.fn(shortRead);
      vi.stubGlobal('fetch', fetch);
      listOrders.mockResolvedValue(page(refundOf(500)));
      await mountRefundable({ ...contract23, pluginContract: 22 });
      await showsRefund('5.00');
      expect(fetch.mock.calls.some(([url]) => String(url).includes('modifiedAfter'))).toBe(false);
      expect(screen.queryByTestId('reports-refunds-skipped')).toBeNull();
    });

    it('reads today again after a minute and takes the new refund and web order', async () => {
      listOrders.mockResolvedValueOnce(page(refundOf(500))).mockResolvedValue(page(refundOf(900), web()));
      await mountRefundable();
      await showsRefund('5.00');
      await elapse(59_999);
      expect(listOrders).toHaveBeenCalledOnce();
      await elapse(1);
      expect(listOrders).toHaveBeenCalledTimes(2);
      await showsRefund('9.00');
      expect(soldFigure()).toBe(ctx.formatMoney('20.00'));
      // The read after that takes its turn just the same.
      listOrders.mockResolvedValue(page(refundOf(300)));
      await elapse(60_000);
      await showsRefund('3.00');
      expect(soldFigure()).toBe(ctx.formatMoney('12.00'));
      expect(listOrders).toHaveBeenCalledTimes(3);
    });

    it('keeps the page as it is while the read runs, and starts no other', async () => {
      wideWindow();
      const second = later<StoreOrderPage>();
      listOrders.mockResolvedValueOnce(page(refundOf(500))).mockReturnValue(second.promise);
      await mountRefundable();
      await showsRefund('5.00');
      fireEvent.click(screen.getByTestId('card-refunds-open'));
      await screen.findByTestId('report-sheet');
      await elapse(60_000);
      await elapse(60_000);
      expect(listOrders).toHaveBeenCalledTimes(2);
      expect(refundsFigure()).toBe(ctx.formatMoney('5.00'));
      expect(screen.queryByTestId('reports-refunds-reading')).toBeNull();
      expect(screen.queryByTestId('report-sheet-print-waiting')).toBeNull();
      expect(screen.getByTestId('report-sheet-print').getAttribute('aria-disabled')).not.toBe('true');
      await second.resolve(page(refundOf(900)));
      await waitFor(() => expect(screen.getByTestId('report-sheet-row').textContent).toBe(`sale-1——${ctx.formatMoney('9.00')}`));
    });

    it.each([
      ['fails', () => Promise.reject(new TypeError('Failed to fetch'))],
      ['has an unreadable order', () => Promise.resolve({ ...page(refundOf(700)), unreadable: 1 })],
    ])('keeps the figures without a word when the read %s, and tries again a minute later', async (_name, answer) => {
      listOrders.mockResolvedValueOnce(page(refundOf(500))).mockImplementationOnce(answer).mockResolvedValue(page(refundOf(900)));
      await mountRefundable();
      await showsRefund('5.00');
      await elapse(60_000);
      expect(listOrders).toHaveBeenCalledTimes(2);
      expect(refundsFigure()).toBe(ctx.formatMoney('5.00'));
      expect(screen.queryByTestId('reports-refunds-unread')).toBeNull();
      expect(screen.queryByTestId('report-where-sold-online-note')).toBeNull();
      await elapse(60_000);
      await showsRefund('9.00');
    });

    it('waits for the read by order id before refunds and web orders change, both together', async () => {
      const byId = later<StoreOrder[]>();
      listOrders.mockResolvedValueOnce(page(refundOf(500, 'store-old'))).mockResolvedValue(page(web()));
      getOrders.mockReturnValueOnce(byId.promise);
      await mountRefundable(undefined, { storeOrderId: 'store-old' });
      await showsRefund('5.00');
      await elapse(60_000);
      expect(getOrders.mock.calls.map(([, ids]) => ids)).toEqual([['store-old']]);
      expect([refundsFigure(), soldFigure()]).toEqual([ctx.formatMoney('5.00'), ctx.formatMoney('12.00')]);
      expect(screen.queryByTestId('reports-refunds-reading')).toBeNull();
      await byId.resolve([refundOf(900, 'store-old')]);
      await showsRefund('9.00');
      expect(soldFigure()).toBe(ctx.formatMoney('20.00'));
      // A sale made since is matched to the kept orders, and its store order is read by id.
      getOrders.mockResolvedValue([refundOf(900, 'store-old'),
        storeOrder({ id: 'store-new', clientOrderId: 'sale-2', refunds: [{ id: 'r2', amountMinor: 100 }] })]);
      await act(async () => { await store.orders.insert(order(300, 'cash', { id: 'sale-2', storeOrderId: 'store-new' })); });
      await showsRefund('10.00');
      expect(getOrders.mock.calls.at(-1)![1]).toEqual(['store-new', 'store-old']);
      expect(listOrders).toHaveBeenCalledTimes(2);
    });

    it('reads nothing while hidden or behind another screen, and once on each return', async () => {
      listOrders.mockResolvedValue(page(refundOf(500)));
      const view = await mountRefundable();
      await showsRefund('5.00');
      await show('hidden');
      await elapse(180_000);
      expect(listOrders).toHaveBeenCalledOnce();
      await show('visible');
      expect(listOrders).toHaveBeenCalledTimes(2);
      const go = async (pathname: string) => {
        route.pathname = pathname;
        await settlePresses(view, <SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
        await elapse(0);
      };
      await go('/orders');
      await elapse(180_000);
      expect(listOrders).toHaveBeenCalledTimes(2);
      await go('/reports');
      expect(listOrders).toHaveBeenCalledTimes(3);
      await elapse(60_000);
      expect(listOrders).toHaveBeenCalledTimes(4);
      view.unmount();
      await elapse(180_000);
      expect(listOrders).toHaveBeenCalledTimes(4);
    });

    it.each([['thisWeek', 1], ['yesterday', 0]])('%s reads nothing within two minutes and %i times on a return', async (preset, reads) => {
      listOrders.mockResolvedValue(page(refundOf(500)));
      await mountRefundable();
      await pick(preset);
      await waitFor(() => expect(screen.queryByTestId('reports-refunds-reading')).toBeNull());
      const before = listOrders.mock.calls.length;
      expect(before).toBe(2);
      await elapse(120_000);
      expect(listOrders).toHaveBeenCalledTimes(before);
      await show('hidden');
      await show('visible');
      expect(listOrders).toHaveBeenCalledTimes(before + reads);
    });

    it.each([['after a failed first read', false, true], ['while offline', true, false]])('reads nothing %s', async (_name, first, online) => {
      vi.mocked(useNetworkOnline).mockReturnValue(online);
      if (first) listOrders.mockResolvedValue(page(refundOf(500)));
      else listOrders.mockRejectedValue(new TypeError('Failed to fetch'));
      await mountRefundable();
      await (first ? showsRefund('5.00') : screen.findByTestId('reports-refunds-unread'));
      await elapse(120_000);
      await show('hidden');
      await show('visible');
      expect(listOrders).toHaveBeenCalledOnce();
    });

    it('drops the late answer of a read the period has left', async () => {
      const quiet = later<StoreOrderPage>();
      const week = later<StoreOrderPage>();
      listOrders.mockResolvedValueOnce(page(refundOf(500))).mockReturnValueOnce(quiet.promise).mockReturnValue(week.promise);
      await mountRefundable();
      await showsRefund('5.00');
      await elapse(60_000);
      await pick('thisWeek');
      expect(listOrders).toHaveBeenCalledTimes(3);
      await quiet.resolve(page(refundOf(900)));
      expect(screen.getByTestId('reports-refunds-reading')).toBeTruthy();
      expect(screen.getByTestId('card-refunds-none')).toBeTruthy();
      await week.resolve(page(refundOf(300)));
      await showsRefund('3.00');
    });

    describe('a new period over the same days', () => {
      const heroTotal = () => screen.getByTestId('hero-total').textContent;
      const pickDays = async (...days: string[]) => {
        fireEvent.click(screen.getByTestId('sales-filter-period'));
        for (const day of days) fireEvent.click(await screen.findByTestId(`sales-filter-period-calendar-day-${day}`));
        fireEvent.click(screen.getByTestId('sales-filter-period-apply'));
        await elapse(0);
      };
      const orders = (yesterdayRefund: number) => page(refundOf(500),
        storeOrder({ id: 'store-2', clientOrderId: 'sale-2', refunds: [{ id: 'r2', amountMinor: yesterdayRefund }] }));
      // Wednesday 16 December: This Week (14 to 16) and 14 to 15 are both compared from the 7th, and both read up to today.
      const mountThisWeek = async () => {
        await store.orders.insert(order(300, 'cash', { id: 'sale-2', createdAt: new Date(2026, 11, 15, 12).toISOString() }));
        await mountRefundable();
        await pick('thisWeek');
      };

      it('keeps the complete read and counts its refunds in the new period', async () => {
        listOrders.mockResolvedValueOnce(orders(100)).mockResolvedValueOnce(orders(100)).mockReturnValue(new Promise(() => {}));
        await mountThisWeek();
        await showsRefund('6.00');
        expect(heroTotal()).toBe(ctx.formatMoney('15.00'));
        await pickDays('2026-12-14', '2026-12-15');
        expect(heroTotal()).toBe(ctx.formatMoney('3.00'));
        expect(screen.queryByTestId('reports-refunds-reading')).toBeNull();
        expect(refundsFigure()).toBe(ctx.formatMoney('1.00'));
        expect(listOrders).toHaveBeenCalledTimes(2);
      });

      it('lets a quiet read go on and shows its answer', async () => {
        const quiet = later<StoreOrderPage>();
        listOrders.mockResolvedValueOnce(orders(100)).mockResolvedValueOnce(orders(100)).mockReturnValue(quiet.promise);
        await mountThisWeek();
        await showsRefund('6.00');
        await show('hidden');
        await show('visible');
        expect(listOrders).toHaveBeenCalledTimes(3);
        await pickDays('2026-12-14', '2026-12-15');
        expect(heroTotal()).toBe(ctx.formatMoney('3.00'));
        expect(refundsFigure()).toBe(ctx.formatMoney('1.00'));
        await quiet.resolve(orders(200));
        await showsRefund('2.00');
        expect(listOrders).toHaveBeenCalledTimes(3);
      });

      it('has no timer once the period ended before today', async () => {
        vi.setSystemTime(new Date(2026, 11, 14, 12)); // Monday: This Week starts today, and like the 8th is compared from the 7th
        listOrders.mockResolvedValue(page(refundOf(500)));
        await mountRefundable();
        await pick('thisWeek');
        await showsRefund('5.00');
        await elapse(60_000);
        expect(listOrders).toHaveBeenCalledTimes(3);
        await pickDays('2026-12-08');
        expect(heroTotal()).toBe(ctx.formatMoney('0.00'));
        await elapse(60_000);
        expect(listOrders).toHaveBeenCalledTimes(3);
      });
    });
  });
});
