// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { of, Subject } from 'rxjs';
import { PortalHost } from '@tallyui/primitives';
import type { Closure, RegisterCommand } from '@tallyui/pos';
import ReportsScreen from '../components/reports-screen';
import { dayBefore } from '../lib/closure-history';
import { localDay } from '../lib/reports';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { saveCachedSettings } from '../lib/store-settings';
import { setWindowWidth } from './window-width';

const route = vi.hoisted(() => ({ setParams: vi.fn(), closureId: undefined as string | string[] | undefined }));
vi.mock('expo-router', () => ({
  Redirect: () => null, Stack: { Screen: () => null }, usePathname: () => '/reports',
  router: { setParams: route.setParams }, useLocalSearchParams: () => ({ closureId: route.closureId }),
}));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../components/till-catalogue-gate', () => ({ StoreSettingsGate: () => null }));
vi.mock('../lib/register-context', () => ({ useRegister: () => ({
  boundRegisterId: 'reg', registers: [{ id: 'reg', name: 'Till' }], registerName: 'Till',
  register: { session: null, lastClosure: local, expected: {}, salesCount: 0 },
}) }));
let online: boolean;
vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: () => online }));

// Separate streams let either subscription answer first.
const rows = new Subject<Closure[]>();
const commands = new Subject<RegisterCommand[]>();
const orders = { database: { collections: { closures: rows, register_commands: commands } } };
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: () => ({ orders }) }));
vi.mock('@tallyui/pos', async (original) => ({
  ...await original<typeof import('@tallyui/pos')>(),
  watchFresh: (collection: unknown) => collection === orders ? of([]) : collection,
}));

const baseUrl = 'https://last-closure.test';
const now = new Date().toISOString();
const local: Closure = {
  id: 'local', session_id: 'session', register_id: 'reg', store_key: baseUrl, business_day: localDay(new Date()),
  number: 12, opened_at: now, closed_at: now, counted: { cash: 1000 }, till_expected: { cash: 1000 },
  expected: { cash: 1000 }, variance: { cash: 0 }, period_sales_total_minor: 0, period_refunds_total_minor: 0,
  perpetual_sales_total_minor: 0, perpetual_refunds_total_minor: 0, unsynced_count: 0, unsynced_total_minor: 0,
  software_version: 'test', breakdowns: {}, order_ids: [], movement_ids: [], print_count: 0,
};
const stored = { ...local, server_closure_id: 'store-id' };
const applied: RegisterCommand = {
  key: 'closure.submit:local', registerId: 'reg', seq: 1, commandId: 'submit', type: 'register.closure.submit',
  version: 1, payload: { closureId: 'local' }, createdAt: now, updatedAt: now, syncStatus: 'applied',
};

beforeEach(() => {
  online = true;
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token', capabilities: { pluginContract: 16, orderCreate: 1 } });
  saveCachedSettings(localStorage, baseUrl, {
    storeName: 'Shop', currency: 'EUR', location: { id: 'loc', name: 'Main', countryCode: 'IE' },
  });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('/registers/')
    ? Response.json({ closures: [], more: false })
    : Response.json({ closure: { closureId: url.split('/').pop(), number: 12, registerId: 'reg', sessionId: 'session',
      openedAt: now, closedAt: now, tillExpected: local.expected, counted: local.counted, unsyncedCount: 0 } })));
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

function mount(id?: string | string[], width = 1024) {
  setWindowWidth(width);
  route.closureId = id;
  render(<SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>);
}

it.each([1024, 390])('Last closure opens its own detail and Done clears the link at %i px', async (width) => {
  mount(undefined, width);
  const line = screen.getByTestId('register-strip-last-closure');
  expect(screen.getByRole('button', { name: 'Open closure #12' }).contains(line)).toBe(true);
  expect(screen.getByTestId('register-strip-open-panel').contains(line)).toBe(false);
  fireEvent.click(line);
  expect(route.setParams).toHaveBeenCalledWith({ closureId: 'local' });
  expect(screen.getByTestId('closures-view')).toBeTruthy();
  expect(screen.queryByTestId('last-closure')).toBeNull();
  act(() => { rows.next([{ ...local, id: 'other', number: 11 }, local]); commands.next([]); });
  expect((await screen.findByTestId('closure-number')).textContent).toBe('Closure #12');
  fireEvent.click(screen.getByTestId('closure-done'));
  expect(route.setParams.mock.calls.at(-1)).toStrictEqual([{ closureId: undefined }]);
  await waitFor(() => expect(screen.queryByTestId('closure-sheet')).toBeNull());
  expect(screen.getByTestId('closures-view')).toBeTruthy();
});

it.each([1024, 390])('Register still opens the closed register panel on Sales at %i px', async (width) => {
  mount(undefined, width);
  fireEvent.click(screen.getByTestId('register-strip-open-panel'));
  expect(await screen.findByTestId('last-closure')).toBeTruthy();
  expect(screen.getByTestId('sales-room')).toBeTruthy();
  expect(screen.queryByTestId('closures-view')).toBeNull();
  expect(route.setParams).not.toHaveBeenCalled();
});

it('restores a closure outside Today only once the rows arrive', async () => {
  mount('older');
  act(() => commands.next([]));
  expect(screen.getByTestId('closures-view')).toBeTruthy();
  expect(screen.queryByTestId('closure-sheet')).toBeNull();
  expect(route.setParams).not.toHaveBeenCalled();
  act(() => rows.next([local, { ...local, id: 'older', number: 8, business_day: dayBefore(localDay(new Date())) }]));
  expect((await screen.findByTestId('closure-number')).textContent).toBe('Closure #8');
  expect(screen.queryByTestId('closure-row-older')).toBeNull();
  expect(route.setParams).not.toHaveBeenCalled();
});

it('clears an unknown id only after the rows arrive and keeps the list open', () => {
  mount('missing');
  act(() => commands.next([]));
  expect(route.setParams).not.toHaveBeenCalled();
  act(() => rows.next([local]));
  expect(route.setParams.mock.calls).toStrictEqual([[{ closureId: undefined }]]);
  expect(screen.getByTestId('closure-row-local')).toBeTruthy();
  expect(screen.queryByTestId('closure-sheet')).toBeNull();
  expect(screen.queryByTestId('closure-panel')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each(['store-id', 'local'])('waits for commands, then opens only the store panel for %s and clears on close', async (id) => {
  mount('local');
  act(() => rows.next([id === 'store-id' ? stored : local]));
  expect(screen.getByTestId('closure-row-local')).toBeTruthy();
  expect(screen.queryByTestId('closure-sheet')).toBeNull();
  expect(screen.queryByTestId('closure-panel')).toBeNull();
  act(() => commands.next(id === 'local' ? [applied] : []));
  expect(await screen.findByTestId('closure-panel-figures')).toBeTruthy();
  expect(fetch).toHaveBeenCalledWith(`${baseUrl}/tally/v1/closures/${id}`, expect.anything());
  expect(screen.queryByTestId('closure-sheet')).toBeNull();
  expect(route.setParams).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('closure-panel-close'));
  expect(route.setParams.mock.calls).toStrictEqual([[{ closureId: undefined }]]);
  await waitFor(() => expect(screen.queryByTestId('closure-panel')).toBeNull());
});

it('opens the local sheet offline even for a store-held closure', async () => {
  online = false;
  mount('local');
  act(() => { rows.next([stored]); commands.next([]); });
  expect((await screen.findByTestId('closure-number')).textContent).toBe('Closure #12');
  expect(screen.queryByTestId('closure-panel')).toBeNull();
});

it('Back clears a pending link and the chevron returns to the list alone', () => {
  mount('local');
  fireEvent.click(screen.getByTestId('closures-back'));
  expect(route.setParams.mock.calls).toStrictEqual([[{ closureId: undefined }]]);
  fireEvent.click(screen.getByTestId('register-strip-open-closures'));
  act(() => { rows.next([local]); commands.next([]); });
  expect(screen.getByTestId('closure-row-local')).toBeTruthy();
  expect(screen.queryByTestId('closure-sheet')).toBeNull();
  expect(screen.queryByTestId('closure-panel')).toBeNull();
});
