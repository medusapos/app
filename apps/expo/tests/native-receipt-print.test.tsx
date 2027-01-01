// @vitest-environment jsdom
// at2b: on a native till (iOS here, once Android) receipts print the chosen template's page through the OS print dialog
// (nativePrintHtml, expo-print, faked): the paid screen and its auto-print, the Orders reprint and the cart note's receipt.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Platform } from 'react-native';
import { addRxPlugin, createRxDatabase, randomToken, type RxCollection, type RxDatabase } from 'rxdb';
import { RxDBDevModePlugin } from 'rxdb/plugins/dev-mode';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoreSettings as PricingSettings } from '@tallyui/core';
import {
  addPrinterProfileCollection, createOrderBuilder, useStoreSettings, type PosOrder, type PrinterProfile, type ReceiptData,
} from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import ProductsScreen from '../components/sale-screen';
import { CartNoteSheet } from '../components/cart-note';
import { paidReceiptData, receiptPrintersFor } from '../components/receipt-pickers';
import { ReceiptReprintView } from '../components/receipt-reprint-view';
import { useOutboxContext, useOutboxOrders } from '../lib/outbox-context';
import { BUILT_IN_PRINTER } from '../lib/printers';
import { savePrintingSettings } from '../lib/printing-settings';
import {
  giftReceiptPage, receiptPrintPage, receiptTemplatePage, sampleReceipt, saveReceiptPrinter, saveReceiptTemplate, standardReceiptPage,
} from '../lib/receipt-templates';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { fetchStoreSettings, saveCachedSettings, type StoreSettings } from '../lib/store-settings';
import { offersReceiptPickers } from '../lib/thermal-printing';
import { capabilities } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { sessionFixture } from './session-fixture';
import { confirmOfflineTake, pickMethod, take } from './tender-pane';
import { setWindowWidth } from './window-width';

// The OS print dialog, faked.
const native = vi.hoisted(() => ({ print: vi.fn<(html: string) => Promise<void>>() }));
vi.mock('../lib/native-print', () => ({ nativePrintHtml: native.print }));
// The real page builders, watched so a test can read the receipt the paid screen printed.
vi.mock('../lib/receipt-templates', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/receipt-templates')>();
  return { ...actual, receiptPrintPage: vi.fn(actual.receiptPrintPage) };
});
vi.mock('../lib/pos-connector', async (importOriginal) => (await import('./pos-connector-mock')).mockPosConnector(importOriginal));
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, router: { replace: vi.fn() }, Stack: { Screen: () => null } }));
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(), useOutboxOrders: vi.fn() }));
vi.mock('../lib/register-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
const shelf = vi.hoisted(() => ({ products: [] as unknown[], state: 'synced' }));
vi.mock('../lib/use-replicated-products', () => ({
  useReplicatedProducts: () => ({ products: shelf.products, state: shelf.state, error: null, pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn() }),
}));
vi.mock('@tallyui/pos', async (importOriginal) => ({ ...await importOriginal<typeof import('@tallyui/pos')>(), useStoreSettings: vi.fn() }));
vi.mock('../lib/store-settings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn(),
}));

addRxPlugin(RxDBDevModePlugin);
const session = { baseUrl: 'https://store.test', email: 'cashier@store.test', token: 'token' };
const settings: StoreSettings = { storeName: 'Test shop', currency: 'EUR', location: { id: 'loc', name: 'Main', addressLine: '1 High Street', countryCode: 'dk' } };
const pricing: PricingSettings = { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 } };
const shirt = { id: 'shirt', title: 'Shirt', status: 'published', variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12.5, currency_code: 'eur' }] }] };
const counter: PrinterProfile = {
  id: 'counter', name: 'Counter', connectionType: 'network', vendor: 'epson', address: '192.168.1.50', port: 9100, language: 'esc-pos',
  autoOpenDrawer: true, drawerConnector: 'pin2', isDefault: true,
};
const sample = sampleReceipt({ name: 'Test shop', address: '1 High Street', currency: 'EUR' });

const requests = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, status: 200, text: async () => '<response success="true"/>' }));
const eposCalls = () => requests.mock.calls.filter(([url]) => String(url).includes('/epos/'));
let db: RxDatabase;
let orders: RxCollection<PosOrder>;
let printers: Awaited<ReturnType<typeof addPrinterProfileCollection>>;
const original = Platform.OS;

beforeEach(async () => {
  Platform.OS = 'ios';
  native.print.mockReset().mockResolvedValue(undefined);
  db = await createRxDatabase({ name: `nativereceipt${randomToken(8)}`, multiInstance: false, storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }) });
  orders = { database: db } as unknown as RxCollection<PosOrder>;
  printers = await addPrinterProfileCollection(db);
  await printers.insert(BUILT_IN_PRINTER);
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  vi.stubGlobal('fetch', requests);
  vi.mocked(useOutboxOrders).mockReturnValue(orders);
  vi.mocked(useOutboxContext).mockReturnValue({ orders, record: vi.fn(), state: { pending: 0, sending: false }, recent: [], savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn().mockResolvedValue(true), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn().mockResolvedValue(false) });
  vi.mocked(fetchStoreSettings).mockResolvedValue(settings);
  vi.mocked(useStoreSettings).mockReturnValue({ state: 'ready', settings: pricing, refresh: () => {} });
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
  capabilities.mockResolvedValue(undefined);
});
afterEach(async () => {
  Platform.OS = original;
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  shelf.products = [];
  shelf.state = 'synced';
  await db.close();
});

describe('the page builders', () => {
  it('sets awaitingStore on paid receipt data only when requested', () => {
    const order = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } }).getSnapshot();
    const args = { order, store: { name: 'Test shop' }, cashier: 'Sam', registerId: 'register-1' };
    expect(paidReceiptData({ ...args, awaitingStore: true }).awaitingStore).toBe(true);
    expect(paidReceiptData(args)).not.toHaveProperty('awaitingStore');
    expect(paidReceiptData({ ...args, awaitingStore: false })).not.toHaveProperty('awaitingStore');
  });

  it("the Standard page carries the order number, a line and the total", () => {
    const page = standardReceiptPage(sample);
    expect(page.startsWith('<!doctype html>')).toBe(true);
    for (const expected of ['Sample', 'Sample item', '17.50']) expect(page).toContain(expected);
  });

  it('prints the thermal page for a paper template and the Standard page otherwise', () => {
    expect(receiptPrintPage('thermal-80mm', sample)).toBe(receiptTemplatePage('80mm', sample));
    expect(receiptPrintPage('thermal-58mm', sample)).toBe(receiptTemplatePage('58mm', sample));
    expect(receiptPrintPage('standard', sample)).toBe(standardReceiptPage(sample));
  });
});

describe("the paid screen on an iOS till", () => {
  async function completeSale() {
    setWindowWidth(1280, 800);
    shelf.products = [shirt];
    saveCachedSettings(localStorage, session.baseUrl, settings);
    await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
    fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
    await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
    pickMethod(shelf.state === 'offline' ? 'cash' : 'external');
    take();
    if (shelf.state === 'offline') await confirmOfflineTake();
    await screen.findByTestId('paid-footer');
  }
  const printed = () => vi.mocked(receiptPrintPage).mock.calls.at(-1)![1] as ReceiptData;

  it('previews and prints Gift without prices, then switches back to Standard', async () => {
    await completeSale();
    fireEvent.click(await screen.findByTestId('receipt-template-select'));
    fireEvent.click(await screen.findByTestId('receipt-template-option-gift'));
    const gift = await screen.findByTestId('gift-receipt');
    expect(screen.queryByTestId('paid-receipt')).toBeNull();
    expect(gift.textContent).toContain('Shirt');
    expect(within(gift).getByText('1')).toBeTruthy();
    for (const price of ['12.5', '€', 'Total']) expect(gift.textContent).not.toContain(price);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Print receipt' })); });
    expect(native.print).toHaveBeenLastCalledWith(giftReceiptPage(printed()));

    fireEvent.click(screen.getByTestId('receipt-template-select'));
    fireEvent.click(await screen.findByTestId('receipt-template-option-standard'));
    expect(await screen.findByTestId('paid-receipt')).toBeTruthy();
    expect(screen.queryByTestId('gift-receipt')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Print again' })); });
    expect(native.print).toHaveBeenLastCalledWith(standardReceiptPage(printed()));
  });

  it('prints the awaiting line on the Standard page and shows it on Gift for an offline sale', async () => {
    shelf.state = 'offline';
    const outbox = useOutboxContext();
    vi.mocked(outbox.record).mockImplementation(async (order) => {
      vi.mocked(useOutboxContext).mockReturnValue({ ...outbox, recent: [order], state: { pending: 1, sending: false } });
    });
    await completeSale();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Print receipt' })); });
    expect(native.print).toHaveBeenCalledWith(expect.stringContaining('<body><div data-receipt-awaiting-store="">Awaiting store · not yet confirmed</div>'));
    fireEvent.click(screen.getByTestId('receipt-template-select'));
    fireEvent.click(await screen.findByTestId('receipt-template-option-gift'));
    expect((await screen.findByTestId('gift-receipt')).textContent).toMatch(/^Awaiting store · not yet confirmed/);
  });

  it('prints the Standard page through the OS print dialog and says so', async () => {
    await completeSale();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Print receipt' })); });
    expect(receiptPrintPage).toHaveBeenCalledWith('standard', expect.anything());
    expect(native.print).toHaveBeenCalledTimes(1);
    expect(native.print).toHaveBeenCalledWith(standardReceiptPage(printed()));
    expect(native.print.mock.calls[0]![0]).toContain('Shirt');
    expect(screen.getByTestId('paid-print-done').textContent).toBe('Sent to the print dialog');
    expect(screen.getByRole('button', { name: 'Print again' })).toBeTruthy();
  });

  it('shows the thermal 80mm receipt and prints its page with the system printer chosen', async () => {
    saveReceiptTemplate(localStorage, session.baseUrl, 'thermal-80mm');
    await completeSale();
    expect(screen.queryByTestId('receipt-thermal-frame')).toBeNull();
    expect(screen.getByTestId('receipt-thermal-native').textContent).toContain('Shirt');
    expect(screen.queryByTestId('paid-receipt')).toBeNull();
    expect(screen.getByTestId('receipt-printer-select').textContent).toBe('Auto — Print dialog');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Print receipt' })); });
    expect(native.print).toHaveBeenCalledTimes(1);
    expect(native.print).toHaveBeenCalledWith(receiptTemplatePage('80mm', printed()));
    expect(eposCalls()).toHaveLength(0);
  });

  it('a network printer chosen prints through the network (at1), never the OS print dialog', async () => {
    await printers.insert(counter);
    saveReceiptTemplate(localStorage, session.baseUrl, 'thermal-80mm');
    saveReceiptPrinter(localStorage, session.baseUrl, 'thermal-80mm', 'counter');
    await completeSale();
    expect((await screen.findByTestId('receipt-printer-select')).textContent).toBe('Auto — Counter');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Print receipt' })); });
    expect(eposCalls()).toHaveLength(1);
    expect(native.print).not.toHaveBeenCalled();
    expect(screen.getByTestId('paid-print-done').textContent).toBe('Printed to Counter');
  });

  it('auto-prints a sale once', async () => {
    savePrintingSettings(localStorage, session.baseUrl, { autoPrintReceipt: true });
    await completeSale();
    expect((await screen.findByTestId('paid-print-done')).textContent).toBe('Sent to the print dialog');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 150)); });
    expect(native.print).toHaveBeenCalledTimes(1);
    expect(native.print).toHaveBeenCalledWith(standardReceiptPage(printed()));
  });

  it("a failed print says so with the footer's own words", async () => {
    native.print.mockRejectedValue(new Error('cancelled'));
    await completeSale();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Print receipt' })); });
    expect(screen.getByTestId('paid-print-status').textContent).toBe("Couldn't print. Try again.");
    expect(native.print).toHaveBeenCalledTimes(1);
  });
});

describe('the Orders reprint on an iOS till', () => {
  it('shows the customer, options and note on Gift without prices', async () => {
    const receipt = {
      ...sample, header: { ...sample.header, customer: 'Sam Lee', cashierKind: 'till' as const, cashier: 'Front' },
      lineItems: [{ ...sample.lineItems[0]!, sku: 'BLUE', attributes: { Colour: 'Blue' } }, sample.lineItems[1]!],
      footer: { note: 'Happy birthday!' },
    };
    await act(async () => { render(<><ReceiptReprintView orders={orders} receipt={receipt} onBack={vi.fn()} testID="reprint" /><PortalHost /></>); });
    fireEvent.click(screen.getByTestId('receipt-template-select'));
    fireEvent.click(await screen.findByTestId('receipt-template-option-gift'));
    const text = (await screen.findByTestId('gift-receipt')).textContent;
    for (const value of ['Till Front', 'Customer Sam Lee', 'Sample item', 'Colour: Blue', 'BLUE', 'A message for you', 'Happy birthday!']) {
      expect(text).toContain(value);
    }
    expect(text).not.toMatch(/€|Total|5\.00|7\.50|10\.00|17\.50/);
    expect(screen.queryByTestId('receipt-order')).toBeNull();
  });

  it("prints that receipt's page for the chosen template", async () => {
    saveReceiptTemplate(localStorage, session.baseUrl, 'thermal-58mm');
    await act(async () => { render(<><ReceiptReprintView orders={orders} receipt={sample} onBack={vi.fn()} testID="reprint" /><PortalHost /></>); });
    expect(screen.getByTestId('receipt-thermal-native').textContent).toContain('Sample');
    expect(screen.queryByTestId('gift-receipt')).toBeNull();
    expect(screen.queryByTestId('receipt-thermal-frame')).toBeNull();
    expect(screen.getByTestId('receipt-thermal-native')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Print receipt' })); });
    expect(native.print).toHaveBeenCalledTimes(1);
    expect(native.print).toHaveBeenCalledWith(receiptTemplatePage('58mm', sample));
  });

  it('prints the Standard page with Standard chosen', async () => {
    await act(async () => { render(<><ReceiptReprintView orders={orders} receipt={sample} onBack={vi.fn()} testID="reprint" /><PortalHost /></>); });
    expect(screen.queryByTestId('receipt-thermal-native')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Print receipt' })); });
    expect(native.print).toHaveBeenCalledTimes(1);
    expect(native.print).toHaveBeenCalledWith(standardReceiptPage(sample));
  });
});

it('keeps the web reprint of Gift in the HTML frame', async () => {
  Platform.OS = 'web';
  await act(async () => { render(<><ReceiptReprintView orders={orders} receipt={sample} onBack={vi.fn()} testID="reprint" /><PortalHost /></>); });
  fireEvent.click(screen.getByTestId('receipt-template-select'));
  fireEvent.click(await screen.findByTestId('receipt-template-option-gift'));
  expect((await screen.findByTestId('receipt-thermal-frame')).getAttribute('srcdoc')).toContain('Gift Receipt');
  expect(screen.queryByTestId('gift-receipt')).toBeNull();
});

describe("the cart note on an iOS till", () => {
  function sheet() {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
    builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount: 1250, currency: 'EUR' } });
    const order = builder.getSnapshot();
    render(<><CartNoteSheet open onOpenChange={vi.fn()} value="" onChangeText={vi.fn()} cartSide="right" phone={false} order={order}
      store={{ name: 'Test shop' }} cashier="Ann" registerId="register-1" /><PortalHost /></>);
    const receipt = paidReceiptData({ order, store: { name: 'Test shop' }, cashier: 'Ann', registerId: 'register-1' });
    // An unpaid cart's receipt is marked as a draft, as TallyUI marks a live order.
    return { ...receipt, header: { ...receipt.header, orderNumber: `${order.id.slice(-8)} (draft)` } };
  }

  it("offers Print, prints the sale's Standard page once, and Back returns to the form", async () => {
    const page = standardReceiptPage(sheet());
    await act(async () => { fireEvent.click(screen.getByTestId('cart-note-print')); });
    expect(screen.getByTestId('cart-note-receipt-view')).toBeTruthy();
    expect(native.print).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Print receipt' })); });
    expect(native.print).toHaveBeenCalledTimes(1);
    expect(native.print).toHaveBeenCalledWith(page);
    expect(page).toContain('Shirt');
    expect(page).toContain('(draft)');
    expect(screen.getByRole('button', { name: 'Print again' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.queryByTestId('cart-note-receipt-view')).toBeNull();
    expect(screen.getByTestId('cart-note-field')).toBeTruthy();
  });

  it('prints the Thermal 80 mm page through the OS print dialog when chosen', async () => {
    saveReceiptTemplate(localStorage, session.baseUrl, 'thermal-80mm');
    const receipt = sheet();
    await act(async () => { fireEvent.click(screen.getByTestId('cart-note-print')); });
    expect(screen.getByTestId('receipt-printer-select').textContent).toBe('Auto — Print dialog');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Print receipt' })); });
    expect(native.print).toHaveBeenCalledTimes(1);
    expect(native.print).toHaveBeenCalledWith(receiptTemplatePage('80mm', receipt));
    expect(eposCalls()).toHaveLength(0);
  });
});

describe('on an Android till', () => {
  beforeEach(() => { Platform.OS = 'android'; });

  it('offers the pickers, and the Printer picker lists the system printer and no network printer', () => {
    expect(offersReceiptPickers([BUILT_IN_PRINTER, counter])).toBe(true);
    expect(receiptPrintersFor('thermal-80mm', [BUILT_IN_PRINTER, counter]).map((profile) => profile.id)).toEqual([BUILT_IN_PRINTER.id]);
  });
});
