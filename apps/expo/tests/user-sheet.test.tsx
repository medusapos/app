// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { Platform } from 'react-native';
import { PortalHost } from '@tallyui/primitives';
import { createOrderBuilder, finalizeOrder, formatClosureDate, presetRange, RegisterSessionRequiredError, useParkedSales, useStoreSettings, watchFresh, type PosOrder } from '@tallyui/pos';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
import { closureContext } from '../components/register-close';
import { UserSheet } from '../components/user-sheet';
import { rememberCashierSignIn } from '../lib/cashiers';
import { HANDOVER_PRINT_FAILED, printHandoverSlip } from '../lib/closure-print';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { localDayStartIso } from '../lib/reports';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { fetchStoreSettings, saveCachedSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities } from './pos-connector-mock';
import { OPEN_SESSION, openRegisterFixture } from './register-fixture';
import { setWindowWidth } from './window-width';

vi.mock('../lib/pos-connector', async (importOriginal) => (await import('./pos-connector-mock')).mockPosConnector(importOriginal));
vi.mock('expo-router', () => ({
  usePathname: () => '/',
  Redirect: ({ href }: { href: string }) => <span>redirect:{href}</span>,
  router: { replace: vi.fn(), push: vi.fn() },
  Stack: { Screen: ({ options }: { options: { headerRight?: () => ReactNode } }) => options.headerRight?.() },
}));
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/product-cache', () => ({ clearProductCache: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../lib/closure-print', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/closure-print')>(), printHandoverSlip: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(), useOutboxOrders: () => null }));
vi.mock('../lib/register-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
const sales = vi.hoisted(() => ({ orders: [] as PosOrder[], unsubscribe: vi.fn() }));
vi.mock('@tallyui/pos', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tallyui/pos')>(), useStoreSettings: vi.fn(), useParkedSales: vi.fn(),
  watchFresh: vi.fn(() => ({ subscribe: (next: (orders: PosOrder[]) => void) => {
    next(sales.orders);
    return { unsubscribe: sales.unsubscribe };
  } })),
}));
vi.mock('../lib/store-settings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn(),
}));

// Only the clock and intervals are faked, so act and RTL keep their timeouts.
const SHIFT_NOW = Date.parse(OPEN_SESSION.opened_at_gmt) + (60 + 43) * 60_000;
const SIGN_IN = '2026-09-28T08:15:00.000Z';
const seedSignIn = (email = 'admin@store.test') => rememberCashierSignIn(localStorage, 'https://store.test', email, new Date(SIGN_IN));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(SHIFT_NOW);
  sales.orders = [];
  setWindowWidth(1280, 800);
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  const settings = { storeName: 'Test shop', currency: 'EUR', location: { id: 'loc', name: 'Main', countryCode: 'dk' } };
  saveCachedSettings(localStorage, 'https://store.test', settings);
  capabilities.mockResolvedValue(undefined);
  vi.mocked(fetchStoreSettings).mockResolvedValue(settings);
  vi.mocked(useStoreSettings).mockReturnValue({ state: 'ready', settings: {
    currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' },
  }, refresh: () => {} });
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [], state: 'synced', error: null, lastSyncedAt: null,
    stockOverlay: undefined, lastStockCheckAt: null, reconcileStock: vi.fn(), unlisted: undefined, pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn() });
  vi.mocked(useRegister).mockReturnValue({ ...openRegisterFixture(),
    registers: [{ id: 'register-1', name: 'Register 1' }, { id: 'register-2', name: 'Register 2' }] });
  vi.mocked(useParkedSales).mockReturnValue({ parked: [], discard: vi.fn(), discardCash: vi.fn(), discardWithApproval: vi.fn() });
  vi.mocked(useOutboxContext).mockReturnValue({ orders: {} as never, state: { pending: 0, sending: false }, recent: [],
    savesInFlight: 0, stuckCommandIds: [], record: vi.fn(), flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn() });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

async function mount(name?: string) {
  saveSession(localStorage, { baseUrl: 'https://store.test', email: 'admin@store.test', name,
    token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature` });
  return act(async () => render(<SessionProvider><ProductsScreen /><PortalHost /></SessionProvider>));
}
const open = () => fireEvent.click(screen.getByTestId('user-menu'));
// Computed as the sheet does, never a literal hour, so the suite passes in any machine time zone.
const openedAt = formatClosureDate(OPEN_SESSION.opened_at_gmt, closureContext('EUR', { name: 'Test shop' })).time;
const signedInAt = formatClosureDate(SIGN_IN, closureContext('EUR', { name: 'Test shop' })).time;

function todayOrders(rows: readonly (readonly [number, string, string, string | undefined])[]): PosOrder[] {
  return rows.map(([amount, registerId, currency, cashierRef]) => {
    const builder = createOrderBuilder({ currency, taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
    builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount, currency } });
    builder.addPayment({ method: 'cash', amountMinor: amount });
    return { ...finalizeOrder(builder.getSnapshot()), createdAt: new Date().toISOString(), registerId, cashierRef };
  });
}

it('shows the signed-in cashier’s sales today on this till in the store currency', async () => {
  const me = 'admin@store.test';
  const till = 'device-till-1';
  sales.orders = todayOrders([[1200, till, 'EUR', me], [350, till, 'EUR', me], [900, till, 'EUR', me],
    [800, till, 'USD', me], [700, till, 'EUR', 'other@store.test'], [600, till, 'EUR', undefined]]);
  await mount(); open();
  expect(screen.getByTestId('cashier-sheet-sales-today').textContent).toBe('Your sales today€24.50');
  // v2 shows the label and the amount on one row, with no sales-count line under the label.
  expect(screen.queryByTestId('cashier-sheet-sales-count')).toBeNull();
  // Once for the day, and once for the sales sent again after their time was refused.
  expect(vi.mocked(watchFresh).mock.calls).toEqual([
    { selector: { createdAt: { $gte: localDayStartIso(presetRange('today', new Date(), 'device').from) } } },
    { selector: { sendAt: { $exists: true } } },
  ].map((query) => [useOutboxContext().orders, query]));
});

it('row 13: counts a sale of two days ago that was sent again today', async () => {
  const [today, resent] = todayOrders([[500, 'register-1', 'EUR', 'admin@store.test'], [900, 'register-1', 'EUR', 'admin@store.test']]);
  const everySale = vi.mocked(watchFresh).getMockImplementation()!;
  const old = { ...resent, createdAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), sendAt: new Date().toISOString() };
  vi.mocked(watchFresh).mockImplementation(((_orders: unknown, { selector }: { selector: object }) => ({ subscribe: (next: (rows: PosOrder[]) => void) => {
    next('sendAt' in selector ? [old] : [today]);
    return { unsubscribe: sales.unsubscribe };
  } })) as never);
  onTestFinished(() => { vi.mocked(watchFresh).mockImplementation(everySale); });
  await mount(); open();
  expect(screen.getByTestId('cashier-sheet-sales-today').textContent).toBe('Your sales today€14.00');
});

it('counts a sale the store refused in sales today and keeps one waiting to be sent', async () => {
  const me = 'admin@store.test';
  const [refused, waiting, sent] = todayOrders([[900, 'register-1', 'EUR', me], [1200, 'register-1', 'EUR', me], [350, 'register-1', 'EUR', me]]);
  sales.orders = [{ ...refused, syncStatus: 'rejected' }, { ...waiting, syncStatus: 'pending' }, { ...sent, syncStatus: 'applied' }];
  await mount(); open();
  expect(screen.getByTestId('cashier-sheet-sales-today').textContent).toBe('Your sales today€24.50');
});

it.each([
  ['admin@store.test', 'admin@store.test', '24.50'],
  ['admin@store.test', 'other@store.test', '15.50'],
  ['other@store.test', 'admin@store.test', '9.00'],
])('credits only the replacement when %s rang the original and %s took it again', async (first, second, expected) => {
  const [sent, refused, replacement] = todayOrders([
    [1550, 'register-1', 'EUR', first], [900, 'register-1', 'EUR', first], [900, 'register-1', 'EUR', second],
  ]);
  sales.orders = [sent, { ...refused, syncStatus: 'rejected' }, { ...replacement, saleId: refused.id }];
  await mount(); open();
  expect(screen.getByTestId('cashier-sheet-sales-today').textContent).toBe(`Your sales today€${expected}`);
});

it('shows zero sales today with no orders', async () => {
  await mount(); open();
  expect(screen.getByTestId('cashier-sheet-sales-today').textContent).toBe('Your sales today€0.00');
});

it('shows a single sale as its amount alone', async () => {
  sales.orders = todayOrders([[500, 'register-1', 'EUR', 'admin@store.test']]);
  await mount(); open();
  expect(screen.getByTestId('cashier-sheet-sales-today').textContent).toBe('Your sales today€5.00');
});

// Berlin's clocks go forward on 29 March 2026 (23 hours) and back on 25 October 2026 (25 hours).
it.each([
  { day: '2026-03-29', start: '2026-03-28T23:00:00.000Z', first: '2026-03-28T23:10:00Z', before: '2026-03-28T22:50:00Z', midnight: '2026-03-29T22:00:00.000Z' },
  { day: '2026-10-25', start: '2026-10-24T22:00:00.000Z', first: '2026-10-24T22:10:00Z', before: '2026-10-24T21:50:00Z', midnight: '2026-10-25T23:00:00.000Z' },
])('counts sales today from one local midnight to the next on $day, a day the clocks change', async ({ start, first, before, midnight }) => {
  vi.stubEnv('TZ', 'Europe/Berlin');
  await mount();
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const end = Date.parse(midnight);
    expect(new Date(end).getHours()).toBe(0);
    vi.setSystemTime(end - 90 * 60_000);
    const me = 'admin@store.test';
    const [early, yesterday, late] = todayOrders([[500, 'register-1', 'EUR', me], [900, 'register-1', 'EUR', me], [350, 'register-1', 'EUR', me]]);
    sales.orders = [{ ...early, createdAt: first }, { ...yesterday, createdAt: before }, late];
    const figure = () => screen.getByTestId('cashier-sheet-sales-today').textContent;
    open();
    expect(figure()).toBe('Your sales today€8.50');
    expect(watchFresh).toHaveBeenNthCalledWith(1, useOutboxContext().orders, { selector: { createdAt: { $gte: start } } });
    // One minute before midnight both sales still count and nothing is read again; one minute after, the new day starts at zero.
    act(() => { vi.advanceTimersByTime(89 * 60_000); });
    expect(figure()).toBe('Your sales today€8.50');
    expect(watchFresh).toHaveBeenCalledTimes(2);
    act(() => { vi.advanceTimersByTime(2 * 60_000); });
    expect(figure()).toBe('Your sales today€0.00');
    expect(watchFresh).toHaveBeenLastCalledWith(useOutboxContext().orders, { selector: { createdAt: { $gte: midnight } } });
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});

it('omits sales today and does not subscribe while orders is null', async () => {
  vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), orders: null });
  await mount(); open();
  expect(screen.queryByTestId('cashier-sheet-sales-today')).toBeNull();
  expect(watchFresh).not.toHaveBeenCalled();
});

it('subscribes only while open and unsubscribes when closed', async () => {
  await mount();
  expect(watchFresh).not.toHaveBeenCalled();
  open();
  expect(watchFresh).toHaveBeenCalledTimes(2);
  expect(sales.unsubscribe).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('cashier-sheet-close'));
  expect(sales.unsubscribe).toHaveBeenCalledTimes(2);
});

it('starts sales today again at local midnight while the sheet stays open', async () => {
  await mount();
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    vi.setSystemTime(new Date(2026, 8, 28, 23, 59));
    sales.orders = todayOrders([[500, 'register-1', 'EUR', 'admin@store.test']]);
    open();
    expect(screen.getByTestId('cashier-sheet-sales-today').textContent).toBe('Your sales today€5.00');
    expect(watchFresh).toHaveBeenCalledTimes(2);
    expect(sales.unsubscribe).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(2 * 60_000); });
    expect(screen.getByTestId('cashier-sheet-sales-today').textContent).toBe('Your sales today€0.00');
    expect(watchFresh).toHaveBeenCalledTimes(3);
    expect(watchFresh).toHaveBeenNthCalledWith(3, useOutboxContext().orders,
      { selector: { createdAt: { $gte: localDayStartIso('2026-09-29') } } });
    expect(sales.unsubscribe).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it('does not resubscribe at midnight if the sheet closed before midnight', async () => {
  await mount();
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    vi.setSystemTime(new Date(2026, 8, 28, 23, 59));
    open();
    expect(watchFresh).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByTestId('cashier-sheet-close'));
    act(() => { vi.advanceTimersByTime(2 * 60_000); });
    expect(watchFresh).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it.each([['Alex Smith', 'AS', 1280], [undefined, 'A', 1280], ['Alex Smith', 'AS', 360], ['Alex Smith', 'AS', 1024]] as const)(
  'shows the account identity for %s (%s) at %i px', async (name, initials, width) => {
    seedSignIn();
    setWindowWidth(width, 800);
    await mount(name);
    const displayName = name ?? 'admin@store.test';
    const button = screen.getByRole('button', { name: `Account: ${displayName}` });
    expect(button).toBe(screen.getByTestId('user-menu'));
    expect(button.textContent).toBe(initials);
    expect(within(button).getByTestId('user-menu-avatar').textContent).toBe(initials);
    expect(screen.queryByTestId('cashier-sheet')).toBeNull();
    open();
    expect(within(screen.getByTestId('cashier-sheet')).getByText(displayName)).toBeTruthy();
    expect(screen.getByTestId('cashier-sheet-description').textContent).toBe(`Test shop · Register 1 · since ${signedInAt} · 1 h 28 m`);
    if (name) expect(screen.getByTestId('cashier-sheet').textContent).not.toContain('admin@store.test');
    expect(screen.getByTestId('user-sheet-admin').querySelector('svg')).not.toBeNull();
  });

it.each([1024, 360])('closes the sheet with Close at %i px', async (width) => {
  setWindowWidth(width, 800);
  await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-close'));
  expect(screen.queryByTestId('cashier-sheet')).toBeNull();
});

it.each([1280, 1024, 360])('closes the sheet with the header ✕ at %i px', async (width) => {
  setWindowWidth(width, 800);
  await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-x'));
  expect(screen.queryByTestId('cashier-sheet')).toBeNull();
});

it('signs out from the phone sheet without a session', async () => {
  setWindowWidth(360, 800);
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...useRegister().register, session: null } });
  await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-sign-out'));
  expect(screen.queryByTestId('switch-confirm')).toBeNull();
  expect(localStorage.getItem('medusapos.session')).toBeNull();
  expect(screen.getByText('redirect:/login')).toBeTruthy();
});

it('disables sign-out in the phone sheet while a save locks it', async () => {
  setWindowWidth(360, 800);
  vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), savesInFlight: 1 });
  await mount(); open();
  expect(screen.getByTestId('cashier-sheet-sign-out').getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(screen.getByTestId('cashier-sheet-sign-out'));
  expect(screen.queryByTestId('switch-confirm')).toBeNull();
  expect(localStorage.getItem('medusapos.session')).not.toBeNull();
});

it('skips an empty register name and opening details without a session', async () => {
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), registerName: null, register: { ...useRegister().register, session: null } });
  await mount(); open();
  expect(screen.getByTestId('cashier-sheet-description').textContent).toBe('Test shop');
  expect(screen.getByTestId('cashier-sheet-description').textContent).not.toContain('since');
  expect(screen.queryByTestId('cashier-sheet-drawer-opener')).toBeNull();
});

it('omits the drawer without a session or last closure', async () => {
  noSession();
  await mount(); open();
  expect(screen.queryByTestId('cashier-sheet-drawer')).toBeNull();
});

it.each([true, false])('shows the last closure door only for a bound register (bound: %s)', (bound) => {
  const { register, boundRegisterId } = useRegister();
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), boundRegisterId: bound ? boundRegisterId : null,
    register: { ...register, session: null, lastClosure: { number: 7 } as NonNullable<typeof register.lastClosure> } });
  const onOpenChange = vi.fn(), onRegister = vi.fn();
  const empty = { pending: 0, rejected: 0, stuck: 0 };
  render(<><UserSheet session={{ baseUrl: 'https://store.test', email: 'admin@store.test', token: 'token' }}
    displayName="Admin" initials="A" storeName="Test shop" currency="EUR" online paying={false} open
    openCarts={new Map()} outbox={{ sales: empty, tillUpdates: empty }} parkedSales={0} cashierParked={0} paidMinor={0}
    onOpenChange={onOpenChange} onRegister={onRegister} onChooseRegister={vi.fn()} signOut={vi.fn()} signOutLocked={false} lockMessage="" /><PortalHost /></>);
  if (!bound) {
    expect(screen.queryByTestId('cashier-sheet-drawer')).toBeNull();
    return;
  }
  const door = screen.getByTestId('cashier-sheet-drawer');
  expect(within(door).getByText('Register closed · last closure 7')).toBeTruthy();
  expect(within(door).getByText('Last closure · Open register')).toBeTruthy();
  fireEvent.click(door);
  expect(onOpenChange).toHaveBeenCalledWith(false);
  expect(onRegister).toHaveBeenCalledTimes(1);
});

it('shows hand-to cashiers and Another account online without a session', async () => {
  noSession(); seedHandToCashiers();
  await mount(); open();
  const handTo = within(screen.getByTestId('cashier-sheet-hand-to'));
  expect(handTo.getByText('Ana Silva')).toBeTruthy();
  expect(handTo.getByText('Ben')).toBeTruthy();
  expect(handTo.getByTestId('cashier-sheet-another-account').textContent).toBe('Another account…');
});

it('shows no opening time for a closed session', async () => {
  const register = useRegister().register;
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...register, session: { ...register.session!, status: 'closed' } } });
  await mount(); open();
  expect(screen.getByTestId('cashier-sheet-description').textContent).toBe('Test shop · Register 1');
  expect(screen.queryByTestId('cashier-sheet-drawer-opener')).toBeNull();
});

it('omits the only register from the header and drawer and hides Switch while the session is open', async () => {
  seedSignIn();
  const fixture = openRegisterFixture();
  vi.mocked(useRegister).mockReturnValue({ ...fixture, registers: [{ id: 'register-1', name: 'Register 1' }],
    register: { ...fixture.register, session: { ...OPEN_SESSION, opened_by: 'admin@store.test' } } });
  await mount('Alex Smith'); open();
  expect(screen.getByTestId('cashier-sheet-description').textContent).toBe(`Test shop · since ${signedInAt} · 1 h 28 m`);
  const drawer = screen.getByTestId('cashier-sheet-drawer');
  expect(drawer.textContent).not.toContain('Register 1');
  expect(within(drawer).getByText('€100.00')).toBeTruthy();
  expect(within(drawer).getByTestId('cashier-sheet-drawer-opener').textContent).toBe(`opened ${openedAt} by`);
  expect(within(drawer).getByText('AS')).toBeTruthy();
  expect(screen.queryByTestId('cashier-sheet-register')).toBeNull();
});

it('shows when and by whom the drawer was opened, naming the signed-in opener', async () => {
  seedSignIn();
  const register = useRegister().register;
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...register, session: { ...register.session!, opened_by: 'admin@store.test' } } });
  await mount('Alex Smith'); open();
  expect(screen.getByTestId('cashier-sheet-drawer-opener').textContent).toBe(`Register 1 · opened ${openedAt} by`);
  expect(within(screen.getByTestId('cashier-sheet-drawer')).getByText('AS')).toBeTruthy();
  expect(screen.getByTestId('cashier-sheet-description').textContent).toMatch(new RegExp(` · since ${signedInAt} · 1 h 28 m$`));
});

it('shows separate cashier sign-in and drawer opening times', async () => {
  seedSignIn();
  await mount(); open();
  expect(signedInAt).not.toBe(openedAt);
  expect(screen.getByTestId('cashier-sheet-description').textContent).toContain(`since ${signedInAt} · 1 h 28 m`);
  expect(screen.getByTestId('cashier-sheet-drawer-opener').textContent).toBe(`Register 1 · opened ${openedAt}`);
});

it('omits the shift when only another cashier has signed in', async () => {
  seedSignIn('other@store.test');
  await mount(); open();
  expect(screen.getByTestId('cashier-sheet-description').textContent).toBe('Test shop · Register 1');
});

it('shows another opener’s remembered initials and prints their name on the hand-over slip', async () => {
  seedHandToCashiers();
  const { register } = useRegister();
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...register, session: { ...register.session!, opened_by: 'ana@store.test' } } });
  await mount('Ben'); open();
  const drawer = within(screen.getByTestId('cashier-sheet-drawer'));
  expect(drawer.getByTestId('cashier-sheet-drawer-opener').textContent).toBe(`Register 1 · opened ${openedAt} by`);
  expect(drawer.getByText('AS')).toBeTruthy();
  fireEvent.click(screen.getByTestId('cashier-sheet-another-account'));
  fireEvent.click(screen.getByTestId('switch-confirm-handover'));
  expect(printHandoverSlip).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ openedByName: 'Ana Silva' }));
});

it('names another cashier who opened the drawer by the stored id', async () => {
  const register = useRegister().register;
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...register, session: { ...register.session!, opened_by: 'ana@store.test' } } });
  await mount('Alex Smith'); open();
  expect(screen.getByTestId('cashier-sheet-drawer-opener').textContent).toBe(`Register 1 · opened ${openedAt} by`);
  expect(within(screen.getByTestId('cashier-sheet-drawer')).getByText('A')).toBeTruthy();
});

it('shows the opened time alone when the session records no opener', async () => {
  await mount(); open();
  const drawer = within(screen.getByTestId('cashier-sheet-drawer'));
  expect(drawer.getByTestId('cashier-sheet-drawer-opener').textContent).toBe(`Register 1 · opened ${openedAt}`);
  expect(drawer.queryByText(/^[A-Z]{1,2}$/)).toBeNull();
  expect(drawer.queryByText('—')).toBeNull();
});

it('shows opening and counting times while counting', async () => {
  seedSignIn();
  const register = useRegister().register;
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...register, session: { ...register.session!, status: 'counting', counting_started_at_gmt: new Date(SHIFT_NOW).toISOString() } } });
  await mount(); open();
  expect(screen.getByTestId('cashier-sheet-description').textContent).toBe(`Test shop · Register 1 · since ${signedInAt} · 1 h 28 m`);
  expect(screen.getByTestId('cashier-sheet-drawer-opener').textContent).toBe(`Register 1 · opened ${openedAt}`);
  const countingAt = formatClosureDate(new Date(SHIFT_NOW).toISOString(), closureContext('EUR', { name: 'Test shop' })).time;
  expect(screen.getByTestId('cashier-sheet-drawer-verbs').textContent).toBe(`Counting since ${countingAt} · back to the count`);
});

it('starts the opened line with the time when the register has no name', async () => {
  seedSignIn();
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), registerName: null });
  await mount(); open();
  expect(screen.getByTestId('cashier-sheet-drawer-opener').textContent).toBe(`opened ${openedAt}`);
  expect(screen.getByTestId('cashier-sheet-description').textContent).toBe(`Test shop · since ${signedInAt} · 1 h 28 m`);
});

it.each(['open', 'counting'] as const)('shows expected cash while %s and opens the register panel only while open', async (status) => {
  const register = useRegister().register;
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...register, session: { ...register.session!, status }, expected: { cash: 12345 } } });
  await mount(); open();
  const drawer = within(screen.getByTestId('cashier-sheet-drawer'));
  expect(drawer.getByText('In the drawer')).toBeTruthy();
  expect(drawer.getByText('€123.45')).toBeTruthy();
  fireEvent.click(screen.getByTestId('cashier-sheet-drawer'));
  expect(screen.queryByTestId('cashier-sheet')).toBeNull();
  expect(screen.queryByTestId('register-panel') !== null).toBe(status === 'open');
});

it('shows zero expected cash for an open session with empty expected totals', async () => {
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...useRegister().register, expected: {} } });
  await mount(); open();
  expect(within(screen.getByTestId('cashier-sheet-drawer')).getByText('€0.00')).toBeTruthy();
});

it('shows the register session’s sales count instead of cash while blind', async () => {
  sales.orders = todayOrders([[500, 'device-till-1', 'EUR', 'admin@store.test'], [800, 'device-till-1', 'EUR', 'other@store.test']]);
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...useRegister().register, blind: true, salesCount: 5 } });
  await mount(); open();
  expect(screen.getByTestId('cashier-sheet-drawer-figure').textContent).toBe('5 sales');
  expect(screen.getByTestId('cashier-sheet-drawer').textContent).not.toContain('€');
  fireEvent.click(screen.getByTestId('cashier-sheet-sign-out'));
  expect(screen.getByTestId('switch-confirm-title').textContent).toBe('Register 1 is still open. Close it first?');
});

it.each(['open', 'closed', null] as const)('ticks from cashier sign-in with register session %s', async (status) => {
  const { register } = useRegister();
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...register, session: status ? { ...register.session!, status } : null } });
  seedSignIn();
  vi.setSystemTime(Date.parse(SIGN_IN));
  await mount(); open();
  const context = () => screen.getByTestId('cashier-sheet-description').textContent;
  expect(context()).toBe(`Test shop · Register 1 · since ${signedInAt} · 0 m`);
  act(() => { vi.advanceTimersByTime(60_000); });
  expect(context()).toBe(`Test shop · Register 1 · since ${signedInAt} · 1 m`);
  act(() => { vi.advanceTimersByTime(44 * 60_000); });
  expect(context()).toBe(`Test shop · Register 1 · since ${signedInAt} · 45 m`);
});

it('refreshes the shift duration one minute after the sheet opens', async () => {
  seedSignIn();
  vi.setSystemTime(Date.parse(SIGN_IN) + 45_000);
  await mount(); open();
  act(() => { vi.advanceTimersByTime(15_000); });
  expect(screen.getByTestId('cashier-sheet-description').textContent).toBe(`Test shop · Register 1 · since ${signedInAt} · 0 m`);
  act(() => { vi.advanceTimersByTime(45_000); });
  expect(screen.getByTestId('cashier-sheet-description').textContent).toBe(`Test shop · Register 1 · since ${signedInAt} · 1 m`);
});

it('shows no shift duration without a recorded sign-in', async () => {
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), registerName: null, register: { ...useRegister().register, session: null } });
  await mount(); open();
  const context = screen.getByTestId('cashier-sheet-description').textContent;
  expect(context).toBe('Test shop');
  expect(context).not.toMatch(/ m$/);
  expect(context).not.toContain('since');
});

it('stops the shift clock when the sheet closes and shows the current duration on reopening', async () => {
  seedSignIn();
  await mount();
  const before = vi.getTimerCount();
  open();
  expect(vi.getTimerCount()).toBe(before + 1);
  fireEvent.click(screen.getByTestId('cashier-sheet-close'));
  expect(vi.getTimerCount()).toBe(before);
  vi.setSystemTime(SHIFT_NOW + 10 * 60_000);
  open();
  expect(screen.getByTestId('cashier-sheet-description').textContent).toBe(`Test shop · Register 1 · since ${signedInAt} · 1 h 38 m`);
});

it.each([false, true])('omits Medusa Admin on iOS and keeps the foot only for a message (locked: %s)', async (locked) => {
  const original = Platform.OS;
  Platform.OS = 'ios';
  try {
    if (locked) vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), savesInFlight: 1 });
    await mount(); open();
    const sheet = within(screen.getByTestId('cashier-sheet'));
    expect(sheet.queryByTestId('user-sheet-admin')).toBeNull();
    if (locked) {
      expect(within(sheet.getByTestId('cashier-sheet-foot')).getByTestId('user-sheet-locked').textContent)
        .toBe('An earlier sale is still being saved.');
    } else expect(sheet.queryByTestId('cashier-sheet-foot')).toBeNull();
  } finally { Platform.OS = original; }
});

it('opens Medusa Admin and closes the sheet', async () => {
  const openWindow = vi.spyOn(window, 'open').mockReturnValue(null);
  await mount(); open();
  const foot = within(screen.getByTestId('cashier-sheet-foot'));
  const link = foot.getByRole('link', { name: 'Medusa Admin' });
  expect(link).toBe(foot.getByTestId('user-sheet-admin'));
  fireEvent.click(link);
  expect(openWindow).toHaveBeenCalledExactlyOnceWith('https://store.test/app', '_blank', 'noopener,noreferrer');
  openWindow.mockRestore();
  fireEvent.click(screen.getByTestId('cashier-sheet-close'));
  expect(screen.queryByTestId('cashier-sheet')).toBeNull();
});

it.each(['confirm', 'cancel', 'close-register'])('confirms sign-out with an open session: %s', async (action) => {
  await mount(); open();
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  expectConfirmOverSheet();
  expect(screen.getByTestId('switch-confirm-title').textContent).toBe('Register 1 is still open at €100.00. Close it first?');
  expect(screen.queryByTestId('switch-confirm-handover')).toBeNull();
  expect(screen.queryByTestId('switch-confirm-summary')).toBeNull();
  expect(localStorage.getItem('medusapos.session')).not.toBeNull();
  await act(async () => { fireEvent.click(screen.getByTestId(`switch-confirm-${action}`)); });
  expect(screen.queryByTestId('switch-confirm')).toBeNull();
  if (action === 'confirm') {
    expect(localStorage.getItem('medusapos.session')).toBeNull();
    expect(screen.queryByTestId('user-menu')).toBeNull();
    expect(screen.getByText('redirect:/login')).toBeTruthy();
  } else {
    expect(localStorage.getItem('medusapos.session')).not.toBeNull();
    if (action === 'cancel') expect(screen.getByTestId('cashier-sheet')).toBeTruthy();
    if (action === 'close-register') {
      expect(useRegister().register.actions.startCounting).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('cashier-sheet')).toBeNull();
      expect(screen.queryByTestId('register-panel')).toBeNull();
    }
  }
});

it('keeps the sheet open after a count refusal and clears the error when the sheet closes', async () => {
  vi.mocked(useRegister().register.actions.startCounting).mockRejectedValueOnce(new Error('Figures are still being worked out'));
  await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-sign-out'));
  await act(async () => { fireEvent.click(screen.getByTestId('switch-confirm-close-register')); });
  expect(screen.queryByTestId('switch-confirm')).toBeNull();
  expect(screen.getByTestId('cashier-sheet')).toBeTruthy();
  expect(within(screen.getByTestId('cashier-sheet-foot')).getByTestId('user-sheet-count-error').textContent)
    .toBe('The count could not start: Figures are still being worked out');
  expect(screen.getByTestId('user-sheet-count-error').getAttribute('role')).toBe('alert');
  expect(screen.queryByTestId('register-panel')).toBeNull();
  fireEvent.click(screen.getByTestId('cashier-sheet-close'));
  open();
  expect(screen.getByTestId('cashier-sheet')).toBeTruthy();
  expect(screen.queryByTestId('user-sheet-count-error')).toBeNull();
});

it.each([
  ['no open session', new RegisterSessionRequiredError(), "The count could not start: the register isn't open for sales now."],
  ['only a code', new Error('invalid_session_transition:closed->counting'), 'The count could not start.'],
])('says in plain words why a count could not start: %s', async (_name, error, text) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.mocked(useRegister().register.actions.startCounting).mockRejectedValueOnce(error);
  await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-sign-out'));
  await act(async () => { fireEvent.click(screen.getByTestId('switch-confirm-close-register')); });
  expect(screen.getByTestId('user-sheet-count-error').textContent).toBe(text);
  expect(warn).toHaveBeenCalledWith('The count could not start:', error);
  warn.mockRestore();
});

// As v2: the sheet stays open and the confirm portals after it, on top (jsdom has no z-order).
function expectConfirmOverSheet() {
  const sheet = screen.getByTestId('cashier-sheet');
  const confirm = screen.getByTestId('switch-confirm');
  expect(sheet.compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

it('opens the sign-out confirm over the sheet at phone width, and Cancel returns to the sheet', async () => {
  setWindowWidth(599, 800);
  await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-sign-out'));
  // v2's AlertDialogFooter (TallyUI 6.20.0 layout="footer"): Cancel leads the footer's buttons.
  const footer = within(screen.getByTestId('switch-confirm-footer'));
  expect(footer.getAllByRole('button')[0]).toBe(screen.getByTestId('switch-confirm-cancel'));
  expectConfirmOverSheet();
  fireEvent.click(screen.getByTestId('switch-confirm-cancel'));
  expect(screen.queryByTestId('switch-confirm')).toBeNull();
  expect(screen.getByTestId('cashier-sheet')).toBeTruthy();
});

it('closes only the sign-out confirm on Escape, then the sheet on a second Escape', async () => {
  await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-sign-out'));
  expectConfirmOverSheet();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByTestId('switch-confirm')).toBeNull();
  expect(screen.getByTestId('cashier-sheet')).toBeTruthy();
  expect(localStorage.getItem('medusapos.session')).not.toBeNull();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByTestId('cashier-sheet')).toBeNull();
});

it.each(['closed', null] as const)('hands the till over without naming a drawer when the register session is %s', async (status) => {
  const { register } = useRegister();
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), registers: [{ id: 'register-1', name: 'Register 1' }],
    register: { ...register, session: status ? { ...register.session!, status } : null } });
  await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-another-account'));
  expect(screen.getByTestId('switch-confirm-title').textContent).toBe('Hand the till to the next cashier?');
  expect(screen.getByTestId('switch-confirm-description').textContent).toBe("You'll be signed out. The next cashier will need to sign in.");
  expect(screen.getByTestId('switch-summary-sales')).toBeTruthy();
  expect(screen.queryByTestId('switch-summary-drawer')).toBeNull();
});

it('hands the till to a named cashier, without a drawer sentence while the register is closed', async () => {
  noSession(); seedHandToCashiers();
  await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-hand-to-ben@store.test'));
  expect(screen.getByTestId('switch-confirm-description').textContent).toBe("You'll be signed out. Ben will need to sign in.");
  fireEvent.click(screen.getByTestId('switch-confirm-confirm'));
  expect(localStorage.getItem('medusapos.session')).toBeNull();
  expect(screen.getByText('redirect:/login')).toBeTruthy();
});

it.each([0, 1])('signs out without a session with %i parked sales', async (count) => {
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...useRegister().register, session: null } });
  if (count) vi.mocked(useParkedSales).mockReturnValue({ parked: [
    { id: 'parked-1', itemCount: 1, totalMinor: 100, parkedAt: '2026-09-28T08:00:00.000Z', source: 'local' },
  ], discard: vi.fn(), discardCash: vi.fn(), discardWithApproval: vi.fn() });
  await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-sign-out'));
  if (count) {
    expect(screen.getByTestId('switch-confirm')).toBeTruthy();
    expect(screen.getByTestId('switch-warning-parkedSales').textContent).toBe('1 parked sale');
    expect(localStorage.getItem('medusapos.session')).not.toBeNull();
    fireEvent.click(screen.getByTestId('switch-confirm-confirm'));
  }
  expect(screen.queryByTestId('switch-confirm')).toBeNull();
  expect(localStorage.getItem('medusapos.session')).toBeNull();
  expect(screen.getByText('redirect:/login')).toBeTruthy();
});

it.each(['confirm', 'cancel'])('hands the open till to the next cashier: %s', async (action) => {
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), registers: [{ id: 'register-1', name: 'Register 1' }] });
  await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-another-account'));
  expectConfirmOverSheet();
  expect(screen.getByTestId('switch-confirm-title').textContent).toBe('Hand the till to the next cashier?');
  expect(screen.getByTestId('switch-confirm-description').textContent).toBe(
    "You'll be signed out. The next cashier will need to sign in. The drawer stays open on Register 1.");
  expect(screen.getByTestId('switch-confirm-handover')).toBeTruthy();
  fireEvent.click(screen.getByTestId(`switch-confirm-${action}`));
  expect(screen.queryByTestId('switch-confirm')).toBeNull();
  expect(localStorage.getItem('medusapos.session') === null).toBe(action === 'confirm');
  expect(screen.queryByTestId('cashier-sheet') === null).toBe(action === 'confirm');
  if (action === 'cancel') {
    fireEvent.click(screen.getByTestId('cashier-sheet-another-account'));
    expectConfirmOverSheet();
  }
});

it('prints for the signed-in cashier without closing the confirm', async () => {
  await mount('Ana'); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-another-account'));
  fireEvent.click(screen.getByTestId('switch-confirm-handover'));
  expect(printHandoverSlip).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cashier: { name: 'Ana' }, blind: false }));
  expect(screen.getByTestId('switch-confirm')).toBeTruthy();
});

it('hands the slip the whole store address and the movements, and still shows only the store name', async () => {
  const address = 'Street 1\n1165 Copenhagen\nDK';
  const settings = { storeName: 'Test shop', currency: 'EUR', location: { id: 'loc', name: 'Main', countryCode: 'dk', receiptAddress: address } };
  saveCachedSettings(localStorage, 'https://store.test', settings);
  vi.mocked(fetchStoreSettings).mockResolvedValue(settings);
  const { register } = useRegister();
  const movements = [{ id: 'm1', session_id: register.session!.id, type: 'paid_in', amountMinor: 500, reason: 'Change' }] as typeof register.movements;
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...register, movements } });
  await mount('Ana'); open();
  expect(screen.getByTestId('cashier-sheet-description').textContent).toMatch(/^Test shop( ·|$)/);
  expect(screen.getByTestId('cashier-sheet').textContent).not.toContain('Copenhagen');
  fireEvent.click(screen.getByTestId('cashier-sheet-another-account'));
  fireEvent.click(screen.getByTestId('switch-confirm-handover'));
  expect(printHandoverSlip).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ movements,
    context: expect.objectContaining({ store: { name: 'Test shop', address } }) }));
});

it('shows why the slip did not print, and clears it on the next press', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const error = new Error(HANDOVER_PRINT_FAILED);
  vi.mocked(printHandoverSlip).mockRejectedValueOnce(error);
  await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-another-account'));
  await act(async () => { fireEvent.click(screen.getByTestId('switch-confirm-handover')); });
  expect(screen.getByTestId('switch-confirm-handover-error').textContent).toBe("Couldn't print the hand-over slip. Try again.");
  expect(screen.getByTestId('switch-confirm-title').textContent).toBe('Hand the till to the next cashier?');
  expect(warn).toHaveBeenCalledWith('Could not print the hand-over slip:', error);
  // Cleared by the press itself, while the second print is still running.
  vi.mocked(printHandoverSlip).mockReturnValueOnce(new Promise(() => {}));
  fireEvent.click(screen.getByTestId('switch-confirm-handover'));
  expect(screen.queryByTestId('switch-confirm-handover-error')).toBeNull();
  warn.mockRestore();
});

it.each(['before', 'after'])('shows no slip failure in the next confirmation when it failed %s Cancel', async (when) => {
  seedHandToCashiers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let fail!: (error: Error) => void;
  vi.mocked(printHandoverSlip).mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  const failNow = () => act(async () => { fail(new Error(HANDOVER_PRINT_FAILED)); });
  await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-another-account'));
  fireEvent.click(screen.getByTestId('switch-confirm-handover'));
  if (when === 'before') {
    await failNow();
    expect(screen.getByTestId('switch-confirm-handover-error')).toBeTruthy();
  }
  fireEvent.click(screen.getByTestId('switch-confirm-cancel'));
  fireEvent.click(screen.getByTestId('cashier-sheet-hand-to-ben@store.test'));
  if (when === 'after') await failNow();
  expect(warn).toHaveBeenCalledWith('Could not print the hand-over slip:', expect.any(Error));
  expect(screen.getByTestId('switch-confirm-title').textContent).toBe('Hand the till to Ben?');
  expect(screen.queryByTestId('switch-confirm-handover-error')).toBeNull();
  warn.mockRestore();
});

it('shows the cashier’s own sales and the drawer on the hand-over confirm', async () => {
  seedSignIn();
  const me = 'admin@store.test';
  sales.orders = todayOrders([[1200, 'till', 'EUR', me], [350, 'till', 'EUR', me], [700, 'till', 'EUR', 'other@store.test']]);
  const { register } = useRegister();
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...register, session: { ...register.session!, opened_by: me } } });
  await mount('Ana'); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-another-account'));
  expect(screen.getByTestId('switch-summary-sales').textContent).toBe(`Your sales today€15.502 sales · since ${signedInAt}`);
  expect(screen.getByTestId('switch-summary-drawer').textContent).toBe(`Drawer stays at€100.00Opened ${openedAt} by Ana`);
});

it('counts one sale in the singular, without a sign-in time or an opener', async () => {
  sales.orders = todayOrders([[500, 'till', 'EUR', 'admin@store.test']]);
  await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-another-account'));
  expect(screen.getByTestId('switch-summary-sales').textContent).toBe('Your sales today€5.001 sale');
  expect(screen.getByTestId('switch-summary-drawer').textContent).toBe(`Drawer stays at€100.00Opened ${openedAt}`);
});

it('shows a blind cashier their own sales but no drawer cash in the summary', async () => {
  seedSignIn();
  sales.orders = todayOrders([[500, 'till', 'EUR', 'admin@store.test']]);
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...useRegister().register, blind: true, salesCount: 3 } });
  await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-another-account'));
  expect(screen.getByTestId('switch-summary-sales').textContent).toBe(`Your sales today€5.001 sale · since ${signedInAt}`);
  expect(screen.getByTestId('switch-summary-drawer').textContent).toBe(`Drawer stays at3 salesOpened ${openedAt}`);
  expect(screen.getByTestId('switch-summary-drawer').textContent).not.toContain('€');
});

it.each([true, false])('leaves out the sales tile without orders (drawer open: %s)', async (drawer) => {
  vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), orders: null });
  if (!drawer) noSession();
  await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-another-account'));
  expect(screen.queryByTestId('switch-summary-sales')).toBeNull();
  expect(screen.queryByTestId('switch-summary-drawer') !== null).toBe(drawer);
  expect(screen.queryByTestId('switch-confirm-summary') !== null).toBe(drawer);
});

it('omits the slip on a blind cashier confirm', async () => {
  const { register } = useRegister();
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...register, blind: true } });
  await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-another-account'));
  expect(screen.getByTestId('switch-confirm')).toBeTruthy();
  expect(screen.queryByTestId('switch-confirm-handover')).toBeNull();
});

it('omits the slip if counting starts with the cashier confirm open', async () => {
  const { rerender } = await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-another-account'));
  expect(screen.getByTestId('switch-confirm-handover')).toBeTruthy();
  const { register } = useRegister();
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...register, session: { ...register.session!, status: 'counting' } } });
  rerender(<SessionProvider><ProductsScreen /><PortalHost /></SessionProvider>);
  expect(screen.getByTestId('switch-confirm')).toBeTruthy();
  expect(screen.queryByTestId('switch-confirm-handover')).toBeNull();
});

function seedHandToCashiers() {
  localStorage.setItem('medusapos.cashier-signins.https://store.test', JSON.stringify(
    ['ana@store.test', 'admin@store.test', 'ben@store.test', 'ana@store.test'].map((email, index) => ({ email, at: new Date(index).toISOString() }))));
  localStorage.setItem('medusapos.cashiers.https://store.test', JSON.stringify({ 'ana@store.test': 'Ana Silva', 'ben@store.test': 'Ben' }));
}

it('lists the other cashiers recorded on this device for this store, newest first', async () => {
  seedHandToCashiers();
  localStorage.setItem('medusapos.cashier-signins.https://other.test', JSON.stringify([{ email: 'zed@other.test', at: new Date().toISOString() }]));
  await mount(); open();
  const section = screen.getByTestId('cashier-sheet-hand-to');
  expect(within(section).getByText('Hand the till to')).toBeTruthy();
  const rows = within(section).getAllByRole('button');
  expect(rows).toEqual(['ana@store.test', 'ben@store.test'].map((email) => within(section).getByTestId(`cashier-sheet-hand-to-${email}`)).concat(within(section).getByTestId('cashier-sheet-another-account')));
  expect(screen.queryByTestId('cashier-sheet-hold')).toBeNull();
  expect(screen.queryByTestId('cashier-sheet-count-hold')).toBeNull();
  for (const row of rows) expect(row.getAttribute('aria-disabled')).not.toBe('true');
  expect(within(rows[0]).getByText('Ana Silva')).toBeTruthy();
  expect(within(rows[1]).getByText('Ben')).toBeTruthy();
  expect(section.textContent).not.toMatch(/admin|zed|@/i);
  expect(within(section).getByTestId('cashier-sheet-another-account').textContent).toBe('Another account…');
});

it('offers all ten other cashiers for hand-over', async () => {
  const emails = Array.from({ length: 10 }, (_, index) => `cashier${index}@store.test`);
  for (const email of emails) seedSignIn(email);
  await mount(); open();
  const section = within(screen.getByTestId('cashier-sheet-hand-to'));
  for (const email of emails) expect(section.getByTestId(`cashier-sheet-hand-to-${email}`)).toBeTruthy();
});

it('shows only the carts parked by each hand-to cashier', async () => {
  seedHandToCashiers();
  const draft = { itemCount: 1, totalMinor: 100, parkedAt: '2026-09-28T08:00:00.000Z', source: 'local' as const };
  vi.mocked(useParkedSales).mockReturnValue({ parked: [
    { ...draft, id: 'ben-1', parkedBy: 'ben@store.test' }, { ...draft, id: 'ben-2', parkedBy: 'ben@store.test' },
    { ...draft, id: 'admin-1', parkedBy: 'admin@store.test' }, { ...draft, id: 'unstamped' },
  ], discard: vi.fn(), discardCash: vi.fn(), discardWithApproval: vi.fn() });
  await mount(); open();
  const ben = screen.getByTestId('cashier-sheet-hand-to-ben@store.test');
  const ana = screen.getByTestId('cashier-sheet-hand-to-ana@store.test');
  expect(within(ben).getByTestId('cashier-sheet-open-carts-ben@store.test').textContent).toBe('2 open carts');
  expect(within(ana).queryByTestId('cashier-sheet-open-carts-ana@store.test')).toBeNull();
});

it('shows the singular label for a cashier with one open cart', async () => {
  seedHandToCashiers();
  vi.mocked(useParkedSales).mockReturnValue({ parked: [
    { id: 'ana-1', itemCount: 1, totalMinor: 100, parkedAt: '2026-09-28T08:00:00.000Z', source: 'local', parkedBy: 'ana@store.test' },
  ], discard: vi.fn(), discardCash: vi.fn(), discardWithApproval: vi.fn() });
  await mount(); open();
  const ana = screen.getByTestId('cashier-sheet-hand-to-ana@store.test');
  expect(within(ana).getByTestId('cashier-sheet-open-carts-ana@store.test').textContent).toBe('1 open cart');
});

it.each([
  ['cashier-sheet-hand-to-ben@store.test', '1 parked sale'],
  ['cashier-sheet-sign-out', '3 parked sales'],
])('shows the parked sales warning for %s as %s', async (button, warning) => {
  seedHandToCashiers();
  const draft = { itemCount: 1, totalMinor: 100, parkedAt: '2026-09-28T08:00:00.000Z', source: 'local' as const };
  vi.mocked(useParkedSales).mockReturnValue({ parked: [
    { ...draft, id: 'admin-1', parkedBy: 'admin@store.test' },
    { ...draft, id: 'ben-1', parkedBy: 'ben@store.test' }, { ...draft, id: 'ben-2', parkedBy: 'ben@store.test' },
  ], discard: vi.fn(), discardCash: vi.fn(), discardWithApproval: vi.fn() });
  await mount(); open();
  fireEvent.click(screen.getByTestId(button));
  expect(screen.getByTestId('switch-warning-parkedSales').textContent).toBe(warning);
});

it('omits the parked sales warning when handing over to Ben and only Ben has carts', async () => {
  seedHandToCashiers();
  const draft = { itemCount: 1, totalMinor: 100, parkedAt: '2026-09-28T08:00:00.000Z', source: 'local' as const };
  vi.mocked(useParkedSales).mockReturnValue({ parked: [
    { ...draft, id: 'ben-1', parkedBy: 'ben@store.test' }, { ...draft, id: 'ben-2', parkedBy: 'ben@store.test' },
  ], discard: vi.fn(), discardCash: vi.fn(), discardWithApproval: vi.fn() });
  await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-hand-to-ben@store.test'));
  expect(screen.getByTestId('switch-confirm-title').textContent).toBe('Hand the till to Ben?');
  expect(screen.queryByTestId('switch-warning-parkedSales')).toBeNull();
});

it.each(['confirm', 'cancel'])('opens the hand-over confirm for the selected cashier: %s', async (action) => {
  seedHandToCashiers();
  await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-hand-to-ben@store.test'));
  expectConfirmOverSheet();
  expect(screen.getByTestId('switch-confirm-title').textContent).toBe('Hand the till to Ben?');
  expect(screen.getByTestId('switch-confirm-description').textContent)
    .toBe("You'll be signed out. Ben will need to sign in. The drawer stays open on Register 1.");
  expect(localStorage.getItem('medusapos.session')).not.toBeNull();
  fireEvent.click(screen.getByTestId(`switch-confirm-${action}`));
  expect(screen.queryByTestId('switch-confirm')).toBeNull();
  expect(localStorage.getItem('medusapos.session') === null).toBe(action === 'confirm');
  expect(screen.queryByTestId('cashier-sheet') === null).toBe(action === 'confirm');
  if (action === 'cancel') {
    fireEvent.click(screen.getByTestId('cashier-sheet-hand-to-ben@store.test'));
    expectConfirmOverSheet();
  }
});

it('shows only the heading and Another account… when no other cashier is recorded', async () => {
  await mount(); open();
  expect(within(screen.getByTestId('cashier-sheet-hand-to')).getAllByRole('button')).toEqual([screen.getByTestId('cashier-sheet-another-account')]);
  expect(screen.getByTestId('cashier-sheet-hand-to').textContent).toBe('Hand the till toAnother account…');
});

it('holds hand-over and sign-out while a payment is in progress', () => {
  seedHandToCashiers();
  const signOut = vi.fn();
  const empty = { pending: 0, rejected: 0, stuck: 0 };
  render(<><UserSheet session={{ baseUrl: 'https://store.test', email: 'admin@store.test', token: 'token' }}
    displayName="Admin" initials="A" storeName="Test shop" currency="EUR" online paying open
    openCarts={new Map()} outbox={{ sales: empty, tillUpdates: empty }} parkedSales={0} cashierParked={0} paidMinor={0}
    onOpenChange={vi.fn()} onRegister={vi.fn()} onChooseRegister={vi.fn()} signOut={signOut} signOutLocked={false} lockMessage="" /><PortalHost /></>);
  expect(screen.getByTestId('cashier-sheet-hold').textContent).toBe('Finish the payment first');
  expect(screen.queryByTestId('user-sheet-locked')).toBeNull();
  // v2 drops Another account during a payment instead of holding it.
  expect(screen.queryByTestId('cashier-sheet-another-account')).toBeNull();
  for (const id of ['cashier-sheet-hand-to-ana@store.test', 'cashier-sheet-hand-to-ben@store.test', 'cashier-sheet-sign-out']) {
    const button = screen.getByTestId(id);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(button);
  }
  expect(signOut).not.toHaveBeenCalled();
  expect(screen.queryByTestId('switch-confirm')).toBeNull();
});

it('holds sign-out until the bound register loads, then asks about the open drawer', () => {
  const { register } = useRegister();
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), registerPending: true, register: { ...register, session: null } });
  const signOut = vi.fn();
  const empty = { pending: 0, rejected: 0, stuck: 0 };
  const props = {
    session: { baseUrl: 'https://store.test', email: 'admin@store.test', token: 'token' },
    displayName: 'Admin', initials: 'A', storeName: 'Test shop', currency: 'EUR', online: true, paying: false, open: true,
    openCarts: new Map(), outbox: { sales: empty, tillUpdates: empty }, parkedSales: 0, cashierParked: 0, paidMinor: 0,
    onOpenChange: vi.fn(), onRegister: vi.fn(), onChooseRegister: vi.fn(), signOut, signOutLocked: false, lockMessage: '',
  };
  const { rerender } = render(<><UserSheet {...props} /><PortalHost /></>);
  const button = screen.getByTestId('cashier-sheet-sign-out');
  expect(button.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(button);
  expect(signOut).not.toHaveBeenCalled();
  expect(screen.queryByTestId('switch-confirm')).toBeNull();

  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), registerPending: false, register });
  rerender(<><UserSheet {...props} /><PortalHost /></>);
  fireEvent.click(screen.getByTestId('cashier-sheet-sign-out'));
  expect(screen.getByTestId('switch-confirm-title').textContent).toBe('Register 1 is still open at €100.00. Close it first?');
  expect(signOut).not.toHaveBeenCalled();
});

it('allows sign-out while the register is pending without a bound register', async () => {
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), registerPending: true, boundRegisterId: null, register: { ...useRegister().register, session: null } });
  await mount(); open();
  fireEvent.click(screen.getByTestId('cashier-sheet-sign-out'));
  expect(screen.queryByTestId('switch-confirm')).toBeNull();
  expect(localStorage.getItem('medusapos.session')).toBeNull();
});

it('holds hand-over but allows sign-out while counting', async () => {
  seedHandToCashiers();
  const register = useRegister().register;
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...register, session: { ...register.session!, status: 'counting' } } });
  await mount(); open();
  expect(screen.getByTestId('cashier-sheet-count-hold').textContent).toBe('Finish or abandon the count first');
  for (const id of ['cashier-sheet-hand-to-ana@store.test', 'cashier-sheet-hand-to-ben@store.test', 'cashier-sheet-another-account']) {
    expect(screen.getByTestId(id).getAttribute('aria-disabled')).toBe('true');
  }
  expect(screen.getByTestId('cashier-sheet-sign-out').getAttribute('aria-disabled')).not.toBe('true');
});

it('disables hand-over and sign-out while a save locks sign-out', async () => {
  seedHandToCashiers();
  vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), savesInFlight: 1 });
  await mount(); open();
  for (const id of ['cashier-sheet-hand-to-ana@store.test', 'cashier-sheet-another-account', 'cashier-sheet-sign-out']) {
    expect(screen.getByTestId(id).getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(screen.getByTestId(id));
  }
  expect(screen.queryByTestId('switch-confirm')).toBeNull();
  expect(localStorage.getItem('medusapos.session')).not.toBeNull();
});

const noSession = () => vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...useRegister().register, session: null } });

it.each(['open', 'none'])('blocks register switching offline (session: %s)', async (session) => {
  if (session === 'none') noSession();
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [], state: 'offline', error: null, lastSyncedAt: null,
    stockOverlay: undefined, lastStockCheckAt: null, reconcileStock: vi.fn(), unlisted: undefined, pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn() });
  await mount();
  expect(screen.getByTestId('header-register-state').textContent).toBe('Offline');
  open();
  expect(screen.queryByTestId('cashier-sheet-hand-to')).toBeNull();
  expect(screen.queryByTestId('cashier-sheet-another-account')).toBeNull();
  if (session === 'open') {
    expect(within(screen.getByTestId('cashier-sheet-drawer')).getByText('Pay in · Pay out · Close register')).toBeTruthy();
    expect(screen.getByTestId('cashier-sheet-sign-out').textContent).toBe('Sign out');
  }
  expect(screen.getByTestId('cashier-sheet-register-held').textContent).toBe('Needs the store to switch');
  const button = screen.getByTestId('cashier-sheet-register-switch');
  expect(button.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(button);
  expect(useRegister().unbind).not.toHaveBeenCalled();
  expect(screen.getByTestId('cashier-sheet')).toBeTruthy();
});

it('allows hand-over online but requires the open register to close before switching', async () => {
  await mount(); open();
  expect(screen.getByTestId('cashier-sheet-another-account').getAttribute('aria-disabled')).not.toBe('true');
  expect(screen.getByTestId('cashier-sheet-register-held').textContent).toBe('Close the register first');
});

it('shows the read-only store before the register', async () => {
  await mount(); open();
  const store = screen.getByTestId('cashier-sheet-store');
  expect(within(store).getByText('Store')).toBeTruthy();
  expect(within(store).getByText('Test shop')).toBeTruthy();
  expect(screen.queryByTestId('cashier-sheet-store-switch')).toBeNull();
  expect(store.compareDocumentPosition(screen.getByTestId('cashier-sheet-register')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('omits the store row when the store name is empty', async () => {
  const settings = { storeName: '', currency: 'EUR', location: { id: 'loc', name: 'Main', countryCode: 'dk' } };
  saveCachedSettings(localStorage, 'https://store.test', settings);
  vi.mocked(fetchStoreSettings).mockResolvedValue(settings);
  await mount(); open();
  expect(screen.getByTestId('cashier-sheet')).toBeTruthy();
  expect(screen.queryByTestId('cashier-sheet-store')).toBeNull();
});

it('shows the bound register with Switch disabled while its session is open', async () => {
  await mount(); open();
  expect(screen.getByTestId('cashier-sheet-description').textContent).toBe('Test shop · Register 1');
  expect(screen.getByTestId('cashier-sheet-drawer-opener').textContent).toBe(`Register 1 · opened ${openedAt}`);
  const row = within(screen.getByTestId('cashier-sheet-register'));
  expect(row.getByText('Register')).toBeTruthy();
  expect(row.getByText('Register 1')).toBeTruthy();
  expect(row.getByTestId('cashier-sheet-register-held').textContent).toBe('Close the register first');
  expect(within(screen.getByTestId('cashier-sheet-drawer')).queryByTestId('cashier-sheet-register')).toBeNull();
  const button = screen.getByTestId('cashier-sheet-register-switch');
  expect(button.getAttribute('aria-disabled')).toBe('true');
  expect(row.getByRole('button', { name: 'Switch' })).toBe(button);
  fireEvent.click(button);
  expect(useRegister().unbind).not.toHaveBeenCalled();
  expect(screen.getByTestId('cashier-sheet')).toBeTruthy();
});

it('puts the register label, name and Switch on one line', async () => {
  await mount(); open();
  const row = screen.getByTestId('cashier-sheet-register');
  const label = within(row).getByText('Register');
  const name = within(row).getByText('Register 1');
  const button = screen.getByTestId('cashier-sheet-register-switch');
  const line = label.parentElement!;
  expect(name.parentElement).toBe(line);
  expect(button.parentElement).toBe(line);
  const children = Array.from(line.children);
  expect(children.indexOf(label)).toBeLessThan(children.indexOf(name));
  expect(children.indexOf(name)).toBeLessThan(children.indexOf(button));
  const locked = screen.getByTestId('cashier-sheet-register-held');
  expect(locked.parentElement).not.toBe(line);
  expect(row.contains(locked)).toBe(true);
});

it.each(['counting', 'closed'] as const)('disables Switch while the session is %s', async (status) => {
  const register = useRegister().register;
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), register: { ...register, session: { ...register.session!, status } } });
  await mount(); open();
  expect(screen.getByTestId('cashier-sheet-register-switch').getAttribute('aria-disabled')).toBe('true');
  expect(screen.getByTestId('cashier-sheet-register-held')).toBeTruthy();
  fireEvent.click(screen.getByTestId('cashier-sheet-register-switch'));
  expect(useRegister().unbind).not.toHaveBeenCalled();
});

it('switches the register without a session: closes the sheet and unbinds the till', async () => {
  noSession();
  await mount(); open();
  expect(screen.queryByTestId('cashier-sheet-register-held')).toBeNull();
  expect(screen.getByTestId('cashier-sheet-register-switch').getAttribute('aria-disabled')).not.toBe('true');
  await act(async () => { fireEvent.click(screen.getByTestId('cashier-sheet-register-switch')); });
  expect(screen.queryByTestId('cashier-sheet')).toBeNull();
  expect(useRegister().unbind).toHaveBeenCalledTimes(1);
});

it('warns and stays put when unbinding fails', async () => {
  noSession();
  const error = new Error('storage unavailable');
  vi.mocked(useRegister().unbind).mockRejectedValueOnce(error);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await mount(); open();
  await act(async () => { fireEvent.click(screen.getByTestId('cashier-sheet-register-switch')); });
  expect(warn).toHaveBeenCalledWith('Could not unbind the register:', error);
  expect(within(screen.getByTestId('cashier-sheet-foot')).getByTestId('user-sheet-switch-error').textContent)
    .toBe("Couldn't switch the register. Try again.");
  expect(screen.getByTestId('user-sheet-switch-error').getAttribute('role')).toBe('alert');
  warn.mockRestore();
});

describe('Switch register while the till lets go of it', () => {
  const onChooseRegister = vi.fn();
  let settle: { resolve: () => void; reject: (error: Error) => void }[];
  beforeEach(() => {
    noSession();
    settle = [];
    vi.mocked(useRegister().unbind).mockImplementation(() => new Promise<void>((resolve, reject) => { settle.push({ resolve, reject }); }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => { vi.mocked(console.warn).mockRestore(); });
  function Host() {
    const [shown, setShown] = useState(true);
    const empty = { pending: 0, rejected: 0, stuck: 0 };
    return <><button data-testid="reopen" onClick={() => setShown(true)} />
      <UserSheet session={{ baseUrl: 'https://store.test', email: 'admin@store.test', token: 'token' }}
        displayName="Admin" initials="A" storeName="Test shop" currency="EUR" online paying={false} open={shown}
        openCarts={new Map()} outbox={{ sales: empty, tillUpdates: empty }} parkedSales={0} cashierParked={0} paidMinor={0}
        onOpenChange={setShown} onRegister={vi.fn()} onChooseRegister={onChooseRegister} signOut={vi.fn()} signOutLocked={false} lockMessage="" /><PortalHost /></>;
  }
  const press = (id = 'cashier-sheet-register-switch') => fireEvent.click(screen.getByTestId(id));
  const work = () => act(async () => settle.at(-1)!.resolve());
  const refuse = () => act(async () => settle.at(-1)!.reject(new Error('storage unavailable')));
  const line = () => screen.queryByTestId('user-sheet-switch-error');

  it('lets go once however often it is pressed, and only then closes and asks for a register', async () => {
    render(<Host />);
    press(); press();
    expect(useRegister().unbind).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('cashier-sheet')).toBeTruthy();
    expect(onChooseRegister).not.toHaveBeenCalled();
    await work();
    expect(screen.queryByTestId('cashier-sheet')).toBeNull();
    expect(onChooseRegister).toHaveBeenCalledTimes(1);
  });

  it('keeps the sheet after a refusal, in a foot of its own on iOS, and works on the next press', async () => {
    const original = Platform.OS;
    Platform.OS = 'ios';
    try {
      render(<Host />);
      expect(screen.queryByTestId('cashier-sheet-foot')).toBeNull();
      press(); await refuse();
      expect(within(screen.getByTestId('cashier-sheet-foot')).getByTestId('user-sheet-switch-error')).toBeTruthy();
      expect(onChooseRegister).not.toHaveBeenCalled();
      press();
      expect(line()).toBeNull();
      expect(useRegister().unbind).toHaveBeenCalledTimes(2);
      await work();
      expect(screen.queryByTestId('cashier-sheet')).toBeNull();
      expect(onChooseRegister).toHaveBeenCalledTimes(1);
    } finally { Platform.OS = original; }
  });

  it.each(['before', 'after', 'after reopening'])('shows no old line at the next opening (refused %s the sheet closed)', async (when) => {
    render(<Host />);
    press();
    if (when === 'before') { await refuse(); expect(line()).toBeTruthy(); }
    press('cashier-sheet-close');
    if (when === 'after') await refuse();
    press('reopen');
    if (when === 'after reopening') await refuse();
    expect(screen.getByTestId('cashier-sheet')).toBeTruthy();
    expect(line()).toBeNull();
    press();
    expect(useRegister().unbind).toHaveBeenCalledTimes(2);
  });

  it('asks for a register also when the cashier closed the sheet meanwhile', async () => {
    render(<Host />);
    press(); press('cashier-sheet-close');
    expect(onChooseRegister).not.toHaveBeenCalled();
    await work();
    expect(onChooseRegister).toHaveBeenCalledTimes(1);
  });
});

it('omits the register row while the till is unbound', async () => {
  vi.mocked(useRegister).mockReturnValue({ ...useRegister(), boundRegisterId: null, register: { ...useRegister().register, session: null } });
  await mount(); open();
  expect(screen.getByTestId('cashier-sheet')).toBeTruthy();
  expect(within(screen.getByTestId('cashier-sheet-store')).getByText('Test shop')).toBeTruthy();
  expect(screen.queryByTestId('cashier-sheet-register')).toBeNull();
});

const pendingSales = (pending: number) =>
  vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), state: { pending, sending: false } });

it('shows the amber awaiting-store card for one unsent sale', async () => {
  pendingSales(1);
  await mount(); open();
  const card = screen.getByTestId('cashier-sheet-awaiting-store');
  expect(within(screen.getByTestId('cashier-sheet-awaiting-store')).getByText('Awaiting store · 1 sale')).toBeTruthy();
  expect(within(card).getByTestId('cashier-sheet-awaiting-store-description').textContent)
    .toBe('Waiting on this till. They are sent when any cashier is signed in online.');
});

it('counts several unsent sales in the plural', async () => {
  pendingSales(3);
  await mount(); open();
  expect(within(screen.getByTestId('cashier-sheet-awaiting-store')).getByText('Awaiting store · 3 sales')).toBeTruthy();
});

it('shows no awaiting-store card with nothing pending', async () => {
  await mount(); open();
  expect(screen.queryByTestId('cashier-sheet-awaiting-store')).toBeNull();
});

it('puts the awaiting-store card after the drawer card and before the register row', async () => {
  pendingSales(1);
  await mount(); open();
  const card = screen.getByTestId('cashier-sheet-awaiting-store');
  expect(screen.getByTestId('cashier-sheet-drawer').compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(card.compareDocumentPosition(screen.getByTestId('cashier-sheet-register')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('drops the awaiting-store card once the outbox empties', async () => {
  pendingSales(2);
  await mount(); open();
  expect(within(screen.getByTestId('cashier-sheet-awaiting-store')).getByText('Awaiting store · 2 sales')).toBeTruthy();
  fireEvent.click(screen.getByTestId('cashier-sheet-close'));
  pendingSales(0);
  open();
  expect(screen.getByTestId('cashier-sheet')).toBeTruthy();
  expect(screen.queryByTestId('cashier-sheet-awaiting-store')).toBeNull();
});

it('shows the awaiting-store card without a drawer card', async () => {
  noSession();
  pendingSales(1);
  await mount(); open();
  expect(screen.getByTestId('cashier-sheet-awaiting-store')).toBeTruthy();
  expect(screen.queryByTestId('cashier-sheet-drawer')).toBeNull();
});

describe('leaving while the cart is being parked', () => {
  const empty = { pending: 0, rejected: 0, stuck: 0 };
  const signOut = vi.fn();
  let park: { resolve: (refusal: string | null) => void }[];
  const parkSale = vi.fn(() => new Promise<string | null>((resolve) => { park.push({ resolve }); }));
  beforeEach(() => { noSession(); park = []; signOut.mockClear(); parkSale.mockClear(); });
  function Host({ email = 'admin@store.test', token = 'token' }: { email?: string; token?: string }) {
    const [shown, setShown] = useState(true);
    return <><button data-testid="reopen" onClick={() => setShown(true)} />
      <UserSheet session={{ baseUrl: 'https://store.test', email, token }} displayName="Admin" initials="A" storeName="Test shop" currency="EUR" online paying={false} open={shown}
        openCarts={new Map()} outbox={{ sales: empty, tillUpdates: empty }} parkedSales={0} cashierParked={0} paidMinor={0}
        onOpenChange={setShown} onRegister={vi.fn()} onChooseRegister={vi.fn()} signOut={signOut} parkSale={parkSale} signOutLocked={false} lockMessage="" /><PortalHost /></>;
  }
  const press = (id: string) => fireEvent.click(screen.getByTestId(id));
  const leave = () => { press('cashier-sheet-sign-out'); press('switch-confirm-confirm'); };
  const answer = (refusal: string | null) => act(async () => park.at(-1)!.resolve(refusal));
  const line = () => screen.queryByTestId('user-sheet-leave-error');

  it('a press meanwhile does nothing, and the sale is parked before the sign-out', async () => {
    render(<Host />);
    leave();
    for (const id of ['cashier-sheet-sign-out', 'cashier-sheet-another-account']) press(id);
    expect(screen.queryByTestId('switch-confirm')).toBeNull();
    expect(parkSale).toHaveBeenCalledTimes(1);
    expect(signOut).not.toHaveBeenCalled();
    await answer(null);
    expect(signOut).toHaveBeenCalledTimes(1);
  });

  it.each([['another cashier signed in', <Host email="ben@store.test" token="other" />, 0],
    ['the same cashier, token renewed', <Host token="renewed" />, 1], ['the screen is gone', <span />, 0]])(
    'only the cashier who pressed is signed out (%s)', async (_case, next, times) => {
      const view = render(<Host />);
      leave();
      view.rerender(next);
      await answer(null);
      expect(signOut).toHaveBeenCalledTimes(times);
    });

  it('a refusal shows in the opening it was pressed in only, and goes with the next press', async () => {
    render(<Host />);
    leave(); await answer('Not now');
    expect(line()!.textContent).toBe('Not now');
    leave();
    expect(line()).toBeNull();
    press('cashier-sheet-close'); press('reopen');
    await answer('Not now');
    expect(line()).toBeNull();
    expect(signOut).not.toHaveBeenCalled();
  });
});
