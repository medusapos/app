// @vitest-environment jsdom
// The app draws a dialog's children at the root PortalHost, outside OutboxProvider (app/_layout.tsx). Here the outbox is
// a real context with the PortalHost outside it too, so a sheet's content that reads the outbox itself gets null.
import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RxCollection } from 'rxdb';
import type { StoreOrder } from '@tallyui/core';
import { createOrderBuilder, finalizeOrder, type PosOrder } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { CartNoteSheet } from '../components/cart-note';
import { CartSettingsButton } from '../components/cart-settings';
import { OrderDetailSheet } from '../components/order-detail-sheet';
import { StoreOrderDetailSheet } from '../components/store-order-detail-sheet';
import { DEFAULT_CART_SETTINGS } from '../lib/cart-settings';
import { openOrderStore } from '../lib/order-store';
import { printerProfilesOf } from '../lib/printers';
import { DEFAULT_PRINTING_SETTINGS } from '../lib/printing-settings';
import { printSalePage, saveReceiptTemplate } from '../lib/receipt-templates';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { saveCachedSettings } from '../lib/store-settings';
import { printReceiptToNetwork } from '../lib/thermal-printing';

const { Outbox } = await vi.hoisted(async () => {
  const { createContext } = await import('react');
  return { Outbox: createContext<unknown>(null) };
});
vi.mock('../lib/outbox-context', async () => {
  const { useContext } = await import('react');
  return { useOutboxOrders: () => useContext(Outbox) };
});
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/receipt-templates', async (original) => ({
  ...await original<typeof import('../lib/receipt-templates')>(), printSalePage: vi.fn(),
}));
vi.mock('../lib/thermal-printing', async (original) => ({
  ...await original<typeof import('../lib/thermal-printing')>(), printReceiptToNetwork: vi.fn(async () => {}),
}));

const BASE = 'https://store.test';
const counter = { id: 'counter', name: 'Counter', connectionType: 'network' as const, vendor: 'epson' as const, language: 'esc-pos' as const,
  address: '10.0.0.5', port: 8008, isDefault: false };
const formatDate = (iso: string) => iso.slice(0, 10);
let store: Awaited<ReturnType<typeof openOrderStore>>;

beforeEach(async () => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } });
  saveSession(localStorage, { baseUrl: BASE, email: 'admin@store.test', token: 'token' });
  saveCachedSettings(localStorage, BASE, { storeName: 'Default Store', currency: 'EUR', location: { id: 'loc_1', name: 'Main', countryCode: 'dk' } });
  saveReceiptTemplate(localStorage, BASE, 'thermal-80mm');
  store = await openOrderStore(`https://sheets-${crypto.randomUUID()}.test`);
});
afterEach(async () => { cleanup(); await store.close(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

const addPrinter = (more = {}) => printerProfilesOf(store.orders)!.insert({ ...counter, ...more });
const mount = (component: ReactElement) => act(async () => {
  render(<SessionProvider><Outbox.Provider value={store.orders as RxCollection<PosOrder>}>{component}</Outbox.Provider><PortalHost /></SessionProvider>);
});

function build() {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
  return builder;
}
async function openTillReceipt() {
  const builder = build();
  builder.addPayment({ method: 'cash', amountMinor: 1200 });
  await addPrinter();
  await mount(<OrderDetailSheet order={{ ...finalizeOrder(builder.getSnapshot()), syncStatus: 'applied' }} onClose={vi.fn()}
    formatDate={formatDate} onRetry={vi.fn()} onFlush={vi.fn()} />);
  fireEvent.click(screen.getByTestId('order-detail-receipt'));
}
async function expectPickers() {
  await waitFor(() => expect(screen.getByTestId('receipt-printer-select').textContent).toBe('Auto — Counter'));
  expect(screen.getByTestId('receipt-template-select').textContent).toContain('80mm');
}

it("a till sale's receipt from Orders offers the network printer", async () => {
  await openTillReceipt();
  await expectPickers();
});

it("a store order's receipt offers the network printer", async () => {
  await addPrinter();
  const order: StoreOrder = { id: 'order_1', reference: '1001', status: 'completed', placedAt: '2026-11-30T09:00:00.000Z', currency: 'EUR',
    pricesIncludeTax: false, customer: null, fees: [], taxLines: [], taxMinor: 0, refunds: [], discountMinor: 0, discountTaxMinor: 0, coupons: [],
    lines: [{ id: 'shirt', name: 'Blue shirt', quantity: 1, subtotalMinor: 1200, subtotalTaxMinor: 0, totalMinor: 1200, taxMinor: 0 }],
    shipping: [], totalMinor: 1200, payments: [{ method: 'cash', amountMinor: 1200 }], clientOrderId: 'pos_sale_1' };
  await mount(<StoreOrderDetailSheet order={order} onClose={vi.fn()} formatDate={formatDate} />);
  fireEvent.click(screen.getByTestId('order-detail-receipt'));
  await expectPickers();
});

it("the cart's Order details receipt offers the network printer", async () => {
  vi.stubGlobal('print', vi.fn());
  await addPrinter();
  await mount(<CartNoteSheet open onOpenChange={vi.fn()} value="" onChangeText={vi.fn()} cartSide="right" phone={false}
    order={build().getSnapshot()} store={{ name: 'Default Store' }} cashier="Ada" registerId="till-1" />);
  fireEvent.click(screen.getByTestId('cart-note-print'));
  await expectPickers();
});

it.each([true, false])('Cart Settings shows the drawer printer row (a printer opens the drawer: %s)', async (autoOpenDrawer) => {
  await addPrinter({ autoOpenDrawer });
  await mount(<CartSettingsButton settings={{ ...DEFAULT_CART_SETTINGS, openDrawerOnMovement: true }} save={vi.fn()} reset={vi.fn()}
    printing={{ settings: DEFAULT_PRINTING_SETTINGS, save: vi.fn() }} />);
  fireEvent.click(screen.getByTestId('cart-settings-button'));
  expect((await screen.findByTestId('cart-settings-drawer-setup')).textContent).toBe(autoOpenDrawer ? 'Change' : 'Set up');
  if (autoOpenDrawer) expect(screen.getByTestId('cart-settings-drawer-printer').textContent).toBe('DrawerCounter');
  else expect(screen.getByTestId('cart-settings-drawer-none')).toBeTruthy();
});

it('Print on a reprint sends the receipt to the network printer, not to the print dialog', async () => {
  const dialog = vi.fn();
  vi.stubGlobal('print', dialog);
  await openTillReceipt();
  await expectPickers();
  await act(async () => { fireEvent.click(screen.getByTestId('paid-print')); });
  expect(printReceiptToNetwork).toHaveBeenCalledTimes(1);
  expect(vi.mocked(printReceiptToNetwork).mock.calls[0]![0]).toMatchObject({ id: 'counter' });
  expect(printSalePage).not.toHaveBeenCalled();
  expect(dialog).not.toHaveBeenCalled();
});
