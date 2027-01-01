// @vitest-environment jsdom
// at1 (desk ruling 2026-12-09, A2): an iOS till prints to and kicks the drawer of a LAN network printer, and nothing else;
// an Android till says network printers are not available yet and sends nothing.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Platform } from 'react-native';
import { addRxPlugin, createRxDatabase, randomToken, type RxCollection, type RxDatabase } from 'rxdb';
import { RxDBDevModePlugin } from 'rxdb/plugins/dev-mode';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoreSettings as PricingSettings } from '@tallyui/core';
import { addPrinterProfileCollection, useStoreSettings, type PosOrder, type PrinterProfile } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import ProductsScreen from '../components/sale-screen';
import { PrintersGroup } from '../components/printers-group';
import { useOutboxContext, useOutboxOrders } from '../lib/outbox-context';
import { BUILT_IN_PRINTER } from '../lib/printers';
import { saveReceiptPrinter, saveReceiptTemplate } from '../lib/receipt-templates';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { fetchStoreSettings, saveCachedSettings, type StoreSettings } from '../lib/store-settings';
import { drawerPrinter, offersReceiptPickers, openCashDrawer, openCashDrawerOrThrow } from '../lib/thermal-printing';
import { capabilities } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { sessionFixture } from './session-fixture';
import { pickMethod, take } from './tender-pane';
import { setWindowWidth } from './window-width';

vi.mock('../lib/pos-connector', async (importOriginal) => (await import('./pos-connector-mock')).mockPosConnector(importOriginal));
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, router: { replace: vi.fn() }, Stack: { Screen: () => null } }));
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(), useOutboxOrders: vi.fn() }));
vi.mock('../lib/register-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
const shelf = vi.hoisted(() => ({ products: [] as unknown[] }));
vi.mock('../lib/use-replicated-products', () => ({
  useReplicatedProducts: () => ({ products: shelf.products, state: 'synced', error: null, pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn() }),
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
const LAN_URL = 'http://192.168.1.50:8008/cgi-bin/epos/service.cgi?devid=local_printer&timeout=10000';

const WORKS = '<response success="true"/>';
const COVER_OPEN = '<response success="false" code="EPTR_COVER_OPEN"/>';
let printerAnswer = WORKS;
const requests = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, status: 200, text: async () => printerAnswer }));
const eposCalls = () => requests.mock.calls.filter(([url]) => String(url).includes('/epos/'));
let db: RxDatabase;
let orders: RxCollection<PosOrder>;
let warn: ReturnType<typeof vi.spyOn>;
const original = Platform.OS;

async function withPrinters(...profiles: PrinterProfile[]) {
  await (await addPrinterProfileCollection(db)).bulkInsert([BUILT_IN_PRINTER, ...profiles]);
}

beforeEach(async () => {
  db = await createRxDatabase({ name: `native${randomToken(8)}`, multiInstance: false, storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }) });
  orders = { database: db } as unknown as RxCollection<PosOrder>;
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  vi.stubGlobal('fetch', requests);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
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
  printerAnswer = WORKS;
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  warn.mockRestore();
  shelf.products = [];
  await db.close();
});

const printersGroup = async () => {
  await act(async () => { render(<><PrintersGroup session={session} /><PortalHost /></>); });
  return within(await screen.findByTestId('settings-printers'));
};

describe('on an iOS till', () => {
  beforeEach(() => { Platform.OS = 'ios'; });

  it('shows first-printer guidance when only the built-in printer exists', async () => {
    await withPrinters();
    const group = await printersGroup();
    expect(await group.findByTestId('settings-printers-empty')).toBeTruthy();
  });

  it('Settings › Printers offers Add printer, and Test print and the menu on a network row; the print dialog stays unavailable', async () => {
    await withPrinters(counter);
    const group = await printersGroup();
    expect(await group.findByRole('button', { name: 'Test print Counter' })).toBeTruthy();
    expect(group.getByRole('button', { name: 'More actions for Counter' })).toBeTruthy();
    expect(group.getByRole('button', { name: 'Add printer' })).toBeTruthy();
    expect(group.getByTestId('settings-printer-system-status').textContent).toBe('Not available on this device');
    expect(group.queryByTestId('settings-printers-android-note')).toBeNull();
  });

  it('kicks the drawer of a LAN printer once, at its ePOS address', async () => {
    await withPrinters(counter);
    await openCashDrawer(orders);
    expect(requests.mock.calls.map(([url]) => url)).toEqual([LAN_URL]);
  });

  it('sends nothing to a drawer printer on a public address, and only warns', async () => {
    await withPrinters({ ...counter, address: '8.8.8.8' });
    await expect(openCashDrawer(orders)).resolves.toBeUndefined();
    expect(requests).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('Could not open the cash drawer:', expect.anything());
  });

  it.each<[string, string, typeof requests | undefined, string]>([
    ['that does not answer', '192.168.1.50', vi.fn((_url, init) => new Promise((_, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new Error('Aborted')));
    })), 'The printer did not answer. Check it is on and connected, then try again.'],
    ['with its cover open', '192.168.1.50', vi.fn(async () => ({ ok: true, status: 200, text: async () => '<response success="false" code="EPTR_COVER_OPEN"/>' })),
      'Check the paper and close the cover, then try again.'],
    ['it cannot reach', '192.168.1.50', vi.fn(async () => { throw new TypeError('Failed to fetch'); }), "Check the printer's address and that it is on."],
    ['on a public address', '8.8.8.8', undefined, "Check the printer's address and that it is on."],
  ])('a No sale names the reason for a drawer printer %s; a sale only warns', async (_, address, answer, sentence) => {
    await withPrinters({ ...counter, address });
    if (answer) requests.mockImplementationOnce(answer).mockImplementationOnce(answer);
    // The sink gives the printer 15 s; the test does not wait for it.
    const later = globalThis.setTimeout;
    vi.stubGlobal('setTimeout', (run: () => void, ms?: number) => later(run, ms === 15_000 ? 0 : ms));
    const failure = await openCashDrawerOrThrow(orders).catch((error: unknown) => error as Error);
    expect(failure).toMatchObject({ message: sentence });
    expect(warn).toHaveBeenCalledExactlyOnceWith('Could not open the cash drawer:', (failure as Error).cause);
    await expect(openCashDrawer(orders)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(requests).toHaveBeenCalledTimes(answer ? 2 : 0);
  });

  it('a No sale without a drawer printer, or before the orders are ready, sends nothing', async () => {
    await withPrinters({ ...counter, autoOpenDrawer: false });
    await expect(openCashDrawerOrThrow(orders)).resolves.toBeUndefined();
    await expect(openCashDrawerOrThrow(null)).resolves.toBeUndefined();
    expect(requests).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('offers the receipt pickers only with a network printer', () => {
    expect(offersReceiptPickers([BUILT_IN_PRINTER])).toBe(false);
    expect(offersReceiptPickers([BUILT_IN_PRINTER, counter])).toBe(true);
  });

  it("the paid screen prints a thermal receipt through the LAN printer's network sink", async () => {
    await withPrinters(counter);
    setWindowWidth(1280, 800);
    shelf.products = [shirt];
    saveCachedSettings(localStorage, session.baseUrl, settings);
    saveReceiptTemplate(localStorage, session.baseUrl, 'thermal-80mm');
    saveReceiptPrinter(localStorage, session.baseUrl, 'thermal-80mm', 'counter');
    await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
    fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
    await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
    pickMethod('external');
    take();
    expect((await screen.findByTestId('receipt-printer-select')).textContent).toBe('Auto — Counter');
    expect(screen.queryByTestId('receipt-thermal-frame')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Print receipt' })); });
    expect(eposCalls().map(([url]) => url)).toEqual([LAN_URL]);
    expect(Buffer.from(String(eposCalls()[0]![1]?.body).match(/<command>([0-9a-f]+)<\/command>/)![1]!, 'hex').toString('latin1')).toContain('Shirt');
  });
});

describe('the cash drawer after a sale', () => {
  const SAYS = 'Check the cash drawerIt may not have opened. Check the paper and close the cover.✕';
  const toast = () => screen.queryByTestId('drawer-failed-toast');
  const openTill = async () => {
    await withPrinters(counter);
    setWindowWidth(1280, 800);
    shelf.products = [shirt];
    saveCachedSettings(localStorage, session.baseUrl, settings);
    await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  };
  const toTender = async (method: 'cash' | 'external') => {
    fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
    await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
    pickMethod(method);
  };
  const paid = async (kicks: number) => {
    await act(async () => { take(); });
    await screen.findByTestId('paid-pane');
    await waitFor(() => expect(eposCalls()).toHaveLength(kicks));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  };
  const newSale = () => waitFor(() => {
    if (screen.queryByTestId('paid-pane')) fireEvent.click(screen.getByTestId('paid-new-sale'));
    expect(screen.queryByTestId('paid-pane')).toBeNull();
  });

  it('that did not open says so on the receipt and over the cart, until a later kick works', async () => {
    printerAnswer = COVER_OPEN;
    await openTill();
    await toTender('cash');
    await paid(1);
    expect(toast()!.textContent).toBe(SAYS);
    expect(toast()!.closest('[data-print="hide"]')).toBeTruthy();
    await newSale();
    expect(toast()!.textContent).toBe(SAYS);
    // A sale that opens no drawer leaves it alone; while the payment is taken there is no host for it.
    await toTender('external');
    expect(toast()).toBeNull();
    await paid(1);
    expect(toast()!.textContent).toBe(SAYS);
    await newSale();
    printerAnswer = WORKS;
    await toTender('cash');
    await paid(2);
    expect(toast()).toBeNull();
  });

  it('says nothing after an external sale; after a failed kick it says so until Close, and again for the next one', async () => {
    printerAnswer = COVER_OPEN;
    await openTill();
    await toTender('external');
    await paid(0);
    expect(toast()).toBeNull();
    await newSale();
    await toTender('cash');
    await paid(1);
    await newSale();
    fireEvent.click(screen.getByTestId('drawer-failed-close'));
    expect(toast()).toBeNull();
    await toTender('cash');
    await paid(2);
    expect(toast()!.textContent).toBe(SAYS);
  });

  it('that did not open says so over the cart after Continue, which never shows the receipt', async () => {
    printerAnswer = COVER_OPEN;
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), record: vi.fn().mockRejectedValue(new Error('Storage full')), isStored: vi.fn().mockResolvedValue(true) });
    await openTill();
    await toTender('cash');
    await act(async () => { take(); });
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    expect(screen.getByText('Tap a product to start a sale')).toBeTruthy();
    expect((await screen.findByTestId('drawer-failed-toast')).textContent).toBe(SAYS);
    expect(eposCalls()).toHaveLength(1);
  });
});

describe('on an Android till', () => {
  beforeEach(() => { Platform.OS = 'android'; });

  it('hides first-printer guidance when only the built-in printer exists', async () => {
    await withPrinters();
    const group = await printersGroup();
    expect(group.queryByTestId('settings-printers-empty')).toBeNull();
    expect(group.queryByRole('button', { name: 'Add printer' })).toBeNull();
  });

  it('Settings › Printers says network printers are not available yet, with no Add printer', async () => {
    await withPrinters(counter);
    const group = await printersGroup();
    expect((await group.findByTestId('settings-printer-counter-status')).textContent).toBe('Not available on Android yet');
    expect(group.getByTestId('settings-printers-android-note').textContent).toBe('Network printers are not available on Android yet.');
    expect(group.queryByTestId('settings-printers-empty')).toBeNull();
    expect(group.queryByRole('button', { name: 'Add printer' })).toBeNull();
    expect(group.queryByRole('button', { name: 'Test print Counter' })).toBeNull();
  });

  it('never kicks the drawer', async () => {
    await withPrinters(counter);
    expect(drawerPrinter([counter])).toBeUndefined();
    await openCashDrawer(orders);
    expect(requests).not.toHaveBeenCalled();
  });
});
