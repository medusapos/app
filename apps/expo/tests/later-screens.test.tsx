// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useEffect, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CouponsRoute from '../app/coupons';
import CustomersRoute from '../app/customers';
import DisplayRoute from '../app/display';
import HealthRoute from '../app/health';
import SaleRoute from '../app/index';
import OrdersRoute from '../app/orders';
import ProductsRoute from '../app/products';
import ReportsRoute from '../app/reports';
import SettingsRoute from '../app/settings';
import type { LaterScreens } from '../lib/later-screens';

// The real loader, one per test, with an import() the test settles.
const app = vi.hoisted(() => ({
  store: undefined as unknown as ReturnType<typeof import('../lib/later-screens').createLaterScreens>,
  session: null as { email: string } | null,
}));
vi.mock('../lib/later-screens', async (importOriginal) => ({
  ...await importOriginal<object>(),
  startLaterScreens: () => app.store.start(),
  useLaterScreens: () => useSyncExternalStore(app.store.subscribe, app.store.current),
}));
vi.mock('../lib/session-context', () => ({ useSession: () => ({ session: app.session }) }));
// This run is not a demo build; the accounts and their check are the real ones.
vi.mock('../lib/demo', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/demo')>();
  return { ...real, isDemoAccount: (email: string) => real.isDemoAccount(email, true) };
});
vi.mock('expo-router', () => ({
  router: {},
  Redirect: ({ href }: { href: string }) => <p>redirect {href}</p>,
  Stack: { Screen: ({ options }: { options: { title: string } }) => <h1>{options.title}</h1> },
}));
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));
// The whole chunk is imported below; these need Metro's __DEV__ global, which vitest never sets.
vi.mock('expo-audio', () => ({}));
vi.mock('expo-camera', () => ({}));
vi.mock('expo-haptics', () => ({}));
vi.mock('expo-linking', () => ({}));
vi.mock('expo-print', () => ({}));

const { createLaterScreens } = await vi.importActual<typeof import('../lib/later-screens')>('../lib/later-screens');
const NAMES = ['SaleScreen', 'ProductsScreen', 'OrdersScreen', 'CustomersScreen', 'CouponsScreen', 'ReportsScreen',
  'SettingsScreen', 'HealthScreen', 'DisplayScreen'] as const;
const ROUTES = { SaleScreen: SaleRoute, ProductsScreen: ProductsRoute, OrdersScreen: OrdersRoute, CustomersScreen: CustomersRoute,
  CouponsScreen: CouponsRoute, ReportsScreen: ReportsRoute, SettingsScreen: SettingsRoute, HealthScreen: HealthRoute,
  DisplayScreen: DisplayRoute };
const screens = Object.fromEntries(NAMES.map((name) => [name, () => <p>{name} is open</p>])) as unknown as LaterScreens;

const MERCHANT = 'owner@shop.example';
const DEMO = 'cashier@demo.medusapos.com';
let settle: { resolve(value: LaterScreens): void; reject(error: Error): void };
const load = vi.fn(() => new Promise<LaterScreens>((resolve, reject) => { settle = { resolve, reject }; }));
const succeed = () => act(async () => { settle.resolve(screens); });
const fail = () => act(async () => { settle.reject(new Error('offline')); });
const goOnline = () => act(async () => { window.dispatchEvent(new Event('online')); });
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  load.mockClear();
  app.store = createLaterScreens(load);
  app.session = { email: MERCHANT };
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('the later chunk', () => {
  it('starts once for two calls and is ready after success', async () => {
    app.store.start();
    app.store.start();
    expect(load).toHaveBeenCalledTimes(1);
    expect(app.store.current()).toEqual({ status: 'loading' });
    await succeed();
    expect(app.store.current()).toEqual({ status: 'ready', screens });
    app.store.start();
    expect(load).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('is failed after a rejection, and a new start tries again', async () => {
    app.store.start();
    await fail();
    expect(app.store.current()).toEqual({ status: 'failed' });
    expect(warn).toHaveBeenCalledTimes(1);
    app.store.start();
    expect(app.store.current()).toEqual({ status: 'loading' });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('starts again when the browser is online, and success leaves no online listener', async () => {
    const added = vi.spyOn(window, 'addEventListener');
    const removed = vi.spyOn(window, 'removeEventListener');
    app.store.start();
    await goOnline();
    expect(load).toHaveBeenCalledTimes(1);
    await fail();
    await goOnline();
    expect(load).toHaveBeenCalledTimes(2);
    await fail();
    await goOnline();
    expect(load).toHaveBeenCalledTimes(3);
    await succeed();
    const online = (calls: unknown[][]) => calls.filter(([type]) => type === 'online').map(([, listener]) => listener);
    expect(online(added.mock.calls)).toHaveLength(2);
    expect(online(removed.mock.calls).slice(-2)).toEqual(online(added.mock.calls));
    await goOnline();
    expect(load).toHaveBeenCalledTimes(3);
  });
});

describe('a route of the later chunk', () => {
  it.each(NAMES)('%s: shows that it loads, then its own screen', async (name) => {
    const Route = ROUTES[name];
    render(<Route />);
    expect(screen.getByTestId('later-screen-loading').textContent).toBe('Loading…');
    expect(screen.getByRole('status')).toBeTruthy();
    await succeed();
    expect(screen.getByText(`${name} is open`)).toBeTruthy();
    expect(screen.queryByTestId('later-screen-loading')).toBeNull();
  });

  it('opens in the first render once the chunk is ready', async () => {
    app.store.start();
    await succeed();
    const seen: string[] = [];
    const Seen = () => { seen.push(document.body.textContent ?? ''); return <SaleRoute />; };
    render(<Seen />);
    expect(seen).toEqual(['']);
    expect(document.body.textContent).toBe('SaleScreen is open');
  });

  it.each([
    ['SaleScreen', null], ['ProductsScreen', 'Products'], ['OrdersScreen', 'Orders'], ['CustomersScreen', 'Customers'],
    ['CouponsScreen', 'Coupons'], ['ReportsScreen', 'Reports'], ['SettingsScreen', 'Settings'],
    ['HealthScreen', 'Store health'], ['DisplayScreen', null],
  ] as const)('%s: has its title while it loads', (name, title) => {
    const Route = ROUTES[name];
    render(<Route />);
    expect(screen.queryByRole('heading')?.textContent ?? null).toBe(title);
  });

  it.each(NAMES)('%s: sends a signed-out visitor to sign-in before the chunk is ready, but not the display', (name) => {
    app.session = null;
    const Route = ROUTES[name];
    render(<Route />);
    if (name === 'DisplayScreen') expect(screen.getByTestId('later-screen-loading')).toBeTruthy();
    else expect(document.body.textContent).toBe('redirect /login');
  });

  it.each([
    ['a demo account on the Sale', SaleRoute, DEMO, '/demo'],
    ['a demo account on Orders', OrdersRoute, DEMO, '/login'],
    ['a merchant on the Sale', SaleRoute, MERCHANT, '/login'],
  ])('a session that ends before the chunk is ready: %s', (_, Route, email, href) => {
    app.session = { email };
    const { rerender } = render(<Route />);
    expect(screen.getByTestId('later-screen-loading')).toBeTruthy();
    app.session = null;
    rerender(<Route />);
    expect(document.body.textContent).toBe(`redirect ${href}`);
  });

  it('says that it could not load, offers Reload, and opens when the browser is online', async () => {
    render(<OrdersRoute />);
    await fail();
    expect(screen.getByTestId('later-screen-failed-title').textContent).toBe('This screen could not be loaded.');
    expect(screen.getByTestId('later-screen-failed-description').textContent)
      .toBe('Reload the page: the till may have been updated. If you are offline, it loads by itself when the connection is back.');
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
    await goOnline();
    expect(screen.getByTestId('later-screen-loading')).toBeTruthy();
    await succeed();
    expect(screen.getByText('OrdersScreen is open')).toBeTruthy();
  });
});

describe('a ready screen that throws', () => {
  let error: ReturnType<typeof vi.spyOn>;
  const broken = (name: (typeof NAMES)[number]) => act(async () => {
    settle.resolve({ ...screens, [name]: () => { throw new Error('price of null'); } } as unknown as LaterScreens);
  });
  beforeEach(() => { error = vi.spyOn(console, 'error').mockImplementation(() => undefined); });
  // React's own report of the caught error, and nothing else.
  const onlyCaught = () => expect(error.mock.calls.filter((call: unknown[]) => !String(call[2]).startsWith('The above error occurred'))).toEqual([]);

  it('shows the card with the reason, and what is beside it stays mounted', async () => {
    const mounts = vi.fn();
    const Rail = () => { useEffect(mounts, []); return <nav>Rail</nav>; };
    render(<><Rail /><OrdersRoute /></>);
    await broken('OrdersScreen');
    expect(screen.getByTestId('crash-title').textContent).toBe('Something went wrong');
    expect(screen.getByTestId('crash-reason').textContent).toBe('price of null');
    expect(screen.queryByTestId('crash-cover')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByTestId('crash')).toBeTruthy();
    expect(screen.getByText('Rail')).toBeTruthy();
    expect(mounts).toHaveBeenCalledTimes(1);
    onlyCaught();
  });

  it('shows no reason on the customer display', async () => {
    render(<DisplayRoute />);
    await broken('DisplayScreen');
    expect(screen.getByTestId('crash')).toBeTruthy();
    expect(screen.queryByTestId('crash-reason')).toBeNull();
    expect(document.body.textContent).not.toContain('price of null');
    onlyCaught();
  });
});

it('the chunk holds the nine moved screens', async () => {
  const chunk = await vi.importActual<LaterScreens>('../components/later-screens');
  expect(Object.keys(chunk).sort()).toEqual([...NAMES].sort());
  const files: Record<(typeof NAMES)[number], () => Promise<{ default: unknown }>> = {
    SaleScreen: () => import('../components/sale-screen'), ProductsScreen: () => import('../components/products-screen'),
    OrdersScreen: () => import('../components/orders-screen'), CustomersScreen: () => import('../components/customers-screen'),
    CouponsScreen: () => import('../components/coupons-screen'), ReportsScreen: () => import('../components/reports-screen'),
    SettingsScreen: () => import('../components/settings-screen'), HealthScreen: () => import('../components/health-screen'),
    DisplayScreen: () => import('../components/display-screen'),
  };
  for (const name of NAMES) expect(chunk[name], name).toBe((await files[name]()).default);
});
