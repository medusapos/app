// @vitest-environment jsdom
// at2a: on a native till (iOS here) X/Z, Reports and Settings Test prints go to nativePrintHtml (expo-print, faked), never an iframe.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Platform } from 'react-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoreOrder, StoreOrderPage } from '@tallyui/core';
import { PortalHost } from '@tallyui/primitives';
import { createOrderBuilder, finalizeOrder, type Closure, type PosOrder } from '@tallyui/pos';
import ReportsScreen from '../components/reports-screen';
import { PrintersGroup } from '../components/printers-group';
import { RegisterClosedSheet, RegisterGate, RegisterPanelSheet } from '../components/register';
import { LastClosureSheet } from '../components/register-close';
import { ReceiptTemplatesGroup } from '../components/receipt-templates';
import { PRINT_FAILED, PRINT_FRAME_ID, printHtml } from '../lib/closure-print';
import { openOrderStore, closeOrderStores, registerCollections } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { printReceiptPage } from '../lib/receipt-templates';
import { useRegister, type RegisterContextValue } from '../lib/register-context';
import { localDay } from '../lib/reports';
import { saveSession, type Session } from '../lib/session';
import { SessionProvider, useSession } from '../lib/session-context';
import { saveCachedSettings } from '../lib/store-settings';
import { openRegisterFixture, OPEN_SESSION } from './register-fixture';
import { setWindowWidth } from './window-width';

// The OS print dialog, faked.
const native = vi.hoisted(() => ({ print: vi.fn<(html: string) => Promise<void>>() }));
const cancelled = Object.assign(new Error('Dialog closed'), { code: 'ERR_PRINT_INCOMPLETE' });
const failed = Object.assign(new Error('Printer unavailable'), { code: 'ERR_PRINT_FAILED' });
vi.mock('../lib/native-print', () => ({ nativePrintHtml: native.print }));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('expo-router', () => ({ Redirect: () => null, router: { setParams: vi.fn(), replace: vi.fn(), back: vi.fn(), push: vi.fn(), canGoBack: () => false },
  useLocalSearchParams: () => ({}),
  usePathname: () => '/reports', Stack: { Screen: () => null } }));
vi.mock('../lib/outbox-context', async (io) => ({ ...await io<typeof import('../lib/outbox-context')>(),
  useOutboxContext: vi.fn(), useOutboxOrders: vi.fn(() => null) }));
vi.mock('../lib/register-context', async (io) => ({ ...await io<typeof import('../lib/register-context')>(), useRegister: vi.fn() }));
// The real session context for Reports; the register gate's tests set their own signed-in session.
const realSession = vi.hoisted(() => ({ useSession: undefined as unknown as typeof import('../lib/session-context').useSession }));
vi.mock('../lib/session-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/session-context')>();
  realSession.useSession = actual.useSession;
  return { ...actual, useSession: vi.fn(actual.useSession) };
});
vi.mock('../components/till-catalogue-gate', () => ({ StoreSettingsGate: () => null }));
const listOrders = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<StoreOrderPage>>());
const getOrders = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<StoreOrder[]>>());
vi.mock('../lib/pos-connector', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/pos-connector')>();
  return { ...actual, createPosConnector: () => ({ ...actual.createPosConnector(), listOrders, getOrders }) };
});

const SHOP = { name: 'Test shop', address: '1 Main St' };
let n = 0;
let baseUrl: string;
let store: Awaited<ReturnType<typeof openOrderStore>> | null = null;
let original: typeof Platform.OS;

beforeEach(() => {
  original = Platform.OS; Platform.OS = 'ios';
  native.print.mockReset().mockResolvedValue(undefined);
  document.getElementById(PRINT_FRAME_ID)?.remove();
  baseUrl = `https://native-print-${++n}.test`;
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } });
  saveCachedSettings(localStorage, baseUrl, { storeName: 'Test shop', currency: 'EUR', location: { id: 'loc', name: 'Main', countryCode: 'IE' } });
  vi.mocked(useSession).mockImplementation(realSession.useSession);
});
afterEach(async () => {
  cleanup(); Platform.OS = original;
  if (store) { await closeOrderStores(); store = null; }
  vi.clearAllMocks(); vi.unstubAllGlobals();
});

const closure = (overrides: Partial<Closure> = {}): Closure => ({
  id: 'c1', session_id: 'session-1', register_id: 'register-1', store_key: baseUrl, business_day: localDay(new Date()), number: 3,
  opened_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(), closed_at: new Date().toISOString(),
  till_expected: { cash: 1000 }, expected: { cash: 1000 }, counted: { cash: 1000 }, variance: { cash: 0 },
  period_sales_total_minor: 1000, period_refunds_total_minor: 0, perpetual_sales_total_minor: 1000, perpetual_refunds_total_minor: 0,
  unsynced_count: 0, unsynced_total_minor: 0, software_version: 'test', breakdowns: {}, order_ids: [], movement_ids: [], print_count: 0, ...overrides,
});
const printed = () => native.print.mock.calls.map(([html]) => new DOMParser().parseFromString(html, 'text/html'));

// What a closure holds of the session's counts, and the rows and the line the printed Z has for them.
const COUNTS = { opened_by_name: 'Ann', transaction_count: 3, refund_count: 1, items_sold: 4, discount_minor: 50, discount_count: 1,
  cashiers: [{ id: '1', name: 'Ann' }], movements: [{ id: 'm1', type: 'no_sale', amountMinor: 0, reason: '' }] };
const COUNT_ROWS = ['Opened by', 'Discounts', 'Transactions', 'Refund count', 'Items sold', 'Average sale', 'Drawer openings'];
const printedCounts = () => Array.from(printed()[0].querySelectorAll('main > table.rows th, p.cashiers'), (cell) => cell.textContent!)
  .filter((text) => COUNT_ROWS.includes(text) || text.startsWith('Cashiers'));
const shownCounts = (blind: boolean) => blind ? [] : [...COUNT_ROWS, 'Cashiers: Ann'];

describe('closure-print on a native till', () => {
  it('printHtml hands the page to the OS print dialog, with no iframe', async () => {
    await printHtml('<p>Z</p>', { title: 'Z report', failed: PRINT_FAILED });
    expect(native.print).toHaveBeenCalledExactlyOnceWith('<p>Z</p>');
    expect(document.getElementById(PRINT_FRAME_ID)).toBeNull();
  });
  it('printHtml resolves silently only for a cancelled dialog', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      native.print.mockRejectedValueOnce(cancelled).mockRejectedValueOnce(failed);
      await expect(printHtml('<p>Z</p>')).resolves.toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
      await expect(printHtml('<p>Z</p>', { failed: 'Print failed' })).rejects.toThrow('Print failed');
      expect(warn).toHaveBeenCalledWith('Could not print the Z report:', failed);
    } finally { warn.mockRestore(); }
  });
  it('a refused print rejects with the failed text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    native.print.mockRejectedValue(new Error('cancelled'));
    await expect(printHtml('<p>Z</p>', { title: 'Z report', failed: PRINT_FAILED })).rejects.toThrow(PRINT_FAILED);
    expect(warn).toHaveBeenCalledWith('Could not print the Z report:', expect.any(Error));
    warn.mockRestore();
  });
  it("printReceiptPage with no transport goes to TallyUI's system transport, and so to the OS dialog", async () => {
    await printReceiptPage('<p>Receipt</p>');
    // TallyUI#2054: the system transport adds a doctype to a fragment, so the page prints in standards mode.
    expect(native.print).toHaveBeenCalledExactlyOnceWith('<!DOCTYPE html><p>Receipt</p>');
    expect(document.querySelector('iframe')).toBeNull();
  });
  it("printReceiptPage keeps a page's own doctype, with no second one", async () => {
    await printReceiptPage('<!doctype html><p>Receipt</p>');
    expect(native.print).toHaveBeenCalledExactlyOnceWith('<!doctype html><p>Receipt</p>');
    expect(document.querySelector('iframe')).toBeNull();
  });
});

describe('the last closure on a native till', () => {
  function mount(lastClosure = closure(), blind = false) {
    render(<><LastClosureSheet register={{ ...openRegisterFixture().register, lastClosure, blind }} currency="EUR" store={SHOP}
      open onOpenChange={vi.fn()} /><PortalHost /></>);
    return within(screen.getByTestId('last-closure'));
  }
  it('shows the count note on the sheet', () => {
    const sheet = mount(closure({ breakdowns: { variance_note: 'Two coins found under the tray' } }));
    expect(sheet.getByTestId('last-closure-count-note').textContent).toBe('Note · Two coins found under the tray');
  });
  it('omits a whitespace-only count note from the sheet', () => {
    const sheet = mount(closure({ breakdowns: { variance_note: '   ' } }));
    expect(sheet.queryByTestId('last-closure-count-note')).toBeNull();
  });
  it('omits a missing count note from the sheet', () => {
    expect(mount().queryByTestId('last-closure-count-note')).toBeNull();
  });
  it('prints the count note as literal text', async () => {
    const sheet = mount(closure({ breakdowns: { variance_note: '<b>Tom & "Ann"</b>' } }));
    await act(async () => { fireEvent.click(sheet.getByTestId('last-closure-print')); });
    const note = printed()[0].querySelector('[data-testid="z-count-note"]');
    expect(note?.textContent).toBe('Note · <b>Tom & "Ann"</b>');
    expect(note?.querySelector('b')).toBeNull();
  });
  it('omits a whitespace-only count note from the printed Z', async () => {
    const sheet = mount(closure({ breakdowns: { variance_note: '   ' } }));
    await act(async () => { fireEvent.click(sheet.getByTestId('last-closure-print')); });
    expect(printed()[0].querySelector('[data-testid="z-count-note"]')).toBeNull();
  });
  it('prints the same average sale as the sheet shows', async () => {
    const sheet = mount(closure({ breakdowns: COUNTS }));
    await act(async () => { fireEvent.click(sheet.getByTestId('last-closure-print')); });
    const average = Array.from(printed()[0].querySelectorAll('tr')).find((tr) => tr.cells[0].textContent === 'Average sale')?.cells[1].textContent;
    expect(average).toBe('€3.33');
    expect(sheet.getByTestId('last-closure-session-average-sale').textContent).toBe(average);
  });
  it.each([false, true])("prints the session's counts unless the register is blind (%s)", async (blind) => {
    const sheet = mount(closure({ breakdowns: COUNTS }), blind);
    await act(async () => { fireEvent.click(sheet.getByTestId('last-closure-print')); });
    expect(printedCounts()).toEqual(shownCounts(blind));
  });
  it('Print closure prints the Z report through the OS dialog', async () => {
    const sheet = mount();
    expect(sheet.getByTestId('last-closure-print').textContent).toBe('Print closure');
    await act(async () => { fireEvent.click(sheet.getByTestId('last-closure-print')); });
    expect(native.print).toHaveBeenCalledOnce();
    expect(printed()[0].querySelector('h2')?.textContent).toBe('Z report · Closure #3');
    expect(sheet.queryByTestId('last-closure-print-error')).toBeNull();
  });
});

describe('the register gate on a native till', () => {
  function signedIn(context: RegisterContextValue) {
    vi.mocked(useOutboxContext).mockReturnValue({ orders: null } as unknown as ReturnType<typeof useOutboxContext>);
    vi.mocked(useRegister).mockReturnValue(context);
    vi.mocked(useSession).mockReturnValue({ session: { baseUrl, email: 'admin@store.test', token: 'token',
      capabilities: {} as Session['capabilities'] } } as ReturnType<typeof useSession>);
  }
  it.each([false, true])("the count's Close & print prints the Z report through the OS dialog, after the close (blind: %s)", async (blind) => {
    const fixture = openRegisterFixture();
    const run = vi.fn(async () => ({ id: 'c1', toJSON: () => closure({ breakdowns: COUNTS }) }));
    signedIn({ ...fixture, register: { ...fixture.register, blind, session: { ...OPEN_SESSION, status: 'counting' }, liveAtStore: false },
      close: { ...fixture.close, run } } as unknown as RegisterContextValue);
    await act(async () => { render(<><RegisterGate currency="EUR" online refused={null} cartEmpty openSaleCount={0}
      focus={{ key: 0, handled: { current: 0 } }} printStore={SHOP}>{null}</RegisterGate><PortalHost /></>); });
    const count = within(screen.getByTestId('register-count'));
    expect(count.getByTestId('count-close').textContent).toBe('Close & print');
    fireEvent.change(count.getByTestId('count-amount'), { target: { value: '100.00' } });
    await act(async () => { fireEvent.click(count.getByTestId('count-close')); });
    expect(run).toHaveBeenCalledOnce();
    await waitFor(() => expect(native.print).toHaveBeenCalledOnce());
    expect(printed()[0].querySelector('h2')?.textContent).toBe('Z report · Closure #3');
    expect(printedCounts()).toEqual(shownCounts(blind));
    expect(native.print.mock.invocationCallOrder[0]).toBeGreaterThan(run.mock.invocationCallOrder[0]);
  });
  it("the register panel's Print X-report prints through the OS dialog", async () => {
    signedIn(openRegisterFixture());
    await act(async () => { render(<><RegisterPanelSheet currency="EUR" store={SHOP} online open onOpenChange={vi.fn()} /><PortalHost /></>); });
    const panel = within(await screen.findByTestId('register-panel'));
    await act(async () => { fireEvent.click(panel.getByTestId('register-panel-print')); });
    expect(native.print).toHaveBeenCalledOnce();
    expect(printed()[0].querySelector('h2')?.textContent).toBe('X-report');
  });
  it("the closure sheet after the close prints the Z report through the OS dialog", async () => {
    const fixture = openRegisterFixture();
    signedIn({ ...fixture, register: { ...fixture.register, session: null, lastClosure: closure({ breakdowns: COUNTS }) },
      close: { ...fixture.close, shown: 'c1' } } as unknown as RegisterContextValue);
    await act(async () => { render(<><RegisterClosedSheet currency="EUR" store={SHOP} /><PortalHost /></>); });
    await act(async () => { fireEvent.click(await screen.findByTestId('closure-print')); });
    await waitFor(() => expect(native.print).toHaveBeenCalledOnce());
    expect(printed()[0].querySelector('h2')?.textContent).toBe('Z report · Closure #3');
    expect(printedCounts()).toEqual(shownCounts(false));
  });
});

describe('Reports on a native till', () => {
  function order(totalMinor: number): PosOrder {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
    builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount: totalMinor, currency: 'EUR' } });
    builder.addPayment({ method: 'cash', amountMinor: totalMinor });
    return { ...finalizeOrder(builder.getSnapshot()), createdAt: new Date().toISOString(), syncStatus: 'applied' };
  }
  function registerWith(register: Partial<RegisterContextValue['register']>) {
    vi.mocked(useRegister).mockReturnValue({ boundRegisterId: 'register-1', registers: [{ id: 'register-1', name: 'Register 1' }],
      registerName: 'Register 1', register: { session: null, expected: {}, salesCount: 0, ...register } } as unknown as RegisterContextValue);
  }
  const ui = () => <SessionProvider><ReportsScreen /><PortalHost /></SessionProvider>;
  async function mount() {
    store = await openOrderStore(baseUrl);
    vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders } as unknown as ReturnType<typeof useOutboxContext>);
    await store.orders.insert(order(1200));
    saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
    const view = render(ui());
    await waitFor(() => expect(screen.getByTestId('card-orders-figure').textContent).toBe('1'));
    // react-native-web's Pressable reads onPress in a passive effect; rerendering inside act runs it before the press.
    await act(async () => { view.rerender(ui()); });
  }
  it('Print summary prints through the OS dialog', async () => {
    registerWith({});
    await mount();
    await act(async () => { fireEvent.click(screen.getByTestId('reports-print-summary')); });
    const sheet = within(await screen.findByTestId('receipt-dialog'));
    expect(sheet.getByTestId('print-sheet-printer').textContent).toContain('System print dialog');
    expect(sheet.queryByTestId('reports-summary-preview')).toBeNull();
    expect(native.print).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(sheet.getByTestId('receipt-print-button')); });
    await waitFor(() => expect(native.print).toHaveBeenCalledOnce());
    expect(printed()[0].querySelector('h2')?.textContent).toBe('Sales summary');
    expect(document.getElementById(PRINT_FRAME_ID)).toBeNull();
  });
  it("the Sales panel's Print report opens the sheet with no preview, on the system print dialog", async () => {
    registerWith({});
    await mount();
    fireEvent.click(screen.getByTestId('card-where-sold-open'));
    const panel = within(await screen.findByTestId('report-sheet'));
    await act(async () => { fireEvent.click(panel.getByTestId('report-sheet-print')); });
    const sheet = within(await screen.findByTestId('receipt-dialog'));
    expect(sheet.getByTestId('print-sheet-printer').textContent).toContain('System print dialog');
    expect(screen.queryByTestId('report-print-preview')).toBeNull();
    await act(async () => { fireEvent.click(sheet.getByTestId('receipt-print-button')); });
    await waitFor(() => expect(native.print).toHaveBeenCalledOnce());
    expect(printed()[0].querySelector('h1')?.textContent).toBe('Channels');
    expect(screen.queryByTestId('report-print-error')).toBeNull();
  });
  it("the open strip's Print X-report prints through the OS dialog", async () => {
    registerWith({ session: { ...OPEN_SESSION, store_key: baseUrl, expected_float_minor: 1000, opening_variance_minor: 0 },
      expected: { cash: 2500 }, salesCount: 2, movements: [] });
    await mount();
    await act(async () => { fireEvent.click(screen.getByTestId('reports-x-print')); });
    await waitFor(() => expect(native.print).toHaveBeenCalledOnce());
    expect(printed()[0].querySelector('h2')?.textContent).toBe('X-report');
  });
  it('closing the X-report dialog leaves Print enabled with no error', async () => {
    registerWith({ session: { ...OPEN_SESSION, store_key: baseUrl, expected_float_minor: 1000, opening_variance_minor: 0 },
      expected: { cash: 2500 }, salesCount: 2, movements: [] });
    await mount();
    native.print.mockRejectedValueOnce(cancelled);
    await act(async () => { fireEvent.click(screen.getByTestId('reports-x-print')); });
    expect(native.print).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('reports-x-print-error')).toBeNull();
    expect(screen.getByTestId('reports-x-print').getAttribute('aria-disabled')).not.toBe('true');
  });
  it.each([false, true])("the closed strip's Print closure prints the Z report through the OS dialog (blind: %s)", async (blind) => {
    registerWith({ lastClosure: closure({ breakdowns: COUNTS }), blind });
    await mount();
    await act(async () => { fireEvent.click(screen.getByTestId('reports-closure-print')); });
    await waitFor(() => expect(native.print).toHaveBeenCalledOnce());
    expect(printed()[0].querySelector('h2')?.textContent).toBe('Z report · Closure #3');
    expect(printedCounts()).toEqual(shownCounts(blind));
  });
  it("the closure sheet in Closures prints the session's counts", async () => {
    registerWith({ lastClosure: null });
    await mount();
    await registerCollections(store!.orders).closures.insert(closure({ breakdowns: COUNTS }));
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ closures: [], more: false })));
    await act(async () => { fireEvent.click(screen.getByTestId('register-strip-open-closures')); });
    fireEvent.click(await screen.findByTestId('closure-row-c1-open'));
    await act(async () => { fireEvent.click(await screen.findByTestId('closure-print')); });
    await waitFor(() => expect(native.print).toHaveBeenCalledOnce());
    expect(printedCounts()).toEqual(shownCounts(false));
  });
});

describe('Settings › Printing on a native till', () => {
  const session = () => ({ baseUrl, email: 'admin@store.test', token: 'token' }) as Session;
  const wrap = (children: ReactNode) => <>{children}<PortalHost /></>;
  it.each([
    { id: 'settings-printer-system', Group: PrintersGroup },
    { id: 'settings-receipt-template-thermal-80mm', Group: ReceiptTemplatesGroup },
  ])('$id clears the previous status on cancel and reports a failed retry', async ({ id, Group }) => {
    setWindowWidth(390, 844);
    render(wrap(<Group session={session()} />));
    const button = `${id}-test-print`;
    const status = `${id}-print-status`;
    await act(async () => { fireEvent.click(screen.getByTestId(button)); });
    expect((await screen.findByTestId(Group === PrintersGroup ? 'settings-test-print-toast' : status)).textContent).toBe('Sent to Print dialog');

    native.print.mockRejectedValueOnce(cancelled);
    await act(async () => { fireEvent.click(screen.getByTestId(button)); });
    expect(native.print).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId(status)).toBeNull();
    if (Group === PrintersGroup) expect(screen.queryByTestId('settings-test-print-toast')).toBeNull();
    expect(screen.getByTestId(button).getAttribute('aria-disabled')).not.toBe('true');

    native.print.mockRejectedValueOnce(failed);
    await act(async () => { fireEvent.click(screen.getByTestId(button)); });
    expect(native.print).toHaveBeenCalledTimes(3);
    expect((await screen.findByTestId(status)).textContent).toContain("Couldn't print. Try again.");
  });
  it('the built-in printer has Test print, and it prints through the OS dialog', async () => {
    setWindowWidth(390, 844);
    render(wrap(<PrintersGroup session={session()} />));
    expect(screen.queryByTestId('settings-printer-system-status')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByTestId('settings-printer-system-test-print')); });
    await waitFor(() => expect(native.print).toHaveBeenCalledOnce());
    expect(printed()[0].querySelector('h1')?.textContent).toBe('Test print');
    expect((await screen.findByTestId('settings-test-print-toast')).textContent).toBe('Sent to Print dialog');
  });
  it('each printable template shows its printer and Test print, with no Preview, and prints through the OS dialog', async () => {
    setWindowWidth(390, 844);
    render(wrap(<ReceiptTemplatesGroup session={session()} />));
    for (const id of ['thermal-80mm', 'thermal-58mm']) {
      expect(screen.getByTestId(`settings-receipt-template-${id}-printer`).textContent).not.toBe('Not available on this device');
      expect(screen.getByTestId(`settings-receipt-template-${id}-test-print`)).toBeTruthy();
      expect(screen.queryByTestId(`settings-receipt-template-${id}-preview`)).toBeNull();
    }
    // The Standard receipt has no HTML yet (at2b), so it has no Test print, as it has no Preview on the web.
    expect(screen.queryByTestId('settings-receipt-template-standard-test-print')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByTestId('settings-receipt-template-thermal-58mm-test-print')); });
    await waitFor(() => expect(native.print).toHaveBeenCalledOnce());
    expect(native.print.mock.calls[0][0]).toContain('<title>Receipt</title>');
    const status = await screen.findByTestId('settings-receipt-template-thermal-58mm-print-status');
    expect(status.textContent).toBe('Sent to Print dialog');
    expect(status.getAttribute('role')).toBeNull();
  });
  it('a refused template Test print says so', async () => {
    native.print.mockRejectedValue(new Error('cancelled'));
    render(wrap(<ReceiptTemplatesGroup session={session()} />));
    await act(async () => { fireEvent.click(screen.getByTestId('settings-receipt-template-thermal-80mm-test-print')); });
    const status = await screen.findByTestId('settings-receipt-template-thermal-80mm-print-status');
    expect(status.textContent).toBe("Couldn't print. Try again.");
    expect(status.getAttribute('role')).toBe('alert');
  });
});
