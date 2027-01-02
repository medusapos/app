// @vitest-environment jsdom
// The register on the sale screen (ADR 0017): a real RegisterProvider, useRegisterSession and TallyUI register
// components over a real order store (memory storage); the outbox is a stand-in whose record inserts into it.
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { StoreSettings as PricingSettings } from '@tallyui/core';
import {
  bindRegister, buildClosureDocument, closeSession, formatClosureDate, openSession, readRegister, recordMovement, saleLogger, ScanHubProvider, startCounting, TAX_ROUNDING_MIXED_NOTE, useStoreSettings,
  unbindRegister, useCameraScan, useRegisterSession, useScanHub, voidMovement, type Closure, type LogEntry, type PosOrder,
} from '@tallyui/pos';
import { APPROVAL_REQUIRED_TEXT } from '@tallyui/components';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
import { COUNTING_DRAWER, PRICE_CHECK_ONLY } from '../components/price-check-banner';
import { SCAN_PAYING_REFUSED } from '../components/scan-toast';
import { OPEN_TO_PAY } from '../components/register';
import { APPROVE_OFFLINE, closureContext } from '../components/register-close';
import { rememberApprover } from '../lib/approval';
import { PRINT_FAILED, PRINT_FRAME_ID, printXReport } from '../lib/closure-print';
import { openOrderStore, refundsCollection, registerCollections } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { capabilities } from './pos-connector-mock';
import { DEFAULT_REGISTERS, RegisterProvider } from '../lib/register-context';
import * as scanFeedback from '../lib/scan-feedback';
import { DEFAULT_SCANNER_SETTINGS, saveScannerSettings } from '../lib/scanner-settings';
import { saveSession } from '../lib/session';
import { SessionProvider, useSession } from '../lib/session-context';
import { SHIFT_TICK_MS } from '../lib/shift-duration';
import { fetchStoreSettings, saveCachedSettings, type StoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { openTestRegister } from './register-fixture';
import { setWindowWidth } from './window-width';
import { cartLineCells, pickMethod, take, tenderEntry, tenderLegs } from './tender-pane';

vi.mock('../lib/pos-connector', async (importOriginal) => (await import('./pos-connector-mock')).mockPosConnector(importOriginal));
vi.mock('expo-router', () => ({
  usePathname: () => '/',
  Redirect: ({ href }: { href: string }) => <span>redirect:{href}</span>,
  router: { replace: vi.fn(), push: vi.fn(), setParams: vi.fn() },
  Stack: { Screen: ({ options }: { options: { headerRight?: () => ReactNode } }) => options.headerRight?.() },
}));
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(), useOutboxOrders: () => null }));
vi.mock('@tallyui/pos', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tallyui/pos')>();
  return { ...actual, useStoreSettings: vi.fn(), useCameraScan: vi.fn(actual.useCameraScan),
    useRegisterSession: vi.fn(actual.useRegisterSession) };
});
vi.mock('../lib/store-settings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn(),
}));
vi.mock('../lib/closure-print', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/closure-print')>(), printXReport: vi.fn().mockResolvedValue(undefined),
}));

const settings: StoreSettings = { storeName: 'Test shop', currency: 'EUR', location: { id: 'loc', name: 'Main', countryCode: 'dk' } };
const pricing: PricingSettings = { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 } };
const shirt = { id: 'shirt', title: 'Shirt', status: 'published',
  variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] };
const button = (name: string | RegExp) => screen.getByRole('button', { name });
// v2's cart foot (TallyUI 3.18.0): Checkout opens the tender on Cash through the gate; the Card terminal tile then
// takes the whole balance, as the cart's old Card terminal button did.
const checkoutButton = () => screen.getByTestId('cart-checkout');
async function payByCard() { await act(async () => { fireEvent.click(checkoutButton()); }); pickMethod('external'); await act(async () => { take(); }); }
// v2's header state: wide beside the store and register name (row 09a.3), on a phone before the avatar (row 17a).
const headerState = () => screen.queryByTestId('header-register-state')?.textContent ?? null;

let sequence = 0;
let storageData: Map<string, string>;
let baseUrl: string;
let store: Awaited<ReturnType<typeof openOrderStore>>;
let record: ReturnType<typeof vi.fn<(order: PosOrder) => Promise<void>>>;

beforeEach(async () => {
  setWindowWidth(1280, 800);
  const data = storageData = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  baseUrl = `https://register-${++sequence}.test`;
  saveCachedSettings(localStorage, baseUrl, settings);
  saveSession(localStorage, { baseUrl, email: 'admin@store.test',
    token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature` });
  capabilities.mockResolvedValue(undefined);
  vi.mocked(fetchStoreSettings).mockResolvedValue(settings);
  vi.mocked(useStoreSettings).mockReturnValue({ state: 'ready', settings: pricing, refresh: () => {} });
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [shirt], state: 'synced', error: null, lastSyncedAt: null,
    stockOverlay: undefined, lastStockCheckAt: null, reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
  store = await openOrderStore(baseUrl);
  record = vi.fn(async (order: PosOrder) => { await store.orders.insert(order); });
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, state: { pending: 0, sending: false }, recent: [], savesInFlight: 0, stuckCommandIds: [],
    record, flush: vi.fn().mockResolvedValue(undefined), requeue: vi.fn().mockResolvedValue(0), discard: vi.fn(), markAttentionHandled: vi.fn().mockResolvedValue(true), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn().mockResolvedValue(false) });
});
afterEach(async () => {
  cleanup();
  await store.close();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

/** The mounted SessionProvider's own value: its signOut and signIn change the store under RegisterProvider. */
let signedIn!: ReturnType<typeof useSession>;
function SessionProbe() {
  signedIn = useSession();
  return null;
}
async function mount() {
  await act(async () => {
    render(<SessionProvider><SessionProbe /><RegisterProvider orders={store.orders} deviceId="test-device"><ProductsScreen /></RegisterProvider><PortalHost /></SessionProvider>);
  });
}
const sessions = () => registerCollections(store.orders).sessions;
/** With a session open, v2's one sheet (row 09c.5): the header entry (wide "Register ›", a phone the avatar, or the given
 * entry) opens the user sheet, whose "Pay in · Pay out · Close register" row opens the panel. */
async function openPanel(phone = false, entry?: HTMLElement) {
  fireEvent.click(entry ?? await (phone ? screen.findByTestId('user-menu') : screen.findByRole('button', { name: 'Open register panel' })));
  fireEvent.click(await screen.findByTestId('cashier-sheet-drawer'));
  return within(await screen.findByTestId('register-panel'));
}
/** The panel's Close register: RegisterCount replaces the cart. */
async function startCount(phone = false) {
  const panel = await openPanel(phone);
  await act(async () => { fireEvent.click(panel.getByTestId('register-panel-close')); });
  return within(await screen.findByTestId('register-count'));
}
async function closeWith(count: ReturnType<typeof within>, cash: string) {
  fireEvent.change(count.getByTestId('count-amount'), { target: { value: cash } });
  await act(async () => { fireEvent.click(count.getByTestId('count-close')); });
}

describe('pay in / pay out amounts (keypad and typed)', () => {
  beforeEach(async () => { await openTestRegister(store.orders, baseUrl); });

  it('pay in opens inside the register panel and Back returns to it (AD1 t2)', async () => {
    await mount();
    const panel = await openPanel();
    fireEvent.click(panel.getByTestId('register-panel-paid-in'));
    const body = within(panel.getByTestId('register-panel-body'));
    const sheet = within(body.getByTestId('movement-sheet'));
    expect(panel.queryByTestId('register-panel-sales-count')).toBeNull();
    fireEvent.click(sheet.getByTestId('movement-back'));
    expect(screen.queryByTestId('movement-sheet')).toBeNull();
    expect(panel.getByTestId('register-panel-paid-in')).toBeTruthy();
    expect(await registerCollections(store.orders).movements.find().exec()).toHaveLength(0);
  });

  it.each([
    ['paid_in', 'keypad', '5', 'Put €5.00 in', 500, '€105.00'],
    ['paid_in', 'keypad', '2.50', 'Put €2.50 in', 250, '€102.50'],
    ['paid_in', 'typed', '5', 'Put €5.00 in', 500, '€105.00'],
    ['paid_in', 'typed', '2.50', 'Put €2.50 in', 250, '€102.50'],
    ['paid_in', 'keypad', '0', 'Put cash in', null, '€100.00'],
    ['paid_in', 'typed', '0', 'Put cash in', null, '€100.00'],
    ['paid_in', 'empty', '', 'Put cash in', null, '€100.00'],
    ['paid_out', 'keypad', '5', 'Take €5.00 out', 500, '€95.00'],
    ['paid_out', 'keypad', '2.50', 'Take €2.50 out', 250, '€97.50'],
    ['paid_out', 'typed', '5', 'Take €5.00 out', 500, '€95.00'],
    ['paid_out', 'typed', '2.50', 'Take €2.50 out', 250, '€97.50'],
    ['paid_out', 'keypad', '0', 'Take cash out', null, '€100.00'],
    ['paid_out', 'typed', '0', 'Take cash out', null, '€100.00'],
    ['paid_out', 'empty', '', 'Take cash out', null, '€100.00'],
    ['paid_out', 'keypad', '150', 'Take €150.00 out', 15000, '-€50.00'],
    ['paid_out', 'typed', '150', 'Take €150.00 out', 15000, '-€50.00'],
  ] as const)('%s via %s "%s"', async (type, entry, amount, label, amountMinor, expected) => {
    await mount();
    const panel = await openPanel();
    fireEvent.click(panel.getByTestId(type === 'paid_in' ? 'register-panel-paid-in' : 'register-panel-paid-out'));
    const sheet = within(await screen.findByTestId('movement-sheet'));
    if (entry === 'keypad') {
      for (const key of amount) fireEvent.click(sheet.getByTestId(`movement-keypad-key-${key === '.' ? 'decimal' : key}`));
    } else if (entry === 'typed') {
      fireEvent.change(sheet.getByTestId('movement-amount'), { target: { value: amount } });
    }
    fireEvent.click(sheet.getByTestId(type === 'paid_in' ? 'movement-reason-float' : 'movement-reason-supplier'));
    const confirm = sheet.getByTestId('movement-confirm');
    expect(confirm.textContent).toBe(label);
    expect(confirm.getAttribute('aria-disabled') === 'true').toBe(amountMinor === null);
    await act(async () => { fireEvent.click(confirm); });
    if (type === 'paid_out' && amountMinor === 15000) {
      expect(sheet.getByTestId('movement-overdraw')).toBeTruthy();
      expect(await registerCollections(store.orders).movements.find().exec()).toHaveLength(0);
      await act(async () => { fireEvent.click(confirm); });
    }
    const rows = await registerCollections(store.orders).movements.find().exec();
    expect(rows.map((row) => ({ type: row.type, amountMinor: row.amountMinor })))
      .toEqual(amountMinor === null ? [] : [{ type, amountMinor }]);
    if (amountMinor === null) fireEvent.click(sheet.getByTestId('movement-back'));
    await waitFor(() => expect(panel.getByTestId('register-panel-expected').textContent).toBe(`Expected in the drawer${expected}`));
  });

  it('lets the keypad and typing edit the same amount', async () => {
    await mount();
    const panel = await openPanel();
    fireEvent.click(panel.getByTestId('register-panel-paid-in'));
    const sheet = within(await screen.findByTestId('movement-sheet'));
    const field = sheet.getByTestId('movement-amount') as HTMLInputElement;
    const confirm = sheet.getByTestId('movement-confirm');
    fireEvent.click(sheet.getByTestId('movement-reason-float'));
    fireEvent.change(field, { target: { value: '2' } });
    fireEvent.click(sheet.getByTestId('movement-keypad-key-5'));
    expect(field.value).toBe('25');
    expect(confirm.textContent).toBe('Put €25.00 in');
    fireEvent.click(sheet.getByTestId('movement-keypad-key-backspace'));
    expect(field.value).toBe('2');
    expect(confirm.textContent).toBe('Put €2.00 in');
    await act(async () => { fireEvent.click(confirm); });
    expect(await registerCollections(store.orders).movements.find().exec()).toMatchObject([{ type: 'paid_in', amountMinor: 200 }]);
  });

  it('records a keypad Pay in at phone width', async () => {
    setWindowWidth(390, 844);
    await mount();
    const panel = await openPanel(true);
    fireEvent.click(panel.getByTestId('register-panel-paid-in'));
    const sheet = within(await screen.findByTestId('movement-sheet'));
    const keypad = within(sheet.getByTestId('movement-keypad'));
    fireEvent.click(keypad.getByTestId('movement-keypad-key-5'));
    fireEvent.click(sheet.getByTestId('movement-reason-float'));
    await act(async () => { fireEvent.click(sheet.getByTestId('movement-confirm')); });
    expect(await registerCollections(store.orders).movements.find().exec()).toMatchObject([{ type: 'paid_in', amountMinor: 500 }]);
  });

  it('shows neither a keypad nor an amount on No sale', async () => {
    await mount();
    const panel = await openPanel();
    fireEvent.click(panel.getByTestId('register-panel-no-sale'));
    const sheet = within(await screen.findByTestId('movement-sheet'));
    expect(sheet.queryByTestId('movement-keypad')).toBeNull();
    expect(sheet.queryByTestId('movement-amount')).toBeNull();
  });

  it.each(['paid-in', 'paid-out'])('shows every keypad key on %s', async (type) => {
    await mount();
    const panel = await openPanel();
    fireEvent.click(panel.getByTestId(`register-panel-${type}`));
    const sheet = within(await screen.findByTestId('movement-sheet'));
    const keypad = within(sheet.getByTestId('movement-keypad'));
    for (const key of [...'0123456789', 'decimal', 'backspace']) {
      expect(keypad.getByTestId(`movement-keypad-key-${key}`)).toBeTruthy();
    }
  });
});

describe('the register on the sale screen', () => {
  it('shows the picker while unbound; a pick binds it and shows the open card; opening with a float shows the cart and the bar', async () => {
    await mount();
    expect(await screen.findByTestId('register-picker')).toBeTruthy();
    expect(headerState()).toBe('Choose register');
    await act(async () => { fireEvent.click(screen.getByTestId('register-picker-row-register-1')); });
    expect(await screen.findByTestId('open-register-card')).toBeTruthy();
    expect(screen.queryByTestId('register-picker')).toBeNull();
    const bound = (await readRegister(sessions()))!.stores[baseUrl];
    expect([bound.register_id, bound.register_name]).toEqual(['register-1', 'Register 1']);
    await waitFor(() => expect(headerState()).toBe('Closed'));

    fireEvent.change(screen.getByTestId('open-register-amount'), { target: { value: '100.00' } });
    await act(async () => { fireEvent.click(screen.getByTestId('open-register-button')); });
    await waitFor(() => expect(screen.queryByTestId('open-register-card')).toBeNull());
    expect(screen.getByText('Tap a product to start a sale')).toBeTruthy();
    expect(screen.queryByTestId('register-bar')).toBeNull(); // wide has no strip under the header
    expect(headerState()).toBeNull();
    expect(button('Open register panel')).toBeTruthy();
    const [row] = (await sessions().find().exec()).map((doc) => doc.toJSON());
    expect(row).toMatchObject({ register_id: 'register-1', status: 'open', counted_float_minor: 10000, opened_by: 'admin@store.test' });
  });

  /** The next read of the register document, which a choice starts with, waits until it is refused. */
  function holdNextPick() {
    let refuse!: () => void;
    vi.spyOn(sessions(), 'getLocal').mockReturnValueOnce(new Promise((_, reject) => { refuse = () => reject(new Error('storage unavailable')); }));
    return () => act(async () => refuse());
  }
  const tapRegister = () => fireEvent.click(screen.getByTestId('register-picker-row-register-1'));
  async function letGo() {
    await act(async () => { await unbindRegister(sessions(), baseUrl); });
    expect(await screen.findByTestId('register-picker')).toBeTruthy();
    expect(screen.queryByTestId('register-pick-error')).toBeNull();
  }

  it('says when a register could not be chosen, until the next tap', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await mount();
      const picker = await screen.findByTestId('register-picker');
      await act(async () => { const refuse = holdNextPick(); tapRegister(); await refuse(); });
      const line = screen.getByTestId('register-pick-error');
      expect(line.textContent).toBe("Couldn't choose the register. Try again.");
      expect(line.getAttribute('role')).toBe('alert');
      expect(line.compareDocumentPosition(picker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(warn).toHaveBeenCalledWith('Could not bind the register:', expect.any(Error));
      // The next tap takes the line away before its own outcome is known; refused too, the line is back.
      const refuse = holdNextPick();
      act(tapRegister);
      expect(screen.queryByTestId('register-pick-error')).toBeNull();
      expect(screen.getByTestId('register-picker')).toBeTruthy();
      await refuse();
      expect(screen.getByTestId('register-pick-error')).toBeTruthy();
      await act(async () => { tapRegister(); });
      expect(await screen.findByTestId('open-register-card')).toBeTruthy();
      expect(screen.queryByTestId('register-pick-error')).toBeNull();
      await letGo();
    } finally { warn.mockRestore(); }
  });

  it.each(['first', 'last'])('keeps quiet about a refused tap (the %s of two) once the other one chose the register', async (refused) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await mount();
      await screen.findByTestId('register-picker');
      if (refused === 'last') act(tapRegister);
      const refuse = holdNextPick();
      act(tapRegister);
      if (refused === 'first') act(tapRegister);
      expect(await screen.findByTestId('open-register-card')).toBeTruthy();
      await refuse();
      expect(warn).toHaveBeenCalledWith('Could not bind the register:', expect.any(Error));
      expect(screen.queryByTestId('register-pick-error')).toBeNull();
      await letGo();
    } finally { warn.mockRestore(); }
  });

  it('says under the picker that the register can be changed later only when there is another to change to', async () => {
    await mount();
    await screen.findByTestId('register-picker');
    expect(screen.queryByTestId('register-picker-switch-hint')).toBeNull();
    cleanup();
    DEFAULT_REGISTERS.push({ id: 'register-2', name: 'Register 2' });
    try {
      await mount();
      await screen.findByTestId('register-picker-row-register-2');
      expect(screen.getByTestId('register-picker-switch-hint')).toBeTruthy();
    } finally {
      DEFAULT_REGISTERS.pop();
    }
  });

  describe("the registers' states on the picker", () => {
    type Answer = () => Response | Promise<Response>;
    const state = (status: string, lastClosureNumber = 0): Answer => () => Response.json({ counters: { lastClosureNumber }, session: { id: 's1', status } });
    /** The store's answers by register id; returns the ids asked for, in order. */
    function stubStates(answers: Record<string, Answer>) {
      const asked: string[] = [];
      vi.stubGlobal('fetch', async (url: string | URL | Request) => {
        const id = String(url).split(`${baseUrl}/tally/v1/registers/`)[1];
        if (id) asked.push(id);
        return answers[id]?.() ?? Response.json({}, { status: 404 });
      });
      return asked;
    }
    const row = (id = 'register-1') => screen.getByTestId(`register-picker-row-${id}-status`).textContent;
    const settle = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 20); }); });
    const hold = () => {
      let answer!: (response: Response) => void;
      const response = new Promise<Response>((resolve) => { answer = resolve; });
      return { ask: () => response, answer: (from: Answer) => act(async () => { answer(await from()); }) };
    };

    it('R1, R5: says "Not opened" until the store says open; an open register can still be picked', async () => {
      const held = hold();
      const asked = stubStates({ 'register-1': held.ask });
      await mount();
      await screen.findByTestId('register-picker');
      expect(row()).toBe('Not opened');
      await held.answer(state('open', 12));
      await waitFor(() => expect(row()).toBe('Open'));
      expect(asked).toEqual(['register-1']);
      await act(async () => { tapRegister(); });
      expect(await screen.findByTestId('open-register-card')).toBeTruthy();
    });

    it('R2: names the last closure of a closed register', async () => {
      stubStates({ 'register-1': state('closed', 12) });
      await mount();
      await screen.findByTestId('register-picker');
      await waitFor(() => expect(row()).toBe('Closed · last closure #12'));
    });

    it('R3: keeps "Not opened" without a connection, and a pick binds', async () => {
      const asked = stubStates({ 'register-1': () => { throw new TypeError('Failed to fetch'); } });
      await mount();
      await screen.findByTestId('register-picker');
      await settle();
      expect([asked, row()]).toEqual([['register-1'], 'Not opened']);
      expect(screen.queryByRole('alert')).toBeNull();
      await act(async () => { tapRegister(); });
      expect(await screen.findByTestId('open-register-card')).toBeTruthy();
    });

    it('R4: shows the one state the store gave when the other register fails', async () => {
      DEFAULT_REGISTERS.push({ id: 'register-2', name: 'Register 2' });
      try {
        const asked = stubStates({ 'register-1': () => Response.json({}, { status: 500 }), 'register-2': state('counting') });
        await mount();
        await waitFor(() => expect(row('register-2')).toBe('Counting'));
        expect([asked, row()]).toEqual([['register-1', 'register-2'], 'Not opened']);
      } finally {
        DEFAULT_REGISTERS.pop();
      }
    });

    it('keeps the states of two registers apart', async () => {
      DEFAULT_REGISTERS.push({ id: 'register-2', name: 'Register 2' });
      try {
        stubStates({ 'register-1': state('closed', 12), 'register-2': state('open') });
        await mount();
        await waitFor(() => expect([row(), row('register-2')]).toEqual(['Closed · last closure #12', 'Open']));
      } finally {
        DEFAULT_REGISTERS.pop();
      }
    });

    it('R6: asks nothing while a register is bound', async () => {
      const asked = stubStates({ 'register-1': state('open') });
      await bindRegister(sessions(), baseUrl, DEFAULT_REGISTERS[0]);
      await mount();
      await screen.findByTestId('open-register-card');
      await settle();
      expect(asked).toEqual([]);
    });

    it('R7: asks again when the picker comes back, and an answer to the earlier one changes nothing', async () => {
      const first = hold(), second = hold(), asks = [first.ask, second.ask];
      const asked = stubStates({ 'register-1': () => asks.shift()!() });
      await mount();
      await screen.findByTestId('register-picker');
      await act(async () => { tapRegister(); });
      await screen.findByTestId('open-register-card');
      await letGo();
      expect(asked).toEqual(['register-1', 'register-1']);
      await first.answer(state('open'));
      await settle();
      expect(row()).toBe('Not opened');
      await second.answer(state('closed', 12));
      await waitFor(() => expect(row()).toBe('Closed · last closure #12'));
    });

    it('shows no state of one store for another: signed out and in elsewhere, the late answer changes nothing', async () => {
      const held = hold(), other = `https://register-${++sequence}.test`;
      saveCachedSettings(localStorage, other, settings);
      const asked: string[] = [];
      vi.stubGlobal('fetch', async (url: string | URL | Request) => {
        const { origin, pathname } = new URL(String(url));
        if (pathname === '/auth/user/emailpass') return Response.json({ token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature` });
        if (pathname === '/admin/users/me') return Response.json({ user: { id: 'u1', email: 'admin@store.test' } });
        if (pathname === '/tally/v1/info') return Response.json({ contracts: {}, pluginContract: 1 });
        if (pathname === '/tally/v1/registers/register-1') asked.push(origin);
        return origin === baseUrl && pathname === '/tally/v1/registers/register-1' ? held.ask() : Response.json({}, { status: 404 });
      });
      await mount();
      await screen.findByTestId('register-picker');
      await act(async () => { signedIn.signOut(); });
      await act(async () => { await signedIn.signIn(other, 'admin@store.test', 'secret'); });
      await screen.findByTestId('register-picker');
      await held.answer(state('open'));
      await settle();
      expect([asked, row()]).toEqual([[baseUrl, other], 'Not opened']);
    });
  });

  it.each([['unbound', 'register-picker'], ['bound, not open', 'open-register-card']])(
    'while %s, taps and scans still add to the cart, and Checkout refuses above it without starting the tender',
    async (state, gate) => {
      if (state !== 'unbound') await bindRegister(sessions(), baseUrl, { id: 'register-1', name: 'Register 1' });
      await mount();
      const card = await screen.findByTestId(gate);
      fireEvent.click(screen.getByTestId('product-tile-Shirt'));
      const search = screen.getByRole('searchbox');
      fireEvent.change(search, { target: { value: 'BLUE' } });
      fireEvent.keyDown(search, { key: 'Enter' });
      expect(cartLineCells('Shirt')).toEqual(['2', 'Shirt', '€12.00', '€24.00']);
      for (let tap = 0; tap < 2; tap++) {
        await act(async () => { fireEvent.click(checkoutButton()); });
        expect(screen.getByRole('alert').textContent).toBe(OPEN_TO_PAY);
        expect(screen.queryByRole('button', { name: /Complete sale|Payment approved on terminal/ })).toBeNull();
        // Checkout is the only way into the tender, so its Card terminal tile can't be reached either.
        expect(screen.queryByTestId('tender-method-external')).toBeNull();
        // Above the cart, which is still there to use.
        expect(card.compareDocumentPosition(checkoutButton()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      }
      expect(record).not.toHaveBeenCalled();
    });

  it('stamps a completed sale with the open session, and the panel counts it', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    await screen.findByRole('button', { name: 'Open register panel' });
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: session.id, totalMinor: 1500 }));
    expect(record.mock.calls[0][0]).not.toHaveProperty('lateSessionId');
    await act(async () => { fireEvent.click(button('New sale')); });
    const panel = await openPanel();
    await waitFor(() => expect(panel.getByTestId('register-panel-session-sales').textContent).toMatch(/1 sale$/));
  });

  it('shows the register name and prints an X-report for the open session and its sales count', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    await screen.findByRole('button', { name: 'Open register panel' });
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
    await act(async () => { fireEvent.click(button('New sale')); });
    const panel = await openPanel();
    expect(panel.getByTestId('register-panel-title').textContent).toBe('Register 1');
    // v2's opener ends the header line in place of "Cashier": the session's opener, here the signed-in cashier.
    expect(panel.getByTestId('register-panel-description').textContent).toMatch(/ · admin@store\.test$/);
    expect(panel.getByTestId('register-panel-opened-by').textContent).toMatch(/^opened \d{2}:\d{2} by/);
    await waitFor(() => expect(panel.getByTestId('register-panel-session-sales').textContent).toMatch(/1 sale$/));
    await act(async () => { fireEvent.click(panel.getByTestId('register-panel-print')); });
    expect(printXReport).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ session, salesCount: 1, openedByName: 'admin@store.test', movements: [] }));
  });

  it('hands the X-report the cash movements, and no opener when the session has none', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    const { movements, closures: closureRows } = registerCollections(store.orders);
    await recordMovement(sessions(), movements, closureRows, { sessionId: session.id, type: 'paid_in', amountMinor: 500, reason: 'Change', actor: 'admin@store.test' });
    await (await sessions().findOne(session.id).exec())!.incrementalPatch({ opened_by: null });
    await mount();
    const panel = await openPanel();
    await waitFor(() => expect(panel.getByTestId('register-panel-expected').textContent).toContain('€105.00'));
    await act(async () => { fireEvent.click(panel.getByTestId('register-panel-print')); });
    expect(printXReport).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ openedByName: null,
      movements: [expect.objectContaining({ session_id: session.id, type: 'paid_in', amountMinor: 500, reason: 'Change' })] }));
  });

  it('records a paid in of 5.00 from the panel, and Undo voids it', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const panel = await openPanel();
    fireEvent.click(panel.getByTestId('register-panel-paid-in'));
    const sheet = within(await screen.findByTestId('movement-sheet'));
    fireEvent.change(sheet.getByTestId('movement-amount'), { target: { value: '5.00' } });
    fireEvent.change(sheet.getByTestId('movement-reason'), { target: { value: 'Change' } });
    expect(sheet.getByTestId('movement-confirm').textContent).toBe('Put €5.00 in');
    await act(async () => { fireEvent.click(sheet.getByTestId('movement-confirm')); });
    await waitFor(() => expect(screen.queryByTestId('movement-sheet')).toBeNull());
    const { movements } = registerCollections(store.orders);
    const [paidIn] = (await movements.find().exec()).map((doc) => doc.toJSON());
    expect(paidIn).toMatchObject({ session_id: session.id, type: 'paid_in', amountMinor: 500, reason: 'Change', created_by: 'admin@store.test' });
    fireEvent.click(panel.getByTestId('register-panel-expected'));
    const row = await panel.findByTestId(`movement-row-${paidIn.id}`);
    expect(row.textContent).toBe('Change');
    expect(row.parentElement!.textContent).toContain('€5.00');
    await act(async () => { fireEvent.click(panel.getByTestId(`movement-void-${paidIn.id}`)); });
    await waitFor(() => expect(panel.queryByTestId(`movement-row-${paidIn.id}`)).toBeNull());
    const rows = (await movements.find().exec()).map((doc) => doc.toJSON());
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.type === 'void')).toMatchObject({ voids: paidIn.id, amountMinor: 500 });
  });

  it('an applied cash refund of 5.00 in the open session takes 5.00 off expected cash (ADR 0026)', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const panel = await openPanel();
    await waitFor(() => expect(panel.getByTestId('register-panel-expected').textContent).toContain('€100.00'));
    // Stored as TallyUI's submitOrderRefund stores an applied answer: the envelope it sent, status applied, the result.
    const at = '2026-09-28T10:00:00.000Z';
    const envelope = { id: 'command-1', type: 'order.refund' as const, version: 1 as const, createdAt: at, deviceId: 'test-device', attempt: 1,
      payload: { clientRefundId: 'refund-1', orderId: 'order_1', clientOrderId: 'sale-1', lines: [{ orderLineId: 'line_1', quantity: 1, restock: true }],
        shippingMinor: 0, adjustmentMinor: 0, totalMinor: 500, destination: 'cash' as const, reason: 'Damaged', registerId: 'register-1',
        sessionId: session.id, createdAt: at } };
    await act(async () => {
      await refundsCollection(store.orders)!.insert({ id: 'refund-1', commandId: envelope.id, orderId: 'order_1', sessionId: session.id,
        registerId: 'register-1', envelope, status: 'applied', duplicate: false, createdAt: at, updatedAt: at,
        result: { totalMinor: 500, byMethod: { cash: 500 }, refunds: [{ id: 'ref_1', paymentId: 'pay_1', totalMinor: 500, state: 'succeeded' }] } });
    });
    await waitFor(() => expect(panel.getByTestId('register-panel-expected').textContent).toContain('€95.00'));
  });

  it('warns silently for a short wedge SKU without adding it or clearing search', async () => {
    saveScannerSettings(localStorage, baseUrl, { ...DEFAULT_SCANNER_SETTINGS, minChars: 5 });
    await openTestRegister(store.orders, baseUrl);
    await mount();
    const search = await screen.findByRole('searchbox') as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'Sh' } });
    act(() => { search.blur(); });
    const feedback = vi.spyOn(scanFeedback, 'playScanFeedback');
    try {
      for (const key of [...'BLUE', 'Enter']) fireEvent.keyDown(document.body, { key });
      expect(await screen.findByText('Barcode scanned: BLUE')).toBeTruthy();
      expect(screen.getByText('Barcode must be at least 5 characters long')).toBeTruthy();
      expect(screen.getByTestId('cart-empty')).toBeTruthy();
      expect(search.value).toBe('Sh');
      expect(feedback).not.toHaveBeenCalled();
    } finally { feedback.mockRestore(); }
  });

  it('warns for every short camera decode', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await screen.findByRole('searchbox');
    const camera = vi.mocked(useCameraScan).mock.results.at(-1)!.value;
    for (const code of ['12', '34']) {
      act(() => { camera.offer(code); });
      expect(screen.getByText(`Barcode scanned: ${code}`)).toBeTruthy();
      expect(screen.getByText('Barcode must be at least 3 characters long')).toBeTruthy();
    }
  });

  it('while counting, a short camera decode shows the drawer notice', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await startCount();
    const camera = vi.mocked(useCameraScan).mock.results.at(-1)!.value;
    act(() => { camera.offer('12'); });
    expect(screen.getByTestId('scan-toast').textContent).toBe(COUNTING_DRAWER);
  });

  it.each(['BLUE', 'NOPE1'])('while counting, refuses the wedge scan %s with failure feedback and no cart line', async (code) => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await startCount();
    act(() => { (document.activeElement as HTMLElement | null)?.blur(); });
    const feedback = vi.spyOn(scanFeedback, 'playScanFeedback');
    try {
      const target = document.activeElement ?? document.body;
      for (const key of code) fireEvent.keyDown(target, { key });
      fireEvent.keyDown(target, { key: 'Enter' });
      expect((await screen.findByTestId('scan-toast')).textContent).toBe(COUNTING_DRAWER);
      expect(feedback).toHaveBeenCalledWith(expect.anything(), 'failure');
      expect(feedback).not.toHaveBeenCalledWith(expect.anything(), 'success');
    } finally { feedback.mockRestore(); }
    await act(async () => { fireEvent.click(screen.getByTestId('count-back')); });
    expect(await screen.findByTestId('cart-empty')).toBeTruthy();
  });

  it.each(['BLUE', 'NOPE1'])('while counting, search Enter on %s shows the drawer notice and adds nothing', async (code) => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await startCount();
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: code } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(screen.getByTestId('scan-toast').textContent).toBe(COUNTING_DRAWER);
    await act(async () => { fireEvent.click(screen.getByTestId('count-back')); });
    expect(await screen.findByTestId('cart-empty')).toBeTruthy();
  });

  it('while counting, the product side is dimmed and taps and scans add nothing until Back to selling', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await startCount();
    const banner = screen.getByTestId('price-check-banner');
    expect(banner.textContent).toBe(COUNTING_DRAWER);
    expect(screen.getByTestId('catalogue-rows').contains(banner)).toBe(true);
    const catalogue = screen.getByTestId('catalogue-area');
    expect(catalogue.contains(banner)).toBe(true);
    expect(catalogue.getAttribute('aria-disabled')).toBe('true');
    expect(getComputedStyle(catalogue).opacity).toBe('0.5');
    expect(getComputedStyle(catalogue).pointerEvents).toBe('none');
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'BLUE' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    await act(async () => { fireEvent.click(screen.getByTestId('count-back')); });
    await waitFor(() => expect(screen.queryByTestId('register-count')).toBeNull());
    expect(screen.getByTestId('cart-empty')).toBeTruthy();
    expect(screen.queryByTestId('price-check-banner')).toBeNull();
    expect(screen.queryByTestId('catalogue-rows')).toBeNull();
    expect(getComputedStyle(catalogue).opacity).toBe('1');
    expect(catalogue.getAttribute('aria-disabled')).not.toBe('true');
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
  });

  it('Close register starts counting, which shows the count until Back to selling', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await startCount();
    expect(screen.queryByTestId('cart-empty')).toBeNull();
    await waitFor(() => expect(headerState()).toBe('Counting'));
    await act(async () => { fireEvent.click(screen.getByTestId('count-back')); });
    await waitFor(() => expect(screen.queryByTestId('register-count')).toBeNull());
    expect(screen.getByTestId('cart-empty')).toBeTruthy(); // the empty cart is back (it draws no Checkout)
    expect((await sessions().find().exec())[0].status).toBe('open');
  });

  it('starts the count directly from the sign-out confirm', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Open register panel' }));
    fireEvent.click(await screen.findByTestId('cashier-sheet-sign-out'));
    await act(async () => { fireEvent.click(screen.getByTestId('switch-confirm-close-register')); });
    expect(await screen.findByTestId('register-count')).toBeTruthy();
    expect(screen.queryByTestId('register-panel')).toBeNull();
    await waitFor(() => expect(headerState()).toBe('Counting'));
    expect((await sessions().find().exec())[0].status).toBe('counting');
  });

  it('names the open register in the count heading', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const count = await startCount();
    const register = DEFAULT_REGISTERS.find(({ id }) => id === session.register_id)!;
    expect(count.getByRole('heading').textContent).toBe(`Close ${register.name}`);
  });

  it('shows the store, opening time, shift duration and cashier in the count description', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', name: 'Ann Archer',
      token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature` });
    await mount();
    const count = await startCount();
    const description = count.getByTestId('count-description').textContent!;
    const duration = description.split(' · ')[2];
    expect(duration).toMatch(/^\d+ m$|^\d+ h \d+ m$/);
    const since = formatClosureDate(session.opened_at_gmt, closureContext(pricing.currency, { name: settings.storeName })).time;
    const cashier = signedIn.session!;
    expect(description.split(' · ').pop()).toBe('Ann Archer');
    expect(description).toBe([settings.storeName, `open since ${since}`, duration, cashier.name || cashier.email].join(' · '));
  });

  it('updates the shift age without losing the counted amount and stops ticking on cancel', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    await screen.findByRole('button', { name: 'Open register panel' });
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const cleared = vi.spyOn(globalThis, 'clearInterval');
    try {
      vi.setSystemTime(Date.parse(session.opened_at_gmt) + 5 * 60_000);
      const before = vi.getTimerCount();
      const count = await startCount();
      expect(count.getByTestId('count-description').textContent!.split(' · ')[2]).toBe('5 m');
      fireEvent.change(count.getByTestId('count-amount'), { target: { value: '90.00' } });
      act(() => { vi.advanceTimersByTime(60_000); });
      expect(screen.getByTestId('count-description').textContent!.split(' · ')[2]).toBe('6 m');
      expect((screen.getByTestId('count-amount') as HTMLInputElement).value).toBe('90.00');
      expect(vi.getTimerCount()).toBe(before + 1);
      const tick = intervals.mock.calls.findIndex(([, ms]) => ms === SHIFT_TICK_MS);
      const id = intervals.mock.results[tick].value;
      expect(cleared).not.toHaveBeenCalledWith(id);
      await act(async () => { fireEvent.click(count.getByTestId('count-cancel')); });
      await waitFor(() => expect(screen.queryByTestId('register-count')).toBeNull());
      expect(cleared).toHaveBeenCalledWith(id);
      // Returning to the cart starts the open-sale tabs' own interval.
      cleanup();
      expect(vi.getTimerCount()).toBe(before);
    } finally {
      intervals.mockRestore();
      cleared.mockRestore();
      vi.useRealTimers();
    }
  });

  it('returns to selling with the session open when the cashier cancels the count', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const count = await startCount();
    await act(async () => { fireEvent.click(count.getByTestId('count-cancel')); });
    await waitFor(() => expect(screen.queryByTestId('register-count')).toBeNull());
    expect(screen.getByTestId('cart-empty')).toBeTruthy();
    expect((await sessions().findOne(session.id).exec())!.status).toBe('open');
  });

  /** Holds each `backToSelling()` until it is settled, counts the calls, and can show the till's session under another id. */
  function holdBackToSelling() {
    const useReal = vi.mocked(useRegisterSession).getMockImplementation()!;
    const held: { fail: () => void; store: () => void }[] = [];
    const shown: { id?: string } = {};
    vi.mocked(useRegisterSession).mockImplementation((...args) => {
      const register = useReal(...args);
      const backToSelling = async () => {
        await new Promise<void>((resolve, reject) => { held.push({ store: resolve, fail: () => reject(new Error('Storage is full')) }); });
        return register.actions.backToSelling();
      };
      return { ...register, session: register.session && shown.id ? { ...register.session, id: shown.id } : register.session,
        actions: { ...register.actions, backToSelling } };
    });
    return { held, shown, restore: () => { vi.mocked(useRegisterSession).mockImplementation(useReal); } };
  }
  const locked = (id: string) => screen.getByTestId(id).getAttribute('aria-disabled') === 'true';
  const expectLocked = (now: boolean) => waitFor(() => expect([locked('count-close'), locked('count-cancel')]).toEqual([now, now]));

  it('locks the count while Cancel is being stored, takes no second Cancel, and frees the count when it fails', async () => {
    await openTestRegister(store.orders, baseUrl);
    const back = holdBackToSelling();
    try {
      await mount();
      const count = await startCount();
      fireEvent.change(count.getByTestId('count-amount'), { target: { value: '90.00' } });
      await expectLocked(false);
      // Twice before the first press is drawn, then once more on the locked button.
      await act(async () => { for (let press = 0; press < 2; press++) fireEvent.click(count.getByTestId('count-cancel')); });
      expect(back.held).toHaveLength(1);
      await expectLocked(true);
      await act(async () => { fireEvent.click(count.getByTestId('count-cancel')); });
      expect(back.held).toHaveLength(1);
      expect(screen.queryByTestId('count-cancel-error')).toBeNull();
      await act(async () => { back.held[0].fail(); });
      expect((await screen.findByTestId('count-cancel-error')).textContent).toBe("Couldn't go back to selling. Try again.");
      await expectLocked(false);
      expect((count.getByTestId('count-amount') as HTMLInputElement).value).toBe('90.00');
      await act(async () => { fireEvent.click(count.getByTestId('count-cancel')); });
      expect(back.held).toHaveLength(2);
      expect(screen.queryByTestId('count-cancel-error')).toBeNull();
    } finally { back.restore(); }
  });

  it('a count opened after a stored Cancel, or for another session during one, is not locked', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    const back = holdBackToSelling();
    try {
      await mount();
      const first = await startCount();
      await act(async () => { fireEvent.click(first.getByTestId('count-cancel')); });
      await act(async () => { back.held[0].store(); });
      await waitFor(() => expect(screen.queryByTestId('register-count')).toBeNull());
      const count = await startCount();
      fireEvent.change(count.getByTestId('count-amount'), { target: { value: '90.00' } });
      await expectLocked(false);
      await act(async () => { fireEvent.click(count.getByTestId('count-cancel')); });
      expect(back.held).toHaveLength(2);
      await expectLocked(true);
      back.shown.id = 'session-2';
      // Any stored change makes the till read its session again.
      await act(async () => { await (await sessions().findOne(session.id).exec())!.incrementalPatch({ count_note: 'x' }); });
      await expectLocked(false);
    } finally { back.restore(); }
  });

  // v2's amber "carts still open" line on the count (row 09e.2): a warning only, never a gate on Close.
  it('with an empty cart and nothing parked, the count shows no open-carts warning', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await startCount();
    expect(screen.queryByTestId('count-open-carts')).toBeNull();
  });

  it('with a parked sale and a sale in progress, the count warns of 2 open carts after its amount, and Close still closes', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    await screen.findByRole('button', { name: 'Open register panel' });
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await act(async () => { fireEvent.click(screen.getByTestId('new-sale-tab')); });
    await waitFor(() => expect(screen.getAllByTestId(/^open-sale-tab-.*-who$/)).toHaveLength(1));
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    const count = await startCount();
    const warning = await screen.findByTestId('count-open-carts');
    expect(warning.textContent).toBe('2 carts still open · they stay open after the close');
    expect(warning.getAttribute('role')).toBe('alert');
    expect(count.getByTestId('count-notices').contains(warning)).toBe(true);
    expect(count.getByTestId('count-amount').compareDocumentPosition(warning) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await closeWith(count, '100.00');
    await screen.findByTestId('closure-sheet');
    expect((await sessions().findOne(session.id).exec())!.status).toBe('closed');
  });

  it('with one sale in progress and nothing parked, the count warns of 1 open cart', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await screen.findByRole('button', { name: 'Open register panel' });
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await startCount();
    expect((await screen.findByTestId('count-open-carts')).textContent).toBe('1 cart still open · it stays open after the close');
  });

  it('shows no unsent-sales note when the session has no sales', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await startCount();
    expect(screen.queryByTestId('count-unsent-sales')).toBeNull();
  });

  it('shows two pending sales after the count amount without an alert, and Close still closes', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    await screen.findByRole('button', { name: 'Open register panel' });
    for (let sale = 0; sale < 2; sale++) {
      fireEvent.click(screen.getByTestId('product-tile-Shirt'));
      await payByCard();
      await act(async () => { fireEvent.click(button('New sale')); });
    }
    const count = await startCount();
    const note = await screen.findByTestId('count-unsent-sales');
    expect(note.textContent).toBe('2 sales not yet on the server — the closure will record them');
    expect(note.hasAttribute('role')).toBe(false);
    expect(count.getByTestId('count-notices').contains(note)).toBe(true);
    expect(count.getByTestId('count-amount').compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await closeWith(count, '100.00');
    await screen.findByTestId('closure-sheet');
    expect((await sessions().findOne(session.id).exec())!.status).toBe('closed');
  });

  it("with an unsent sale and an open cart, the count lists unsent first, then open carts (v2's order)", async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    await screen.findByRole('button', { name: 'Open register panel' });
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
    await act(async () => { fireEvent.click(button('New sale')); });
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    const count = await startCount();
    const notices = within(await count.findByTestId('count-notices'));
    const unsent = await notices.findByTestId('count-unsent-sales');
    const openCarts = await notices.findByTestId('count-open-carts');
    expect(unsent.compareDocumentPosition(openCarts) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await closeWith(count, '100.00');
    await screen.findByTestId('closure-sheet');
    expect((await sessions().findOne(session.id).exec())!.status).toBe('closed');
  });

  it('removes applied sales from the note and ignores a refused sale and a pending sale of another session', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await screen.findByRole('button', { name: 'Open register panel' });
    for (let sale = 0; sale < 2; sale++) {
      fireEvent.click(screen.getByTestId('product-tile-Shirt'));
      await payByCard();
      await act(async () => { fireEvent.click(button('New sale')); });
    }
    const [first, second] = await store.orders.find().exec();
    await act(async () => {
      await store.orders.insert({ ...first.toMutableJSON(), id: 'other-sale', sessionId: 'other-session', syncStatus: 'pending' });
      await store.orders.insert({
        ...first.toMutableJSON(),
        id: 'rejected-sale',
        syncStatus: 'rejected',
        error: { code: 'invalid', message: 'Unknown variant' },
      });
      await first.incrementalPatch({ syncStatus: 'applied' });
    });
    await startCount();
    expect((await screen.findByTestId('count-unsent-sales')).textContent).toBe('1 sale not yet on the server — the closure will record it');
    await act(async () => { await second.incrementalPatch({ syncStatus: 'applied' }); });
    await waitFor(() => expect(screen.queryByTestId('count-unsent-sales')).toBeNull());
  });
});

// Registers part B (ADR 0018): the count, the closure sheet, the last closure's figures and the approval gate.
describe('closing the register', () => {
  it("the closure sheet after a close is v2's right-hand sheet (AD1 t3)", async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await closeWith(await startCount(), '100.00');
    const sheet = within(await screen.findByTestId('closure-sheet'));
    expect(sheet.getByTestId('closure-title').textContent).toBe('Closure #1 written');
    expect(sheet.queryByTestId('closure-number')).toBeNull();
    expect(within(sheet.getByTestId('closure-body')).getByTestId('closure-variance-cash')).toBeTruthy();
  });

  it('closing from the side panel shows the session and other tenders on the closure sheet (U2, TU#2458)', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
    await act(async () => { fireEvent.click(button('New sale')); });
    await closeWith(await startCount(), '100.00');
    const sheet = within(await screen.findByTestId('closure-sheet'));
    expect(sheet.getByTestId('closure-session')).toBeTruthy();
    expect(sheet.getByTestId('closure-other-tenders')).toBeTruthy();
  });

  it("on the web, the closure sheet's Print closure prints the closure in a frame, not the app", async () => {
    document.getElementById(PRINT_FRAME_ID)?.remove();
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await closeWith(await startCount(), '100.00');
    const sheet = within(await screen.findByTestId('closure-sheet'));
    const appPrint = vi.spyOn(window, 'print').mockImplementation(() => {});
    await act(async () => { fireEvent.click(sheet.getByTestId('closure-print')); });
    const frame = document.getElementById(PRINT_FRAME_ID) as HTMLIFrameElement;
    const print = vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => {});
    await waitFor(() => {
      expect(print).toHaveBeenCalledOnce();
      expect(appPrint).not.toHaveBeenCalled();
      expect(frame.contentDocument!.querySelector('h2')?.textContent).toBe('Z report · Closure #1');
      expect(frame.contentDocument!.querySelector('h1')?.textContent).toBe('Test shop');
      const registerRow = Array.from(frame.contentDocument!.querySelectorAll('tr')).find((tr) => tr.querySelector('th')?.textContent === 'Register');
      expect(registerRow?.querySelector('td')?.textContent).toBe('Register 1');
      expect(sheet.queryByTestId('closure-print-error')).toBeNull();
      expect(sheet.getByTestId('closure-print').textContent).toBe('Print closure');
    });
    appPrint.mockRestore();
  });

  it("the last closure's Print closure prints that closure", async () => {
    document.getElementById(PRINT_FRAME_ID)?.remove();
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await closeWith(await startCount(), '100.00');
    await act(async () => { fireEvent.click(await screen.findByTestId('closure-done')); });
    fireEvent.click(await screen.findByRole('button', { name: 'Open register panel' }));
    const sheet = within(await screen.findByTestId('last-closure'));
    await act(async () => { fireEvent.click(sheet.getByTestId('last-closure-print')); });
    const frame = document.getElementById(PRINT_FRAME_ID) as HTMLIFrameElement;
    const print = vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => {});
    await waitFor(() => {
      expect(print).toHaveBeenCalledOnce();
      expect(frame.contentDocument!.querySelector('h2')?.textContent).toBe('Z report · Closure #1');
      const salesRow = Array.from(frame.contentDocument!.querySelectorAll('tr')).find((tr) => tr.querySelector('th')?.textContent === 'Sales');
      expect(salesRow?.querySelector('td')?.textContent).toBe(sheet.getByTestId('last-closure-sales').textContent);
      expect(sheet.getByTestId('last-closure-print').textContent).toBe('Print closure');
    });
  });

  it('the last closure sheet puts Print closure and Done in one row, and Done closes it', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await closeWith(await startCount(), '100.00');
    await act(async () => { fireEvent.click(await screen.findByTestId('closure-done')); });
    fireEvent.click(await screen.findByRole('button', { name: 'Open register panel' }));
    const sheet = within(await screen.findByTestId('last-closure'));
    const print = sheet.getByTestId('last-closure-print');
    const done = sheet.getByTestId('last-closure-done');
    // jsdom does not apply the Button variant classes, so the proof here is the layout: one row, Print then Done.
    expect(print.parentElement).toBe(done.parentElement);
    expect(print.compareDocumentPosition(done) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(done);
    await waitFor(() => expect(screen.queryByTestId('last-closure')).toBeNull());
  });

  it('a failed print shows why under the last closure, and the sheet stays open', async () => {
    document.getElementById(PRINT_FRAME_ID)?.remove();
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await closeWith(await startCount(), '100.00');
    await act(async () => { fireEvent.click(await screen.findByTestId('closure-done')); });
    fireEvent.click(await screen.findByRole('button', { name: 'Open register panel' }));
    const sheet = within(await screen.findByTestId('last-closure'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await act(async () => { fireEvent.click(sheet.getByTestId('last-closure-print')); });
    const frame = document.getElementById(PRINT_FRAME_ID) as HTMLIFrameElement;
    vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => { throw new Error('boom'); });
    await waitFor(() => {
      expect(sheet.getByTestId('last-closure-print-error').textContent).toBe(PRINT_FAILED);
      expect(screen.getByTestId('last-closure')).toBeTruthy();
      expect(sheet.getByTestId('last-closure-print').textContent).toBe('Print closure');
    });
    warn.mockRestore();
  });

  const PASSWORD = 'manager-secret-7';
  const TOKEN = 'approver-token-xyz';
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  /** A stand-in Medusa: a current plugin's info (the gate's contract read, the sign-in's probe), emailpass and /admin/users/me. */
  function stubMedusa(signIn: () => Response | Promise<Response> = () => json({ token: TOKEN })) {
    const fetch = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path === '/auth/user/emailpass') return signIn();
      if (path === '/tally/v1/info') return json({ contracts: {}, pluginContract: 1 });
      if (path === '/admin/users/me') return json({ user: { id: 'user_mgr', first_name: 'Mia', last_name: 'Manager', email: 'mia@store.test' } });
      return json({}, 404);
    });
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }
  const closures = async () => (await registerCollections(store.orders).closures.find().exec()).map((doc) => doc.toJSON());
  const stored = async (id: string) => (await sessions().findOne(id).exec())!.toJSON();
  async function approveAs(email: string, password: string) {
    const dialog = within(await screen.findByTestId('approval-dialog'));
    fireEvent.change(dialog.getByTestId('approval-email'), { target: { value: email } });
    fireEvent.change(dialog.getByTestId('approval-password'), { target: { value: password } });
    await act(async () => { fireEvent.click(dialog.getByTestId('approval-approve')); });
    return dialog;
  }

  it('an admin-rejected cash sale leaves the Z and expected cash; a standing cash sale stays (TU 6.13.0, item 6)', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await screen.findByRole('button', { name: 'Open register panel' });
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await act(async () => { fireEvent.click(checkoutButton()); });
    pickMethod('cash');
    await act(async () => { take(); });
    const sale = record.mock.calls[0][0];
    await act(async () => {
      await store.orders.insert({ ...sale, id: 'rejected-sale', syncStatus: 'rejected',
        payments: sale.payments.map((payment, index) => ({ ...payment, id: `rejected-payment-${index}` })),
        error: { code: 'platform_error', message: 'Refused', data: { platformCode: 'TALLY_ADMIN_REJECTED' } },
      });
    });
    // No rejected sale + refund test: an admin reject cancels the Medusa order, and tally-order-refund refuses a cancelled order.
    await act(async () => { fireEvent.click(button('New sale')); });
    const panel = await openPanel();
    expect(panel.getByTestId('register-panel-session-sales').textContent).toMatch(/1 sale$/);
    expect(panel.getByTestId('register-panel-expected').textContent).toContain('€115.00');
    fireEvent.click(panel.getByTestId('register-panel-dismiss'));
    await closeWith(await startCount(), '115.00');
    const [closure] = await closures();
    expect(closure).toMatchObject({ breakdowns: { transaction_count: 1 }, period_sales_total_minor: 1500,
      expected: { cash: 11500 }, variance: { cash: 0 } });
  });

  it('under the threshold: the count closes, the closure sheet shows, and Done brings back the open card prefilled with the count', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    const count = await startCount();
    fireEvent.change(count.getByTestId('count-amount'), { target: { value: '100.00' } });
    // Not blind: the live variance line and the sheet's figures show.
    expect(count.getByTestId('count-expected').textContent).toBe('€100.00');
    expect(count.getByTestId('count-result-word').textContent).toBe('Exact');
    expect(count.getByTestId('count-variance').textContent).toBe('€0.00');
    await act(async () => { fireEvent.click(count.getByTestId('count-close')); });
    const sheet = within(await screen.findByTestId('closure-sheet'));
    expect(sheet.getByTestId('closure-title').textContent).toBe('Closure #1 written');
    expect(sheet.getByTestId('closure-figures')).toBeTruthy();
    expect(screen.queryByTestId('approval-dialog')).toBeNull();
    expect(screen.queryByTestId('closure-approved-by')).toBeNull();
    const [closure] = await closures();
    expect(closure).toMatchObject({ number: 1, counted: { cash: 10000 }, variance: { cash: 0 } });
    expect(closure.breakdowns).toMatchObject({ approved_by: null, register_name: 'Register 1', closed_by_name: 'admin@store.test' });
    await act(async () => { fireEvent.click(sheet.getByTestId('closure-done')); });
    await waitFor(() => expect(screen.queryByTestId('closure-sheet')).toBeNull());
    expect((screen.getByTestId('open-register-amount') as HTMLInputElement).value).toBe('100.00');
    expect(screen.getByTestId('cart-empty')).toBeTruthy(); // the empty cart, below the open card
  });

  it('over the threshold, the hook\'s own gate (RegisterApprovalRequiredError) is the count\'s refusal, and nothing is written', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const count = await startCount();
    fireEvent.change(count.getByTestId('count-amount'), { target: { value: '100.00' } });
    // A paid in lands in storage before the count renders it: the count sees exact, closeSession reads €10.00 short.
    await act(async () => {
      await registerCollections(store.orders).movements.insert({ id: 'raced-paid-in', session_id: session.id, type: 'paid_in',
        amountMinor: 1000, reason: 'Raced', created_at_gmt: new Date().toISOString(), created_by: 'admin@store.test' });
      fireEvent.click(count.getByTestId('count-close'));
    });
    expect((await screen.findByTestId('count-manager-line')).textContent).toBe(APPROVAL_REQUIRED_TEXT);
    expect(screen.queryByTestId('approval-dialog')).toBeNull();
    expect(await closures()).toEqual([]);
    expect(await stored(session.id)).toMatchObject({ status: 'counting' });
  });

  it('over the threshold, a manager\'s login approves: the close completes with approved_by frozen, and neither the password nor the token is kept', async () => {
    const fetch = stubMedusa();
    const logged = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method));
    const cashier = localStorage.getItem('medusapos.session');
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    await closeWith(await startCount(), '90.00');
    const dialog = within(await screen.findByTestId('approval-dialog'));
    expect(dialog.getByRole('heading').textContent).toBe('Manager approval');
    // The line of context directly under the title (the reviewer, 2026-09-28).
    const context = dialog.getByTestId('approval-context');
    expect(context.textContent).toBe("This count is over the threshold. A manager's admin login approves it.");
    const body = dialog.getByTestId('approval-body');
    expect(dialog.getByRole('heading').nextElementSibling).toBe(body);
    expect(body.firstElementChild!.firstElementChild).toBe(context);
    await approveAs('mia@store.test', PASSWORD);
    // TallyUI's ClosureSheet shows the approver itself (#174).
    const sheet = within(await screen.findByTestId('closure-sheet'));
    expect(sheet.getByTestId('closure-approved-by').textContent).toBe('Approved by Mia Manager');
    expect(screen.queryByTestId('approval-dialog')).toBeNull();
    const [closure] = await closures();
    expect(closure).toMatchObject({ counted: { cash: 9000 }, variance: { cash: -1000 } });
    expect(closure.breakdowns).toMatchObject({ approved_by: 'user_mgr', approved_by_name: 'Mia Manager' });
    expect(await stored(session.id)).toMatchObject({ status: 'closed', approved_by: 'user_mgr', closed_by: 'admin@store.test' });
    // The approver signed in beside the cashier, never instead: the cashier's session and token are untouched.
    expect(localStorage.getItem('medusapos.session')).toBe(cashier);
    expect(JSON.parse(cashier!).token).not.toBe(TOKEN);
    // Only the approver's id and name are kept, for a resumed close.
    expect(JSON.parse(localStorage.getItem(`medusapos.approvers.${baseUrl}`)!)).toEqual({ user_mgr: 'Mia Manager' });
    // The password went only in the sign-in's body; neither it nor the approver's token is logged, stored or in a URL.
    const emailpass = fetch.mock.calls.filter(([url]) => String(url).endsWith('/auth/user/emailpass'));
    expect(emailpass).toHaveLength(1);
    expect(JSON.parse(String(emailpass[0][1]!.body))).toEqual({ email: 'mia@store.test', password: PASSWORD });
    const text = (value: unknown) => { try { return value instanceof Error ? `${value.message} ${value.stack}` : JSON.stringify(value) ?? String(value); } catch { return String(value); } };
    const everything = [
      ...logged.flatMap((spy) => spy.mock.calls.flat().map(text)),
      ...[...storageData.entries()].flat(),
      JSON.stringify(await closures()), JSON.stringify((await sessions().find().exec()).map((doc) => doc.toJSON())),
      ...fetch.mock.calls.map(([url]) => String(url)), window.location.href,
    ].join('\n');
    expect(everything).not.toContain(PASSWORD);
    expect(everything).not.toContain(TOKEN);

    fireEvent.click(screen.getByTestId('closure-done'));
    fireEvent.click(await screen.findByRole('button', { name: 'Open register panel' }));
    const figures = within(await screen.findByTestId('last-closure'));
    expect(figures.getByTestId('last-closure-approved-by').textContent).toBe('Approved by Mia Manager');
    expect(figures.getByTestId('last-closure-variance-cash').textContent).toBe('Short €10.00');
  });

  it('a wrong password keeps the dialog open with its message and an empty password; Cancel then leaves the count as it was', async () => {
    stubMedusa(() => json({ message: 'Invalid email or password' }, 401));
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const count = await startCount();
    await closeWith(count, '90.00');
    const dialog = await approveAs('mia@store.test', 'wrong-password');
    expect((await dialog.findByTestId('approval-error')).textContent).toBe("That email and password didn't work.");
    expect((dialog.getByTestId('approval-password') as HTMLInputElement).value).toBe('');
    expect(await closures()).toEqual([]);
    expect(await stored(session.id)).toMatchObject({ status: 'counting' });
    await act(async () => { fireEvent.click(dialog.getByTestId('approval-cancel')); });
    expect(screen.queryByTestId('approval-dialog')).toBeNull();
    expect(count.getByTestId('count-manager-line').textContent).toBe('Approval was not granted. The count is unchanged.');
    expect((count.getByTestId('count-amount') as HTMLInputElement).value).toBe('90.00');
    expect(await closures()).toEqual([]);
  });

  it.each(['the catalogue is offline', 'the sign-in cannot reach the backend'])(
    'when %s, approval says to connect or count again, with only Cancel, which leaves the count unchanged', async (why) => {
      const fetch = stubMedusa(() => { throw new TypeError('Failed to fetch'); });
      if (why === 'the catalogue is offline') {
        vi.mocked(useReplicatedProducts).mockReturnValue({ products: [shirt], state: 'offline', error: null, lastSyncedAt: null,
          stockOverlay: undefined, lastStockCheckAt: null, reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
      }
      const session = await openTestRegister(store.orders, baseUrl);
      await mount();
      const count = await startCount();
      await closeWith(count, '90.00');
      const dialog = why === 'the catalogue is offline'
        ? within(await screen.findByTestId('approval-dialog')) : await approveAs('mia@store.test', PASSWORD);
      expect((await dialog.findByTestId('approval-offline')).textContent).toBe(APPROVE_OFFLINE);
      expect(dialog.queryByTestId('approval-approve')).toBeNull();
      expect(dialog.queryByTestId('approval-password')).toBeNull();
      expect(dialog.getAllByRole('button').map((element) => element.textContent)).toEqual(['Cancel']);
      // At mount, only the gate's plugin-contract read and the till's terminal read fetch /info; no sign-in is tried.
      if (why === 'the catalogue is offline') expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/tally/v1/info', '/tally/v1/info']);
      await act(async () => { fireEvent.click(dialog.getByTestId('approval-cancel')); });
      expect(count.getByTestId('count-manager-line').textContent).toBe('Approval was not granted. The count is unchanged.');
      expect((count.getByTestId('count-amount') as HTMLInputElement).value).toBe('90.00');
      expect(await stored(session.id)).toMatchObject({ status: 'counting' });
      expect(await closures()).toEqual([]);
    });

  it.each([1280, 360])('at %i, a close interrupted after the session closed (a restart) shows RegisterColumn\'s Finish closing card, which writes the stored count with the kept approver name', async (width) => {
    setWindowWidth(width);
    const session = await openTestRegister(store.orders, baseUrl);
    await startCounting(sessions(), session.id);
    await closeSession(sessions(), session.id, { counted: { cash: 9000 }, closedBy: 'admin@store.test', approvedBy: 'user_mgr' });
    rememberApprover(localStorage, baseUrl, 'user_mgr', 'Mia Manager');
    await mount();
    // On a phone the cart view opens for it by itself.
    const finish = within(await screen.findByTestId('register-column-finish-close'));
    if (width === 360) expect(screen.getByRole('tab', { name: /^Cart/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByTestId('open-register-card')).toBeNull();
    await act(async () => { fireEvent.click(finish.getByTestId('register-column-finish-close-button')); });
    const sheet = within(await screen.findByTestId('closure-sheet'));
    expect(sheet.getByTestId('closure-approved-by').textContent).toBe('Approved by Mia Manager');
    expect(sheet.getByTestId('closure-counted-cash').textContent).toBe('€90.00');
    const [closure] = await closures();
    expect(closure).toMatchObject({ counted: { cash: 9000 }, variance: { cash: -1000 } });
    expect(closure.breakdowns).toMatchObject({ approved_by: 'user_mgr', approved_by_name: 'Mia Manager' });
    fireEvent.click(screen.getByTestId('closure-done'));
    expect(await screen.findByTestId('open-register-card')).toBeTruthy();
    expect(screen.queryByTestId('register-column-finish-close')).toBeNull();
  });

  it('the last closure\'s figures come from the frozen closure, unchanged by a sale stamped to its session afterwards', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    // A paid in that stands, and a paid out undone (its void row), both on the Z.
    const { movements, closures: closureRows } = registerCollections(store.orders);
    await recordMovement(sessions(), movements, closureRows, { sessionId: session.id, type: 'paid_in', amountMinor: 500, reason: 'Float top-up', actor: 'admin@store.test' });
    const paidOut = await recordMovement(sessions(), movements, closureRows, { sessionId: session.id, type: 'paid_out', amountMinor: 200, reason: 'Stamps', actor: 'admin@store.test' });
    await voidMovement(sessions(), movements, paidOut.id, 'admin@store.test', closureRows);
    await mount();
    await screen.findByRole('button', { name: 'Open register panel' });
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
    await act(async () => { fireEvent.click(button('New sale')); });
    await closeWith(await startCount(), '105.00');
    await act(async () => { fireEvent.click(await screen.findByTestId('closure-done')); });
    // A sale stamped to the closed session after its close (a raced stamp): a live recompute would count it.
    await act(async () => { await store.orders.insert({ ...record.mock.calls[0][0], id: 'raced-sale' }); });
    fireEvent.click(await screen.findByRole('button', { name: 'Open register panel' }));
    const figures = within(await screen.findByTestId('last-closure'));
    const [closure] = await closures();
    const when = (value: string) => formatClosureDate(value, { timezone: 'device', locale: 'en-GB' }).datetime;
    expect(figures.getByRole('heading').textContent).toBe('Last closure · Closure #1');
    expect(figures.getByTestId('last-closure-opened').textContent).toBe(when(closure.opened_at));
    expect(figures.getByTestId('last-closure-closed').textContent).toBe(when(closure.closed_at));
    expect(when(closure.closed_at)).not.toBe('');
    expect(figures.getByTestId('last-closure-sales').textContent).toBe('€15.00');
    expect(figures.getByTestId('last-closure-float').textContent).toBe('€100.00');
    expect(figures.getByTestId('last-closure-expected-cash').textContent).toBe('€105.00');
    expect(figures.getByTestId('last-closure-counted-cash').textContent).toBe('€105.00');
    expect(figures.getByTestId('last-closure-variance-cash').textContent).toBe('Exact');
    // The card sale is no cash sale; it shows under Other tenders, uncounted.
    expect(figures.getByTestId('last-closure-cash-sales').textContent).toBe('€0.00');
    expect(figures.queryByTestId('last-closure-cash-refunds')).toBeNull();
    const otherTenders = within(figures.getByTestId('last-closure-other-tenders'));
    expect(otherTenders.getByTestId('last-closure-other-external').textContent).toBe('€15.00');
    expect(otherTenders.getByTestId('last-closure-other-external').parentElement!.firstChild!.textContent).toBe('Card terminal');
    expect(figures.queryByTestId('last-closure-counted-external')).toBeNull();
    // Each movement is a row (label, then amount and reason); the order is the closure's row order.
    const movementRows = within(figures.getByTestId('last-closure-movements'));
    for (const [label, value] of [['Paid in', '€5.00 · Float top-up'], ['Paid out', '€2.00 · Stamps · undone'], ['Void', '€2.00 · Stamps']]) {
      expect(movementRows.getByText(value).parentElement!.firstChild!.textContent).toBe(label);
    }
    expect(movementRows.getAllByText(/^€/)).toHaveLength(3);
    expect(figures.queryByTestId('last-closure-tax-rounding-note')).toBeNull();
    expect(figures.getByTestId('last-closure-unsynced').textContent).toBe('1 sale not sent yet · €15.00');
    expect(figures.queryByTestId('last-closure-approved-by')).toBeNull();
    fireEvent.click(figures.getByTestId('last-closure-done'));
    await waitFor(() => expect(screen.queryByTestId('last-closure')).toBeNull());
  });

  it("the last closure shows TallyUI's tax-rounding note when the session's sales used more than one rounding method", async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
    await act(async () => { fireEvent.click(button('New sale')); });
    await closeWith(await startCount(), '100.00');
    await act(async () => { fireEvent.click(await screen.findByTestId('closure-done')); });
    const [closure] = await closures();
    await act(async () => {
      await (await registerCollections(store.orders).closures.findOne(closure.id).exec())!.incrementalPatch({
        breakdowns: { ...closure.breakdowns, tax_rounding_mixed: true },
      });
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Open register panel' }));
    const figures = within(await screen.findByTestId('last-closure'));
    expect(figures.getByTestId('last-closure-tax-rounding-note').textContent).toBe(TAX_ROUNDING_MIXED_NOTE);
  });

  it("the last closure shows the frozen cash sales and refunds, and each other tender's recorded amount with its count", async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await payByCard();
    await act(async () => { fireEvent.click(button('New sale')); });
    await closeWith(await startCount(), '100.00');
    await act(async () => { fireEvent.click(await screen.findByTestId('closure-done')); });
    const [closure] = await closures();
    await act(async () => {
      await (await registerCollections(store.orders).closures.findOne(closure.id).exec())!.incrementalPatch({
        breakdowns: { ...closure.breakdowns, payment_methods: { cash: { sales_minor: 2500, refunds_minor: 600 }, external: { sales_minor: 1500, refunds_minor: 0 } } },
        counted: { ...closure.counted, external: 1500 },
        expected: { ...closure.expected, external: 1500 },
        variance: { ...closure.variance, external: 0 },
      });
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Open register panel' }));
    const figures = within(await screen.findByTestId('last-closure'));
    const context = closureContext('EUR', { name: 'Store' });
    const report = buildClosureDocument((await closures())[0] as Closure, context);
    expect(report.closure.breakdowns.payment_methods).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: 'cash', name: 'Cash' }), expect.objectContaining({ method: 'external', name: 'Card terminal' }),
    ]));
    expect(figures.getByTestId('last-closure-cash-sales').textContent).toBe('€25.00');
    expect(figures.getByTestId('last-closure-cash-refunds').textContent).toBe(context.formatMoney('-6.00'));
    const other = within(figures.getByTestId('last-closure-other-tenders'));
    expect(other.getByTestId('last-closure-other-external').textContent).toBe('€15.00');
    expect(other.getByTestId('last-closure-other-external').parentElement!.firstChild!.textContent).toBe('Card terminal');
    expect(other.getByTestId('last-closure-counted-external').textContent).toBe('€15.00');
    expect(other.getByTestId('last-closure-variance-external').textContent).toBe('Exact');
  });

  it('at 360, Close register shows the count in the cart view, even with an empty cart', async () => {
    setWindowWidth(360);
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await startCount(true);
    expect(screen.getByRole('tab', { name: /^Cart/ }).getAttribute('aria-selected')).toBe('true');
    await waitFor(() => expect(headerState()).toBe('Counting'));
  });

  // #89 review, MAJOR 1.
  it('a hung approval never locks the count: Cancel refuses at once, and a success that arrives later closes nothing', async () => {
    let answer!: (response: Response) => void;
    stubMedusa(() => new Promise<Response>((resolve) => { answer = resolve; }));
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const count = await startCount();
    await closeWith(count, '90.00');
    const dialog = await approveAs('mia@store.test', PASSWORD);
    expect(dialog.getByTestId('approval-approve').textContent).toBe('Checking…');
    await act(async () => { fireEvent.click(dialog.getByTestId('approval-cancel')); });
    expect(screen.queryByTestId('approval-dialog')).toBeNull();
    expect(count.getByTestId('count-manager-line').textContent).toBe('Approval was not granted. The count is unchanged.');
    expect((count.getByTestId('count-amount') as HTMLInputElement).value).toBe('90.00');
    await act(async () => { answer(json({ token: TOKEN })); await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(await closures()).toEqual([]);
    expect(await stored(session.id)).toMatchObject({ status: 'counting' });
    expect(localStorage.getItem(`medusapos.approvers.${baseUrl}`)).toBeNull();
  });

  /** Every hold's release, run after each test (before the store closes) even when it failed: a held closure write
   *  left behind keeps TallyUI's module-level in-flight close stuck, and later tests would join it. */
  const holds: (() => void)[] = [];
  afterEach(async () => {
    for (const release of holds.splice(0)) release();
    // Two macrotasks for the released writes to settle before the file's afterEach closes the store.
    await act(async () => { for (let turn = 0; turn < 2; turn++) await new Promise((resolve) => setTimeout(resolve, 0)); });
  });
  /** Holds every closure insert until `release()` (twice is harmless): the session is closed in storage, its closure
   *  not yet written. With `failure`, the held write then fails with it. */
  function holdClosureWrites(failure?: string) {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    holds.push(release);
    let waiting = 0;
    registerCollections(store.orders).closures.preInsert(async () => {
      waiting++;
      await held;
      if (failure) throw new Error(failure);
    }, false);
    return { release, waiting: () => waiting };
  }
  /** Records whether RegisterColumn's Finish closing card ever renders, however briefly. */
  function watchForFinishCard() {
    let seen = false;
    const check = () => { if (document.querySelector('[data-testid="register-column-finish-close"]')) seen = true; };
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true });
    return { seen: () => { check(); return seen; }, stop: () => observer.disconnect() };
  }

  // #89 review, MINORS 3 and 4: the count's own close masks the card while its closure writes and just after.
  it('while the count\'s own closure is written, the Finish closing card never shows, and exactly one closure is written', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const count = await startCount();
    const hold = holdClosureWrites();
    const card = watchForFinishCard();
    try {
      await closeWith(count, '100.00');
      await waitFor(() => expect(hold.waiting()).toBe(1));
      await waitFor(async () => expect(await stored(session.id)).toMatchObject({ status: 'closed' }));
      // Long enough for the closed session to reach the render.
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
      expect(screen.getByTestId('register-count')).toBeTruthy();
      await act(async () => { hold.release(); });
      await screen.findByTestId('closure-sheet');
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
      expect(card.seen()).toBe(false);
    } finally { card.stop(); }
    expect(await closures()).toHaveLength(1);
  });

  it('at 1280, the count description stays visible while the closure is being written', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const count = await startCount();
    const hold = holdClosureWrites();
    await closeWith(count, '100.00');
    await waitFor(() => expect(hold.waiting()).toBe(1));
    await waitFor(async () => expect(await stored(session.id)).toMatchObject({ status: 'closed' }));
    expect(count.getByTestId('count-description').textContent?.trim()).toBeTruthy();
    await act(async () => { hold.release(); });
    await screen.findByTestId('closure-sheet');
  });

  it('at 360, Cancel shows its failure after returning to the cart during a close', async () => {
    setWindowWidth(360);
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const count = await startCount(true);
    const hold = holdClosureWrites();
    await closeWith(count, '100.00');
    await waitFor(() => expect(hold.waiting()).toBe(1));
    await waitFor(async () => expect(await stored(session.id)).toMatchObject({ status: 'closed' }));
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'Products' })); });
    expect(screen.queryByTestId('register-count')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /^Cart/ })); });
    const remounted = within(await screen.findByTestId('register-count'));
    await act(async () => { fireEvent.click(remounted.getByTestId('count-cancel')); });
    expect((await screen.findByTestId('count-cancel-error')).textContent).toBe("Couldn't go back to selling. Try again.");
    await act(async () => { hold.release(); });
    await screen.findByTestId('closure-sheet');
  });

  // #89 review, MINOR 5: the close's state lives in RegisterProvider, not in the cart view.
  it('at 360, leaving the cart view mid-close keeps the close: its sheet still shows, and one closure is written', async () => {
    setWindowWidth(360);
    await openTestRegister(store.orders, baseUrl);
    await mount();
    const count = await startCount(true);
    const hold = holdClosureWrites();
    await closeWith(count, '100.00');
    await waitFor(() => expect(hold.waiting()).toBe(1));
    // The Products tab unmounts the cart view, and the gate with it.
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'Products' })); });
    expect(screen.queryByTestId('register-count')).toBeNull();
    await act(async () => { hold.release(); });
    const sheet = within(await screen.findByTestId('closure-sheet'));
    expect(sheet.getByTestId('closure-title').textContent).toBe('Closure #1 written');
    expect(await closures()).toHaveLength(1);
    fireEvent.click(sheet.getByTestId('closure-done'));
    await waitFor(() => expect(screen.queryByTestId('closure-sheet')).toBeNull());
  });

  // #89 review, MINOR 6.
  it('a count close whose closure write fails shows why above TallyUI\'s Finish closing card, once; the card shows its own run\'s error, then completes it', async () => {
    const failures = ['Storage is full', 'Storage is still full'];
    registerCollections(store.orders).closures.preInsert(() => {
      const failure = failures.shift();
      if (failure) throw new Error(failure);
    }, false);
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await closeWith(await startCount(), '100.00');
    const card = await screen.findByTestId('register-column-finish-close');
    const error = screen.getByTestId('close-error');
    expect(error.textContent).toContain('Storage is full');
    expect(error.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // TallyUI's card shows only its own run's error, so the count's is shown once, by the app.
    expect(within(card).queryByTestId('register-column-finish-close-error')).toBeNull();
    // The card's own failed run: its error in the card, and the app's line gone, so again only once.
    await act(async () => { fireEvent.click(within(card).getByTestId('register-column-finish-close-button')); });
    await waitFor(() => expect(within(card).getByTestId('register-column-finish-close-error').textContent).toContain('Storage is still full'));
    expect(screen.queryByTestId('close-error')).toBeNull();
    expect(screen.getAllByText(/Storage is/)).toHaveLength(1);
    await act(async () => { fireEvent.click(within(card).getByTestId('register-column-finish-close-button')); });
    expect(within(await screen.findByTestId('closure-sheet')).getByTestId('closure-title').textContent).toBe('Closure #1 written');
    expect(screen.queryByTestId('close-error')).toBeNull();
    expect(await closures()).toHaveLength(1);
  });

  it.each(['invalid_session_transition:closed->closed', ''])('a count close that fails with %j says to press Finish closing', async (message) => {
    registerCollections(store.orders).closures.preInsert(() => { throw new Error(message); }, false);
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await closeWith(await startCount(), '100.00');
    await screen.findByTestId('register-column-finish-close');
    expect(screen.getByTestId('close-error').textContent).toBe("The close didn't finish. Press Finish closing.");
  });

  /** Signs out, then in to `target`: another store bound to the same register (so it sees the same session and
   *  closures), or the same store again; RegisterProvider stays mounted, as on native. */
  async function switchStore(target: 'another store' | 'the same store') {
    const other = target === 'the same store' ? baseUrl : `https://register-${++sequence}.test`;
    if (other !== baseUrl) {
      saveCachedSettings(localStorage, other, settings);
      await bindRegister(sessions(), other, { id: 'register-1', name: 'Register 1' });
    }
    stubMedusa(() => json({ token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature` }));
    await act(async () => { signedIn.signOut(); });
    expect(signedIn.session).toBeNull();
    await act(async () => { await signedIn.signIn(other, 'admin@store.test', PASSWORD); });
    expect(signedIn.session?.baseUrl).toBe(other);
  }
  const TARGETS = ['another store', 'the same store'] as const;

  // A close's state is reset on a change of store or a sign-out (Register part B follow-ups).
  it.each(TARGETS)('a count close\'s error is reset: signed out and in to %s, its Finish closing card shows without it', async (target) => {
    registerCollections(store.orders).closures.preInsert(() => { throw new Error('Storage is full'); }, false);
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await closeWith(await startCount(), '100.00');
    await screen.findByTestId('register-column-finish-close');
    expect(screen.getByTestId('close-error').textContent).toContain('Storage is full');
    await switchStore(target);
    await screen.findByTestId('register-column-finish-close');
    expect(screen.queryByTestId('close-error')).toBeNull();
  });

  it.each(TARGETS)('a shown closure sheet is reset: signed out and in to %s, its open card shows without it', async (target) => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await closeWith(await startCount(), '100.00');
    await screen.findByTestId('closure-sheet');
    await switchStore(target);
    await screen.findByTestId('open-register-card');
    // Long enough for the store's last closure (the same row) to reach the render.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
    expect(screen.queryByTestId('closure-sheet')).toBeNull();
  });

  it.each(TARGETS)('a close that settles after signing out and in to %s shows no closure sheet', async (target) => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    const count = await startCount();
    const hold = holdClosureWrites();
    await closeWith(count, '100.00');
    await waitFor(() => expect(hold.waiting()).toBe(1));
    await switchStore(target);
    await act(async () => { hold.release(); });
    await waitFor(async () => expect(await closures()).toHaveLength(1));
    // Long enough for the settled close to reach the render.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
    expect(screen.queryByTestId('closure-sheet')).toBeNull();
  });

  // #142 review: the error path's twin; for the same store only the turn, not the store tag, hides the error.
  it.each(TARGETS)('a count close whose write fails after signing out and in to %s shows no close error', async (target) => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    const count = await startCount();
    const hold = holdClosureWrites('Storage is full');
    await closeWith(count, '100.00');
    await waitFor(() => expect(hold.waiting()).toBe(1));
    await switchStore(target);
    await act(async () => { hold.release(); });
    // The close has failed once its Finish closing card shows (the session closed, no longer closing).
    await screen.findByTestId('register-column-finish-close');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
    expect(screen.queryByTestId('close-error')).toBeNull();
    expect(await closures()).toEqual([]);
  });
});

// The Front desk's review (2026-09-28): the state is never a dead label; a phone has no register row of its own (row 17a).
describe('the register control', () => {
  it.each([
    ['shows Overdue and offers to close an empty register after the reminder time', 11, true],
    ['does not show Overdue for a register opened after the reminder time', 13, false],
  ] as const)('%s', async (_name, openingHour, overdue) => {
    const { saveCloseReminder } = await import('../lib/close-reminder');
    saveCloseReminder(localStorage, baseUrl, '12:00');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date().setHours(openingHour, 0, 0, 0));
      await openTestRegister(store.orders, baseUrl);
      vi.setSystemTime(new Date().setHours(14, 0, 0, 0));
      await mount();
      if (overdue) {
        await waitFor(() => expect(headerState()).toBe('Overdue'));
        expect(await screen.findByTestId('register-column-close-overdue')).toBeTruthy();
      } else {
        await screen.findByRole('button', { name: 'Open register panel' });
        expect(headerState()).toBeNull();
        expect(screen.queryByTestId('register-column-close-overdue')).toBeNull();
      }
    } finally { vi.useRealTimers(); }
  });

  it('shows neither overdue indicator on an empty open register without a reminder', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await screen.findByRole('button', { name: 'Open register panel' });
    expect(headerState()).toBeNull();
    expect(screen.queryByTestId('register-column-close-overdue')).toBeNull();
  });

  it('at 1280, tapping "Choose register" in the header brings up the gate: the picker, focused', async () => {
    await mount();
    const picker = await screen.findByTestId('register-picker');
    await waitFor(() => expect(headerState()).toBe('Choose register'));
    expect(screen.getByTestId('wide-header-register').contains(screen.getByTestId('header-register-state'))).toBe(true);
    fireEvent.click(button('Choose register'));
    expect(picker.contains(document.activeElement)).toBe(true);
  });

  it('at 360, with the header state and an empty cart, tapping "Closed" opens the cart view with the open card above the empty cart', async () => {
    setWindowWidth(360);
    await bindRegister(sessions(), baseUrl, { id: 'register-1', name: 'Register 1' });
    await mount();
    await waitFor(() => expect(headerState()).toBe('Closed'));
    // No register bar: not on Catalogue's status line, nor anywhere else.
    expect(screen.queryByTestId('register-bar')).toBeNull();
    expect(screen.queryByTestId('register-bar-pill')).toBeNull();
    expect(within(screen.getByTestId('catalogue-status-row')).queryByRole('button', { name: 'Open register panel' })).toBeNull();
    expect(screen.queryByTestId('open-register-card')).toBeNull();
    // Only the header state or the Cart tab opens the cart view.
    expect(screen.getByRole('tab', { name: 'Products' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: 'Cart, New' })).toBeTruthy();
    fireEvent.click(button('Register: Closed'));
    const card = await screen.findByTestId('open-register-card');
    // One tap also focuses the gate, which mounted for it (the float field).
    expect(card.contains(document.activeElement)).toBe(true);
    const empty = screen.getByText('Tap a product to start a sale');
    expect(card.compareDocumentPosition(empty) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The cart view has no register row either.
    expect(screen.queryByTestId('phone-cart-head')).toBeNull();
    expect(screen.queryByTestId('register-bar')).toBeNull();
  });

  it.each([1280, 360])('at %i, with a session open, tapping the header state ("Offline") opens the panel', async (width) => {
    setWindowWidth(width);
    vi.mocked(useReplicatedProducts).mockReturnValue({ products: [shirt], state: 'offline', error: null, lastSyncedAt: null,
      stockOverlay: undefined, lastStockCheckAt: null, reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await waitFor(() => expect(headerState()).toBe('Offline'));
    expect(await openPanel(width === 360, button('Register: Offline'))).toBeTruthy();
  });

  // Row 09c.5: v2 has one sheet, so the header's entry shows the user sheet and its drawer card, never the panel first.
  it.each([1280, 360])('at %i, with a session open, the header entry shows the user sheet with the drawer card, whose row opens the panel', async (width) => {
    setWindowWidth(width);
    vi.mocked(useReplicatedProducts).mockReturnValue({ products: [shirt], state: 'offline', error: null, lastSyncedAt: null,
      stockOverlay: undefined, lastStockCheckAt: null, reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await waitFor(() => expect(headerState()).toBe('Offline'));
    fireEvent.click(width === 360 ? screen.getByTestId('header-register-state') : button('Open register panel'));
    const sheet = within(await screen.findByTestId('cashier-sheet'));
    expect(sheet.getByTestId('cashier-sheet-drawer')).toBeTruthy();
    expect(screen.queryByTestId('register-panel')).toBeNull();
    fireEvent.click(sheet.getByTestId('cashier-sheet-drawer'));
    expect(await screen.findByTestId('register-panel')).toBeTruthy();
  });

  // #89 final round: TallyUI #175's "Close not finished" state.
  it.each([1280, 360])('at %i, "Close not finished" brings up the Finish closing card with its button focused', async (width) => {
    setWindowWidth(width);
    const session = await openTestRegister(store.orders, baseUrl);
    await startCounting(sessions(), session.id);
    await closeSession(sessions(), session.id, { counted: { cash: 10000 }, closedBy: 'admin@store.test' });
    await mount();
    await waitFor(() => expect(headerState()).toBe('Close not finished'));
    if (width === 360) {
      // The cart view opened for it by itself; leave it, so the header state has to bring it back.
      await act(async () => { fireEvent.click(await screen.findByRole('tab', { name: 'Products' })); });
      expect(screen.queryByTestId('register-column-finish-close')).toBeNull();
    }
    await act(async () => { fireEvent.click(button('Register: Close not finished')); });
    const finish = await screen.findByTestId('register-column-finish-close-button');
    expect(finish.id).toBe('register-column-finish-close-button');
    expect(document.activeElement).toBe(finish);
    expect(screen.queryByTestId('register-panel')).toBeNull();
  });

  it('at 1280, with a register open, there is no strip and no header state, and "Register ›" in the header opens the panel', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    const open = await screen.findByRole('button', { name: 'Open register panel' });
    expect(screen.queryByTestId('register-bar')).toBeNull();
    expect(screen.queryByTestId('header-register-state')).toBeNull();
    expect(screen.getByTestId('wide-header-register').contains(open)).toBe(true);
    expect(await openPanel(false, open)).toBeTruthy();
  });

  it('at 360, with a register open, there is no register row on Products or in the Cart view, and the user sheet opens the panel', async () => {
    setWindowWidth(360);
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await screen.findByTestId('user-menu');
    await waitFor(() => expect(screen.queryByTestId('price-check-banner')).toBeNull());
    const noRegisterRow = () => {
      expect(screen.queryByTestId('register-bar')).toBeNull();
      expect(screen.queryByTestId('phone-cart-head')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Open register panel' })).toBeNull();
      expect(headerState()).toBeNull();
    };
    noRegisterRow();
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /^Cart/ })); });
    expect(screen.getByRole('tab', { name: /^Cart/ }).getAttribute('aria-selected')).toBe('true');
    noRegisterRow();
    fireEvent.click(screen.getByTestId('user-menu'));
    fireEvent.click(await screen.findByTestId('cashier-sheet-drawer'));
    expect(await screen.findByTestId('register-panel')).toBeTruthy();
  });
});

// DEMO-PARITY row 17a.3: the phone Products view carries the wide screen's price-check card (#330) under the filter chips.
describe('the phone Products view (row 17a.3)', () => {
  const productsSelected = () => screen.getByRole('tab', { name: 'Products' }).getAttribute('aria-selected');

  it.each([
    ['unbound', false, 'Choose register'],
    ['bound, not open', true, 'Closed'],
  ])('%s: the Products tab shows the "Price check only" card under the filter chips', async (_label, bound, stateText) => {
    setWindowWidth(360);
    if (bound) await bindRegister(sessions(), baseUrl, { id: 'register-1', name: 'Register 1' });
    await mount();
    await waitFor(() => expect(headerState()).toBe(stateText));
    expect(productsSelected()).toBe('true');
    const banner = screen.getByTestId('price-check-banner');
    expect(banner.textContent).toBe(PRICE_CHECK_ONLY);
    expect(screen.getByTestId('catalogue-rows').contains(banner)).toBe(true);
    const searchbox = screen.getByRole('searchbox');
    expect(searchbox.compareDocumentPosition(banner) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(banner.compareDocumentPosition(screen.getByTestId('product-tile-Shirt')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('with a session open, the Products tab has no banner', async () => {
    setWindowWidth(360);
    await openTestRegister(store.orders, baseUrl);
    await mount();
    expect(await screen.findByTestId('user-menu')).toBeTruthy();
    await waitFor(() => expect(headerState()).toBeNull());
    expect(productsSelected()).toBe('true');
    expect(screen.getByTestId('product-tile-Shirt')).toBeTruthy();
    expect(screen.queryByTestId('price-check-banner')).toBeNull();
    expect(screen.queryByTestId('catalogue-rows')).toBeNull();
  });

  it('bound, not open: the banner goes with the Cart tab and comes back with Products', async () => {
    setWindowWidth(360);
    await bindRegister(sessions(), baseUrl, { id: 'register-1', name: 'Register 1' });
    await mount();
    await waitFor(() => expect(headerState()).toBe('Closed'));
    expect(screen.getByTestId('price-check-banner').textContent).toBe(PRICE_CHECK_ONLY);
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /^Cart/ })); });
    expect(screen.queryByTestId('price-check-banner')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'Products' })); });
    expect(productsSelected()).toBe('true');
    expect(screen.getByTestId('price-check-banner').textContent).toBe(PRICE_CHECK_ONLY);
  });
});

// The Front desk (2026-09-28): on a phone the status line shares its row with the product settings button, so it is short.
describe('the catalogue status line', () => {
  it.each([
    [1280, "Showing 1 of 1 · Couldn't update · 1 product · 2 not sold in this channel"],
    [360, "Showing 1 of 1 · Couldn't update · 1 product"],
  ])('at %i reads %j', async (width, text) => {
    setWindowWidth(width);
    vi.mocked(useReplicatedProducts).mockReturnValue({ products: [shirt], state: 'synced', error: 'Failed to fetch', lastSyncedAt: null,
      stockOverlay: undefined, lastStockCheckAt: null, reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: { count: 2, stale: false } });
    await mount();
    await waitFor(() => expect(headerState()).toBe('Choose register'));
    expect(within(screen.getByTestId('catalogue-status-row')).getByText(text)).toBeTruthy();
  });
});

describe('an empty sales channel', () => {
  const replicated = (over: Partial<ReturnType<typeof useReplicatedProducts>>) => vi.mocked(useReplicatedProducts).mockReturnValue({
    products: [], state: 'synced', error: null, lastSyncedAt: new Date(), stockOverlay: undefined, lastStockCheckAt: null,
    reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(),
    unlisted: { count: 12, stale: false }, ...over });
  const sentence = "12 products in the store aren't in this till's sales channel. Add them to the channel in Medusa Admin.";
  const emptyText = () => screen.getByTestId('catalogue-empty').textContent;
  const expectChannel = () => {
    expect(emptyText()).toContain('No products in this sales channel');
    expect(emptyText()).toContain(sentence);
    expect(emptyText()).not.toContain('No products yet.');
    expect(screen.queryByText('Products you add to the store will appear here.')).toBeNull();
  };
  const expectPlain = () => {
    expect(emptyText()).toContain('No products yet.');
    expect(screen.getByText('Products you add to the store will appear here.')).toBeTruthy();
    expect(emptyText()).not.toContain('sales channel');
  };
  const tree = () => <SessionProvider><RegisterProvider orders={store.orders} deviceId="test-device"><ProductsScreen /></RegisterProvider><PortalHost /></SessionProvider>;
  const settled = () => waitFor(() => expect(headerState()).toBe('Choose register'));

  it.each([1280, 360])('at %i names the channel in the empty text and the status line', async (width) => {
    setWindowWidth(width);
    replicated({});
    await mount();
    await settled();
    expectChannel();
    expect(screen.getByTestId('catalogue-status-row').textContent).toContain('0 products · 12 not sold in this channel');
  });

  it('names the channel on a German device too', async () => {
    const options = Intl.DateTimeFormat().resolvedOptions();
    const language = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ ...options, locale: 'de-DE' });
    onTestFinished(() => language.mockRestore());
    replicated({});
    await mount();
    await settled();
    expectChannel();
  });

  it('changes the title and the sentence when the count arrives and when it goes, without remounting the catalogue', async () => {
    replicated({ unlisted: undefined });
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(tree()); });
    await settled();
    expectPlain();
    const search = screen.getByRole('searchbox');
    replicated({});
    await act(async () => { view.rerender(tree()); });
    expectChannel();
    expect(screen.getByRole('searchbox')).toBe(search);
    replicated({ unlisted: { count: 0, stale: false } });
    await act(async () => { view.rerender(tree()); });
    expectPlain();
    expect(screen.getByRole('searchbox')).toBe(search);
  });

  it.each([1280, 360])('at %i keeps the plain text with nothing outside the channel', async (width) => {
    setWindowWidth(width);
    replicated({ unlisted: { count: 0, stale: false } });
    await mount();
    await settled();
    expectPlain();
    expect(screen.getByTestId('catalogue-status-row').textContent).not.toContain('not sold in this channel');
  });

  it('keeps the no-match text for a search', async () => {
    replicated({});
    await mount();
    await settled();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'hat' } });
    await waitFor(() => expect(emptyText()).toContain('hat'));
    expect(emptyText()).not.toContain(sentence);
  });
});

// The #88 review.
describe('the tender gate', () => {
  const SALE_WARNINGS = 'register-test-sale-warnings';
  afterEach(() => { saleLogger.removeSink(SALE_WARNINGS); });
  // The #88 delta re-review: requireOpen() reads storage ahead of the render, and useSale pins the rendered session.
  it('a tap straight after the session opens in storage pins the session requireSaleSession() confirmed, and the sale is stamped with it', async () => {
    // The stamp must come from the pin, not TallyUI's backstop, which would warn (#174 review): so no sale warnings.
    const logged: LogEntry[] = [];
    saleLogger.addSink({ id: SALE_WARNINGS, levels: ['warn', 'error'], write: (entry) => { logged.push(entry); } });
    await bindRegister(sessions(), baseUrl, { id: 'register-1', name: 'Register 1' });
    await mount();
    await screen.findByTestId('open-register-card');
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    // Opened straight in storage, then tapped before the register's watcher renders it (as the reviewer reproduced).
    const opened = await openSession(sessions(), { registerId: 'register-1', expectedFloatMinor: null, countedFloatMinor: 10000,
      openedBy: 'admin@store.test', businessDay: { year: 2026, month: 9, day: 28 }, storeKey: baseUrl });
    fireEvent.click(checkoutButton());
    await screen.findByRole('button', { name: 'Open register panel' });
    fireEvent.click(await screen.findByTestId('tender-method-external'));
    await act(async () => { take(); });
    await waitFor(() => expect(record).toHaveBeenCalledOnce());
    expect(record.mock.calls[0][0].sessionId).toBe(opened.id);
    expect(record.mock.calls[0][0]).not.toHaveProperty('lateSessionId');
    saleLogger.removeSink(SALE_WARNINGS);
    expect(logged.map((entry) => entry.message)).toEqual([]);
  });

  it('pins the session for the tender: closed during it, the completed sale is late, with no sessionId', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    await screen.findByRole('button', { name: 'Open register panel' });
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await act(async () => { fireEvent.click(checkoutButton()); });
    pickMethod('external');
    // A close lands under the tender (as a server close or another path could): saleSession goes undefined.
    await act(async () => { await (await sessions().findOne(session.id).exec())!.incrementalPatch({ status: 'closed' }); });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Open register panel' })).toBeNull());
    await act(async () => { take(); });
    await waitFor(() => expect(record).toHaveBeenCalledOnce());
    expect(record.mock.calls[0][0]).toMatchObject({ lateSessionId: session.id });
    expect(record.mock.calls[0][0]).not.toHaveProperty('sessionId');
  });

  it('offers no sale controls while the order store is still opening, and records nothing once it opens', async () => {
    await openTestRegister(store.orders, baseUrl);
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), orders: null });
    const tree = (orders: typeof store.orders | null) =>
      <SessionProvider><RegisterProvider orders={orders} deviceId="test-device"><ProductsScreen /></RegisterProvider><PortalHost /></SessionProvider>;
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(tree(null)); });
    // #786: the register state is unknown while the store opens, so the Sale screen holds both columns (no tile, no
    // Checkout to tap) rather than drawing controls its banner and picker would then shift.
    expect(await screen.findByTestId('catalogue-settling')).toBeTruthy();
    expect(screen.getByTestId('cart-settling')).toBeTruthy();
    expect(screen.queryByTestId('product-tile-Shirt')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Complete sale' })).toBeNull();
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), orders: store.orders });
    await act(async () => { view.rerender(tree(store.orders)); });
    await screen.findByRole('button', { name: 'Open register panel' });
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    expect(screen.queryByRole('button', { name: 'Complete sale' })).toBeNull();
    expect(checkoutButton()).toBeTruthy();
    expect(record).not.toHaveBeenCalled();
  });

  it('while a check is pending, repeated Checkout taps start one tender', async () => {
    await openTestRegister(store.orders, baseUrl);
    await mount();
    await screen.findByRole('button', { name: 'Open register panel' });
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await act(async () => {
      for (let tap = 0; tap < 3; tap++) fireEvent.click(checkoutButton());
    });
    // One tender, opened on Cash with no leg; the card leg is then taken on its tile, with its Terminal reference box.
    await screen.findByTestId('tender-pane');
    expect(tenderLegs()).toEqual([]);
    pickMethod('external');
    take();
    expect(tenderLegs()).toEqual(['Card terminal €15.00']);
    // TallyUI 5.0.0 tender-pane.tsx:154 edits a reference in place only on startTender's unstamped leg; a taken leg has none.
    expect(screen.queryByRole('textbox', { name: 'Terminal reference' })).toBeNull();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    await screen.findByRole('button', { name: 'New sale' });
    expect(record).toHaveBeenCalledOnce();
    expect(record.mock.calls[0][0].payments).toEqual([expect.objectContaining({ method: 'external', amountMinor: 1500 })]);
  });
});

describe('a scan during payment', () => {
  const hub: { current?: ReturnType<typeof useScanHub> } = {};
  function HubProbe() { hub.current = useScanHub(); return null; }
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
  // The pane takes digits only from inside itself, as after a tap on it.
  const press = (key: string) => fireEvent.keyDown(screen.getByTestId('tender-pane'), { key });
  // The clocks move only with the keys, so their pace does not depend on how fast this machine redraws.
  const type = async (keys: string[], gapMs: number, target = () => screen.getByTestId('tender-pane')) => {
    const at = performance.now(), { now } = Date, started = now();
    let ms = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => at + ms);
    Date.now = () => started + ms;
    try {
      for (const key of keys) {
        const node = target(), event = createEvent.keyDown(node, { key });
        Object.defineProperty(event, 'timeStamp', { value: at + ms });
        // As in a browser: an Enter nobody took presses the focused button.
        if (fireEvent(node, event) && key === 'Enter' && node instanceof HTMLButtonElement) fireEvent.click(node);
        ms += gapMs;
      }
    } finally {
      clock.mockRestore();
      Date.now = now;
    }
    await settle();
  };
  const wedge = (code: string, target?: () => HTMLElement) => type([...code, 'Enter'], 5, target);
  const device = async (code: string) => {
    act(() => { hub.current!.emit({ code, source: { kind: 'hid-pos' }, timestamp: Date.now() }); });
    await settle();
  };
  const spyFeedback = () => vi.spyOn(scanFeedback, 'playScanFeedback');
  let feedback: ReturnType<typeof spyFeedback>, later: { mockRestore(): void };
  afterEach(() => { feedback.mockRestore(); later.mockRestore(); });
  // The tender's summary line has no Remove button: quantity, name, unit price, total.
  const summaryLine = () => screen.getByText('Shirt').parentElement!.parentElement!.textContent;
  // The pane's own words for a scan it saw come and go; everything else it shows counts.
  const paneText = () => screen.getByTestId('tender-pane').textContent!.replace(screen.queryByTestId('tender-entry-scanned')?.textContent ?? '', '');
  const figures = () => [summaryLine(), tenderEntry(), paneText(), tenderLegs()];

  /** A tender with 5.00 taken in cash and 1.25 typed, a key at a time, at a cashier's fast pace. */
  beforeEach(async () => {
    // Past the 30 s wait of a short-code warning in a test above. Set before the screen: its scan detector keeps the clock it starts with.
    const { now } = Date;
    later = vi.spyOn(Date, 'now').mockImplementation(() => now() + 60_000);
    feedback = spyFeedback();
    await openTestRegister(store.orders, baseUrl);
    await act(async () => {
      render(<SessionProvider><ScanHubProvider profiles={{ read: async () => [], save: async () => {} }} settings={DEFAULT_SCANNER_SETTINGS}>
        <HubProbe /><RegisterProvider orders={store.orders} deviceId="test-device"><ProductsScreen /></RegisterProvider></ScanHubProvider><PortalHost /></SessionProvider>);
    });
    await screen.findByRole('button', { name: 'Open register panel' });
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await act(async () => { fireEvent.click(checkoutButton()); });
    for (const key of '500') { press(key); await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); }); }
    await act(async () => { take(); });
    expect(tenderLegs()).toEqual(['Cash €5.00']);
    for (const key of '125') { press(key); await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); }); }
    await settle();
    expect(tenderEntry()).toBe('€1.25');
    expect(screen.queryByTestId('scan-toast')).toBeNull();
    expect(feedback).not.toHaveBeenCalled();
  });

  it.each([['keyboard', 'BLUE', wedge], ['keyboard', '4006381333931', wedge], ['hub', 'BLUE', device]] as const)(
    'a %s scan of %s says why nothing was added and changes nothing; the payment goes on', async (_, code, scan) => {
      const before = figures();
      await scan(code);
      expect(screen.getAllByTestId('scan-toast').map((toast) => toast.textContent)).toEqual([SCAN_PAYING_REFUSED]);
      expect(feedback.mock.calls).toEqual([[expect.anything(), 'failure']]);
      expect(figures()).toEqual(before);
      press('Backspace');
      press('0');
      await settle();
      await act(async () => { take(); });
      expect(tenderLegs()).toEqual(['Cash €5.00', 'Cash €1.20']);
      pickMethod('external');
      await act(async () => { take(); });
      await screen.findByRole('button', { name: 'New sale' });
      expect(screen.queryByTestId('scan-toast')).toBeNull();
      expect(record.mock.calls[0][0].lines).toHaveLength(1);
    }, 15000);

  it.each(['tender-take', 'tender-method-external'])('the Enter of a scan does not press the focused %s', async (id) => {
    const before = figures();
    screen.getByTestId(id).focus();
    for (const code of ['BLUE', '4006381333931']) {
      await wedge(code, () => screen.getByTestId(id));
      expect(figures()).toEqual(before);
    }
    expect(feedback).toHaveBeenCalledTimes(2);
  }, 15000);

  it('a scan on the untouched amount leaves the amount due pre-filled, so the next digit replaces it', async () => {
    await act(async () => { take(); });
    const before = figures();
    expect(tenderEntry()).toBe('€8.75');
    await wedge('4006381333931');
    expect(figures()).toEqual(before);
    press('1');
    await settle();
    expect(tenderEntry()).toBe('€0.01');
  }, 15000);

  it('two quick digits both reach the amount, say nothing, and leave the short-code warning to the cart', async () => {
    await type(['4', '2'], 10);
    expect(tenderEntry()).toBe('€125.42');
    expect(screen.queryByTestId('scan-toast')).toBeNull();
    expect(feedback).not.toHaveBeenCalled();
    await act(async () => { fireEvent.keyDown(document.body, { key: 'Escape' }); });
    await wedge('12', () => document.body);
    expect(screen.getByTestId('scan-toast').textContent).toContain('Barcode scanned: 12');
  }, 15000);

  it('the toast goes with the payment, and the scan never reaches the cart or its search', async () => {
    await wedge('BLUE');
    expect(screen.getByTestId('scan-toast')).toBeTruthy();
    await act(async () => { fireEvent.keyDown(document.body, { key: 'Escape' }); });
    expect(screen.queryByTestId('tender-pane')).toBeNull();
    expect(screen.queryByTestId('scan-toast')).toBeNull();
    await settle();
    expect(screen.queryByTestId('scan-toast')).toBeNull();
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('');
    expect(cartLineCells('Shirt')).toEqual(['1', 'Shirt', '€12.00', '€12.00']);
  }, 15000);
});
