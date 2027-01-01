// @vitest-environment jsdom
// v2's Cart Settings "Automatically show receipt after checkout" (row 05d.3) and auto-print switch.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import type { PosOrder } from '@tallyui/pos';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
import { PRINT_AND_NEW_SALE_LABEL } from '../components/paid-footer';
import { DEFAULT_CART_SETTINGS, loadCartSettings, saveCartSettings } from '../lib/cart-settings';
import { openOrderStore } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { DEFAULT_PRINTING_SETTINGS, loadPrintingSettings, savePrintingSettings } from '../lib/printing-settings';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { sessionFixture } from './session-fixture';
import { fetchStoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { setWindowWidth } from './window-width';
import { takeLeg } from './tender-pane';

vi.mock('../lib/pos-connector', async (original) => (await import('./pos-connector-mock')).mockPosConnector(original));
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, Stack: { Screen: () => null } }));
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }] }));
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(), useOutboxOrders: () => null }));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
vi.mock('../lib/register-context', async (original) => ({
  ...await original<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
vi.mock('../lib/store-settings', async (original) => ({
  ...await original<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn(),
}));

let store: Awaited<ReturnType<typeof openOrderStore>>;
let baseUrl: string;
const email = 'admin@store.test';
let outbox: ReturnType<typeof useOutboxContext>;
let rerender: ReturnType<typeof render>['rerender'];
const record = vi.fn(async (_order: PosOrder) => {});
const newSaleButton = () => screen.queryByTestId('paid-new-sale');
beforeEach(async () => {
  setWindowWidth(1280);
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  baseUrl = `https://auto-show-${crypto.randomUUID()}.test`;
  const session = { baseUrl, email, token: 'jwt',
    capabilities: { orderCreate: 4, taxRounding: { granularity: 'per_order' as const, mode: 'half_away_from_zero' as const } } };
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
  capabilities.mockResolvedValue(session.capabilities);
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  vi.mocked(fetchStoreSettings).mockResolvedValue({ storeName: 'Test shop', currency: 'EUR',
    location: { id: 'loc', name: 'Main', countryCode: 'dk' } });
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
    variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 19.2, currency_code: 'eur' }] }] }],
    state: 'synced', error: null, lastSyncedAt: null, stockOverlay: undefined, lastStockCheckAt: null,
    reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
  store = await openOrderStore(session.baseUrl);
  record.mockReset().mockResolvedValue(undefined);
  outbox = { orders: store.orders, record, state: { pending: 0, sending: false },
    recent: [], savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn(async () => true) };
  vi.mocked(useOutboxContext).mockReturnValue(outbox);
});
afterEach(async () => {
  cleanup();
  await store.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function mount() {
  await act(async () => { ({ rerender } = render(<><ProductsScreen /><PortalHost /></>)); });
  await screen.findByTestId('product-tile-Shirt');
}
/** Sells the Shirt for cash: Checkout, one cash leg for the full total. */
async function sellShirt() {
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  await act(async () => { takeLeg('cash', '24.00'); });
}
/** The till is back on a new, empty sale: the product grid and the empty cart, with no Shirt line. */
async function expectNextSale() {
  await waitFor(() => {
    expect(screen.getByTestId('product-tile-Shirt')).toBeTruthy();
    expect(screen.getByTestId('cart-empty')).toBeTruthy();
  });
  expect(newSaleButton()).toBeNull();
  expect(screen.queryByRole('button', { name: 'Edit quantity of Shirt' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Remove Shirt' })).toBeNull();
}

// The keypad tender pane's steps exceed the 5 s default on CI runners.
it.each([false, true])('announces the store number only for a skipped receipt (auto-show: %s)', async (autoShowReceipt) => {
  if (!autoShowReceipt) saveCartSettings(localStorage, baseUrl, { ...DEFAULT_CART_SETTINGS, autoShowReceipt });
  await mount();
  await sellShirt();
  if (autoShowReceipt) await screen.findByRole('button', { name: 'New sale' });
  else await expectNextSale();
  expect(screen.queryByTestId('sale-done-toast')).toBeNull();
  outbox.recent = [{ ...record.mock.calls[0][0], serverRefs: { orderId: 'order_1', displayId: '1042', totalMinor: 2400 }, syncStatus: 'applied' }];
  await act(async () => { rerender(<><ProductsScreen /><PortalHost /></>); });
  if (autoShowReceipt) {
    expect(screen.queryByTestId('sale-done-toast')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'New sale' }));
    await expectNextSale();
    expect(screen.queryByTestId('sale-done-toast')).toBeNull();
  } else {
    expect(screen.getByTestId('sale-done-toast').textContent).toBe('Payment completed for order #1042');
  }
}, 15000);

it('keeps the tablet paid layout when the keyboard shrinks the visual viewport', async () => {
  const { clientWidth, clientHeight } = document.documentElement;
  setWindowWidth(960, 640);
  try {
    await mount();
    await sellShirt();
    await screen.findByTestId('paid-layout');
    Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: 300 });
    fireEvent.resize(window);
    expect(window.innerHeight).toBe(640);
    expect(screen.getByTestId('paid-layout')).toBeTruthy();
  } finally {
    act(() => setWindowWidth(clientWidth, clientHeight));
  }
}, 15000);

it('explains which lines stay last when sorting cart items', async () => {
  await mount();
  fireEvent.click(screen.getByTestId('cart-settings-button'));
  expect(screen.getByTestId('cart-settings-sort-items-hint').textContent).toBe('Fees and shipping always stay last');
});

it('shows the print dialog hint only when auto-print is on and auto-show is off', async () => {
  await mount();
  fireEvent.click(screen.getByTestId('cart-settings-button'));
  const autoShow = screen.getByTestId('cart-settings-auto-show-receipt');
  expect(screen.queryByTestId('cart-settings-auto-print-hint')).toBeNull();
  fireEvent.click(autoShow);
  expect(loadCartSettings(localStorage, baseUrl, email).autoShowReceipt).toBe(false);
  expect(screen.queryByTestId('cart-settings-auto-print-hint')).toBeNull();
  fireEvent.click(screen.getByTestId('cart-settings-auto-print-receipt'));
  expect(loadPrintingSettings(localStorage, baseUrl, email).autoPrintReceipt).toBe(true);
  expect(screen.getByTestId('cart-settings-auto-print-hint').textContent).toBe('Without a receipt printer, the print dialog opens after each sale.');
  fireEvent.click(autoShow);
  expect(loadCartSettings(localStorage, baseUrl, email).autoShowReceipt).toBe(true);
  expect(screen.queryByTestId('cart-settings-auto-print-hint')).toBeNull();
});

it('puts the column and sub-flag switches before their labels', async () => {
  await mount();
  fireEvent.click(screen.getByTestId('cart-settings-button'));
  for (const id of ['cart-settings-column-price', 'cart-settings-column-price-onSale']) {
    const toggle = screen.getByTestId(id);
    const label = toggle.parentElement!.querySelector(`#${id}-label`)!;
    expect(toggle.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
});

it.each(['quantity', 'name', 'price'])('hides only the nested switch for %s when the column is off', async (column) => {
  await mount();
  fireEvent.click(screen.getByTestId('cart-settings-button'));
  const nested = { quantity: 'quantity-split', name: 'name-sku', price: 'price-onSale' };
  for (const id of Object.values(nested)) {
    expect(screen.getByTestId(`cart-settings-column-${id}`)).toBeTruthy();
  }
  fireEvent.click(screen.getByTestId(`cart-settings-column-${column}`));
  for (const [parent, id] of Object.entries(nested)) {
    const toggle = screen.queryByTestId(`cart-settings-column-${id}`);
    if (parent === column) expect(toggle).toBeNull();
    else expect(toggle).toBeTruthy();
  }
  expect(screen.getByTestId('cart-settings-column-sku')).toBeTruthy();
});

it('keeps On Sale off while Price is hidden and when it is shown again', async () => {
  await mount();
  fireEvent.click(screen.getByTestId('cart-settings-button'));
  fireEvent.click(screen.getByTestId('cart-settings-column-price-onSale'));
  fireEvent.click(screen.getByTestId('cart-settings-column-price'));
  expect(screen.queryByTestId('cart-settings-column-price-onSale')).toBeNull();
  expect(loadCartSettings(localStorage, baseUrl, email).columns.price).toEqual({ show: false, onSale: false });
  fireEvent.click(screen.getByTestId('cart-settings-column-price'));
  expect(screen.getByTestId('cart-settings-column-price-onSale').getAttribute('aria-checked')).toBe('false');
});

it('keeps the nested switches of columns that saved settings do not name', async () => {
  saveCartSettings(localStorage, baseUrl, { ...DEFAULT_CART_SETTINGS, columns: {} });
  await mount();
  fireEvent.click(screen.getByTestId('cart-settings-button'));
  for (const id of ['quantity-split', 'name-sku', 'price-onSale']) {
    expect(screen.getByTestId(`cart-settings-column-${id}`)).toBeTruthy();
  }
});

it('shows the receipt after checkout by default', async () => {
  await mount();
  await sellShirt();
  await screen.findByRole('button', { name: 'New sale' });
  expect(record).toHaveBeenCalledOnce();
}, 15000);

it('turns the switch off in Cart Settings, saves it, and then skips the receipt', async () => {
  await mount();
  fireEvent.click(screen.getByTestId('cart-settings-button'));
  const toggle = screen.getByTestId('cart-settings-auto-show-receipt');
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(toggle);
  expect(screen.getByTestId('cart-settings-auto-show-receipt').getAttribute('aria-checked')).toBe('false');
  fireEvent.click(screen.getByTestId('cart-settings-close'));
  expect(loadCartSettings(localStorage, baseUrl, email).autoShowReceipt).toBe(false);
  await sellShirt();
  await expectNextSale();
  expect(record).toHaveBeenCalledOnce();
}, 15000);

it('turns Complete sale when paid off in Cart Settings and saves only that switch', async () => {
  await mount();
  fireEvent.click(screen.getByTestId('cart-settings-button'));
  expect(screen.getByTestId('cart-settings-complete-on-paid').getAttribute('aria-checked')).toBe('true');
  fireEvent.click(screen.getByTestId('cart-settings-complete-on-paid'));
  expect(screen.getByTestId('cart-settings-complete-on-paid').getAttribute('aria-checked')).toBe('false');
  fireEvent.click(screen.getByTestId('cart-settings-close'));
  expect(loadCartSettings(localStorage, baseUrl, email)).toEqual({ ...DEFAULT_CART_SETTINGS, completeOnPaid: false });
}, 15000);

it('a till with auto-print on before the move still has it on: Cart Settings reads on and a checkout prints', async () => {
  savePrintingSettings(localStorage, baseUrl, { autoPrintReceipt: true });
  const print = vi.spyOn(window, 'print').mockImplementation(() => {});
  await mount();
  fireEvent.click(screen.getByTestId('cart-settings-button'));
  expect(screen.getByTestId('cart-settings-auto-print-receipt').getAttribute('aria-checked')).toBe('true');
  fireEvent.click(screen.getByTestId('cart-settings-close'));
  await sellShirt();
  await waitFor(() => expect(print).toHaveBeenCalledOnce());
}, 15000);

it('toggling auto-print in Cart Settings changes the setting the print path reads', async () => {
  const print = vi.spyOn(window, 'print').mockImplementation(() => {});
  await mount();
  fireEvent.click(screen.getByTestId('cart-settings-button'));
  const toggle = screen.getByTestId('cart-settings-auto-print-receipt');
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(toggle);
  expect(loadPrintingSettings(localStorage, baseUrl, email).autoPrintReceipt).toBe(true);
  fireEvent.click(screen.getByTestId('cart-settings-close'));
  await sellShirt();
  await waitFor(() => expect(print).toHaveBeenCalledOnce());
  const done = screen.getByTestId('paid-new-sale');
  expect(done.textContent).toBe(PRINT_AND_NEW_SALE_LABEL);
  // The button is off until the automatic print settles, which is after print() was called; a tap before that does nothing.
  await waitFor(() => expect(screen.getByTestId('paid-new-sale').getAttribute('aria-disabled')).not.toBe('true'));
  fireEvent.click(done);
  await expectNextSale();
  fireEvent.click(screen.getByTestId('cart-settings-button'));
  fireEvent.click(screen.getByTestId('cart-settings-auto-print-receipt'));
  expect(loadPrintingSettings(localStorage, baseUrl, email).autoPrintReceipt).toBe(false);
  fireEvent.click(screen.getByTestId('cart-settings-close'));
  await sellShirt();
  await screen.findByRole('button', { name: 'New sale' });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
  expect(print).toHaveBeenCalledOnce();
}, 15000);

it('Restore Default Settings turns auto-print back off, and the next checkout does not print', async () => {
  savePrintingSettings(localStorage, baseUrl, { autoPrintReceipt: true });
  const print = vi.spyOn(window, 'print').mockImplementation(() => {});
  await mount();
  fireEvent.click(screen.getByTestId('cart-settings-button'));
  expect(screen.getByTestId('cart-settings-auto-print-receipt').getAttribute('aria-checked')).toBe('true');
  fireEvent.click(screen.getByTestId('cart-settings-restore'));
  expect(screen.getByTestId('cart-settings-auto-print-receipt').getAttribute('aria-checked')).toBe(String(DEFAULT_PRINTING_SETTINGS.autoPrintReceipt));
  expect(loadPrintingSettings(localStorage, baseUrl, email)).toEqual(DEFAULT_PRINTING_SETTINGS);
  fireEvent.click(screen.getByTestId('cart-settings-close'));
  await sellShirt();
  await screen.findByRole('button', { name: 'New sale' });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
  expect(print).not.toHaveBeenCalled();
}, 15000);

it('Restore Default Settings still resets the cart settings alongside auto-print', async () => {
  saveCartSettings(localStorage, baseUrl, { ...DEFAULT_CART_SETTINGS, autoShowReceipt: false, cartSide: 'left' });
  savePrintingSettings(localStorage, baseUrl, { autoPrintReceipt: true });
  await mount();
  fireEvent.click(screen.getByTestId('cart-settings-button'));
  fireEvent.click(screen.getByTestId('cart-settings-restore'));
  expect(loadCartSettings(localStorage, baseUrl, email)).toEqual(DEFAULT_CART_SETTINGS);
  expect(screen.getByTestId('cart-settings-auto-show-receipt').getAttribute('aria-checked')).toBe('true');
  expect(screen.getByTestId('cart-settings-auto-print-receipt').getAttribute('aria-checked')).toBe('false');
}, 15000);

it('with auto-show off and auto-print on, prints once from the receipt and then starts the next sale', async () => {
  saveCartSettings(localStorage, baseUrl, { ...DEFAULT_CART_SETTINGS, autoShowReceipt: false });
  savePrintingSettings(localStorage, baseUrl, { autoPrintReceipt: true });
  const shownWhilePrinting: boolean[] = [];
  let labelWhilePrinting: string | null | undefined;
  const print = vi.spyOn(window, 'print').mockImplementation(() => {
    const done = newSaleButton();
    shownWhilePrinting.push(done !== null);
    labelWhilePrinting = done?.textContent;
  });
  await mount();
  await sellShirt();
  await expectNextSale();
  expect(print).toHaveBeenCalledTimes(1);
  expect(shownWhilePrinting).toEqual([true]);
  expect(labelWhilePrinting).toBe(PRINT_AND_NEW_SALE_LABEL);
  expect(record).toHaveBeenCalledOnce();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
  expect(print).toHaveBeenCalledTimes(1);
}, 15000);

it('with auto-show off and auto-print on, a print that throws still starts the next sale', async () => {
  saveCartSettings(localStorage, baseUrl, { ...DEFAULT_CART_SETTINGS, autoShowReceipt: false });
  savePrintingSettings(localStorage, baseUrl, { autoPrintReceipt: true });
  const print = vi.spyOn(window, 'print').mockImplementation(() => { throw new Error('no printer'); });
  await mount();
  await sellShirt();
  await expectNextSale();
  expect(print).toHaveBeenCalledOnce();
  expect(record).toHaveBeenCalledOnce();
}, 15000);

it('with auto-show off and auto-print off, never prints', async () => {
  saveCartSettings(localStorage, baseUrl, { ...DEFAULT_CART_SETTINGS, autoShowReceipt: false });
  const print = vi.spyOn(window, 'print').mockImplementation(() => {});
  await mount();
  await sellShirt();
  await expectNextSale();
  expect(print).not.toHaveBeenCalled();
}, 15000);
