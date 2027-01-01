// @vitest-environment jsdom
import { useState, type ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addRxPlugin, createRxDatabase, randomToken, type RxCollection, type RxDatabase } from 'rxdb';
import { RxDBDevModePlugin } from 'rxdb/plugins/dev-mode';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { orderReference } from '@tallyui/components';
import { PortalHost } from '@tallyui/primitives';
import { CustomerServiceError, formatMoney, type StoreOrder } from '@tallyui/core';
import { addPrinterProfileCollection, bindRegister, createOrderBuilder, finalizeOrder, openSession, SYSTEM_PRINTER_ID, type PosOrder } from '@tallyui/pos';
import { openOrderStore, registerCollections } from '../lib/order-store';
import { useOutboxOrders } from '../lib/outbox-context';
import { BUILT_IN_PRINTER } from '../lib/printers';
import { enqueueReceiptEmail, loadReceiptEmailQueue, receiptEmailQueueKey, useReceiptEmailQueueDrain } from '../lib/receipt-email-queue';
import { RECEIPT_ZOOM_PRINT_RULES } from '../lib/receipt-zoom';
import { useRegisterList } from '../lib/register-context';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { saveCachedSettings, type StoreSettings } from '../lib/store-settings';
import { ReceiptZoom } from '../components/receipt-zoom';
import { OrderDetailSheet } from '../components/order-detail-sheet';
import { useAddressStep } from '../lib/use-address-step';
import { loadReceiptPrinter, loadReceiptTemplate, printSalePage, saveReceiptPrinter, saveReceiptTemplate } from '../lib/receipt-templates';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('@tallyui/components', async (original) => {
  const actual = await original<typeof import('@tallyui/components')>();
  return { ...actual, Button: (props: ComponentProps<typeof actual.Button>) =>
    <actual.Button {...props} dataSet={{ ...props.dataSet, variant: props.variant ?? 'default' }} /> };
});

vi.mock('../components/receipt-zoom', async (original) => ({
  ReceiptZoom: vi.fn((await original<typeof import('../components/receipt-zoom')>()).ReceiptZoom),
}));

vi.mock('../lib/outbox-context', async (original) => ({
  ...await original<typeof import('../lib/outbox-context')>(), useOutboxOrders: vi.fn(() => null),
}));

vi.mock('../lib/register-context', async (original) => ({
  ...await original<typeof import('../lib/register-context')>(), useRegisterList: vi.fn(() => null),
}));

vi.mock('../lib/receipt-templates', async (original) => ({
  ...await original<typeof import('../lib/receipt-templates')>(), printSalePage: vi.fn(),
}));

const settings: StoreSettings = {
  storeName: 'Default Store', currency: 'EUR',
  location: { id: 'loc_1', name: 'European Warehouse', addressLine: 'Street 1, Copenhagen', countryCode: 'dk' },
};
const PRINT_STYLE_ID = 'order-receipt-print-style';

beforeEach(() => {
  vi.mocked(printSalePage).mockClear();
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  saveSession(localStorage, { baseUrl: 'https://store.test', email: 'admin@store.test', token: 'token' });
  saveCachedSettings(localStorage, 'https://store.test', settings);
  // The stylesheet lives in document.head, which cleanup() leaves alone.
  document.getElementById(PRINT_STYLE_ID)?.remove();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

describe('order detail Receipt (row 10.3)', () => {
  function sale(cashierRef?: string, ratePpm = 0): PosOrder {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => ratePpm } });
    builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
    builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
    return { ...finalizeOrder(builder.getSnapshot()), cashierRef, syncStatus: 'applied' };
  }
  const formatDate = (iso: string) => iso.slice(0, 10);
  // The app's root layout holds the PortalHost the sheet renders into.
  function sheet(order: PosOrder | null, cashierNames?: Readonly<Record<string, string>>, receiptEmail?: React.ComponentProps<typeof OrderDetailSheet>['receiptEmail'],
    initialView?: 'detail' | 'receipt', onClose = vi.fn(), storeOrder?: StoreOrder) {
    return <SessionProvider><OrderDetailSheet order={order} onClose={onClose} formatDate={formatDate} onRetry={vi.fn()}
      onFlush={vi.fn()} cashierNames={cashierNames} receiptEmail={receiptEmail} initialView={initialView} storeOrder={storeOrder} /><PortalHost /></SessionProvider>;
  }

  it('L6: shows the SKU chip and unit price on the order sheet', async () => {
    const order = sale();
    render(sheet({ ...order, lines: [{ ...order.lines[0], sku: 'SHIRT-BLUE' }] }));
    expect((await screen.findByTestId('order-detail-line-sku-0')).textContent).toBe('SHIRT-BLUE');
    expect(screen.getByTestId('order-detail-line-price-0').textContent).toBe('€12.00');
  });

  it('L10: lists each fee by name and amount, and has no Tax row on a sale without tax', async () => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
    builder.addLine({ productId: 'shirt', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
    builder.addFee({ name: 'Gift wrap', amountMinor: 250 });
    builder.addFee({ name: 'Delivery', amountMinor: 400 });
    builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
    const order = finalizeOrder(builder.getSnapshot(), { capabilities: { orderCreate: 5 } });
    // The builder records a 0% rate for an untaxed sale; this one has no rate lines.
    render(sheet({ ...order, taxByRate: [], syncStatus: 'applied' }));
    const first = within(await screen.findByTestId('order-detail-fee-line-0'));
    expect(first.getByText('Gift wrap')).toBeTruthy();
    expect(first.getByText('€2.50')).toBeTruthy();
    expect(screen.getByTestId('order-detail-fee-line-1').textContent).toContain('Delivery');
    expect(screen.getByTestId('order-detail-fees').textContent).toBe('Fees€6.50');
    expect(screen.queryByTestId('order-detail-tax')).toBeNull();
    cleanup();
    render(sheet(sale(undefined, 250_000)));
    expect((await screen.findByTestId('order-detail-tax')).textContent).toBe('Tax€3.00');
  });

  it('with no saved template the reprint is the Standard receipt and shows the Template and Printer pickers on web', async () => {
    const order = sale();
    render(sheet(order));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    expect(screen.getByTestId('receipt-order').textContent).toBe(`Order ${orderReference(order)}`);
    expect(screen.getByTestId('receipt-template-select').textContent).toContain('Standard Receipt');
    expect(screen.getByTestId('receipt-printer-select').textContent).toBe('Auto — Print dialog');
    expect(screen.queryByTestId('receipt-printer-mismatch')).toBeNull();
    expect(screen.queryByTestId('receipt-thermal-frame')).toBeNull();
    expect(screen.queryByTestId('receipt-email-open')).toBeNull();
  });

  // The till's settings say "Moms" today, whatever each sale below was sold with.
  it.each<[string, string | undefined, string | undefined, string]>([
    ['the name the sale was stored with', 'Danish VAT 25%', undefined, 'Danish VAT 25%'],
    ["the stored name before the store copy's", 'Danish VAT 25%', 'Momsen', 'Danish VAT 25%'],
    // The store's copy shows two taxes that share a code and a rate as one, so its name need not be the sale's.
    ['a sale stored without a name, whatever the store copy says', undefined, 'Danish VAT', 'Tax 25%'],
    ['an old sale with no store copy', undefined, undefined, 'Tax 25%'],
  ])('the sheet, the Standard reprint and a thermal reprint read %s', async (_, stored, copied, expected) => {
    // The rate was 25% at the sale; it is renamed, then changed to 20%, in the settings.
    for (const rate of [25, 20]) {
      saveCachedSettings(localStorage, 'https://store.test', { ...settings, taxRates: [{ name: 'Moms', rate, isDefault: true }] });
      saveReceiptTemplate(localStorage, 'https://store.test', 'standard');
      const plain = sale(undefined, 250_000);
      const order: PosOrder = { ...plain, taxByRate: [{ ratePpm: 250_000, ...(stored ? { label: stored } : {}), netMinor: 1200, amountMinor: 300, grossMinor: 1500 }] };
      const storeOrder = copied ? { taxLines: [{ label: copied, ratePpm: 250_000, amountMinor: 300 }], refunds: [], payments: [] } as unknown as StoreOrder : undefined;
      render(sheet(order, undefined, undefined, undefined, undefined, storeOrder));
      const receipt = await screen.findByTestId('order-detail-receipt');
      expect(screen.getByText(expected)).toBeTruthy();
      fireEvent.click(receipt);
      expect(screen.getByLabelText(`${expected}: €3.00`)).toBeTruthy();
      cleanup();
      saveReceiptTemplate(localStorage, 'https://store.test', 'thermal-80mm');
      render(sheet(order, undefined, undefined, 'receipt', undefined, storeOrder));
      expect((await screen.findByTestId('receipt-thermal-frame')).getAttribute('srcdoc')).toContain(expected);
      cleanup();
    }
  });

  const warning = 'Awaiting store · not yet confirmed';
  it('W1/W2: a pending reprint shows the warning before the store name until the sale is applied', async () => {
    const order = sale();
    const { rerender } = render(sheet({ ...order, syncStatus: 'pending' }, undefined, undefined, 'receipt'));
    const text = (await screen.findByTestId('order-detail-receipt-view')).textContent!;
    expect(text).toContain(warning);
    expect(text.indexOf(warning)).toBeLessThan(text.indexOf('Default Store'));

    rerender(sheet(order, undefined, undefined, 'receipt'));
    expect(screen.getByTestId('order-detail-receipt-view').textContent).not.toContain(warning);
  });

  it.each(['applied', 'rejected'] as const)('W3: %s sales reprint without the warning', async (syncStatus) => {
    render(sheet({ ...sale(), syncStatus }, undefined, undefined, 'receipt'));
    const text = (await screen.findByTestId('order-detail-receipt-view')).textContent;
    expect(text).toContain('Default Store');
    expect(text).not.toContain(warning);
  });

  const emailProps = () => ({ online: true, send: vi.fn(async () => {}), drain: vi.fn(), onUnauthorized: vi.fn() });
  it('initialView receipt opens straight into the reprint with the Email Receipt footer', async () => {
    render(sheet({ ...sale(), serverRefs: { orderId: 'order_123', totalMinor: 1200 } }, undefined, emailProps(), 'receipt'));
    expect(await screen.findByTestId('order-detail-receipt-view')).toBeTruthy();
    const footer = within(screen.getByTestId('paid-footer'));
    expect(footer.getByTestId('receipt-email-open')).toBeTruthy();
  });

  // The list with its order's step in the browser's history, as the Orders screen has it. `late`: the router writes the
  // address after the sheet's effects instead of before.
  function openFromList(initialView: 'detail' | 'receipt', late = true) {
    window.history.pushState({ id: 'sale' }, '', '/');
    window.history.pushState({ id: 'orders' }, '', '/orders');
    const order = sale();
    const write = (to: string) => window.history.replaceState({ id: 'orders' }, '', to);
    const named = (view?: string) => write(`/orders?saleId=1${view === 'receipt' ? '&view=receipt' : ''}`);
    function Orders() {
      const [open, setOpen] = useState<'detail' | 'receipt' | null>(null);
      const step = useAddressStep({ path: '/orders', active: true, keys: ['saleId'], open: open !== null,
        onStep: to => setOpen(to ? to.view === 'receipt' ? 'receipt' : 'detail' : null) });
      const onClose = () => { setOpen(null); write('/orders'); step.close(); };
      const onReceiptChange = (showing: boolean) => {
        const go = () => named(showing ? 'receipt' : undefined);
        if (late) queueMicrotask(go); else go();
      };
      return <SessionProvider><button data-testid="row" onClick={() => { setOpen(initialView); step.open(); named(initialView); }} />
        <OrderDetailSheet order={open ? order : null} initialView={open ?? 'detail'} onReceiptChange={onReceiptChange} onClose={onClose}
          formatDate={formatDate} onRetry={vi.fn()} onFlush={vi.fn()} /><PortalHost /></SessionProvider>;
    }
    render(<Orders />);
    fireEvent.click(screen.getByTestId('row'));
  }
  // Longer than the browser needs, so a step too many shows as well.
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 40)); });
  const back = async () => { window.history.back(); await settle(); };
  const at = () => [window.location.pathname + window.location.search, screen.queryByTestId('order-detail-sheet') !== null,
    screen.queryByTestId('order-detail-receipt-view') !== null];
  const showReceipt = async () => {
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    await settle();
    expect(at()).toStrictEqual(['/orders?saleId=1&view=receipt', true, true]);
  };

  it.each([{ late: true }, { late: false }])('B12–B14 Back, ✕ and Escape return from the receipt to its order, and the next Back to the list (late: $late)', async ({ late }) => {
    openFromList('detail', late);
    const ways = [back, async () => { fireEvent.click(screen.getByTestId('order-detail-dismiss')); await settle(); },
      async () => { fireEvent.keyDown(screen.getByTestId('order-detail-sheet'), { key: 'Escape' }); await settle(); }, back];
    for (const leave of ways) {
      await showReceipt();
      await leave();
      expect(at()).toStrictEqual(['/orders?saleId=1', true, false]);
    }
    await back();
    expect(at()).toStrictEqual(['/orders', false, false]);
    await back();
    expect(at()[0]).toBe('/');
  });

  it.each(['Back', '✕'])('B15 a receipt opened from the list has no step of its own, and %s closes it to the list', async way => {
    openFromList('receipt');
    const push = vi.spyOn(window.history, 'pushState');
    await screen.findByTestId('order-detail-receipt-view');
    if (way === 'Back') await back();
    else { fireEvent.click(screen.getByTestId('order-detail-dismiss')); await settle(); }
    expect(at()).toStrictEqual(['/orders', false, false]);
    await back();
    expect(at()[0]).toBe('/');
    expect(push).not.toHaveBeenCalled();
  });

  it('dismissing an initialView receipt closes the sheet on the first press', async () => {
    const onClose = vi.fn();
    render(sheet(sale(), undefined, undefined, 'receipt', onClose));
    await screen.findByTestId('order-detail-receipt-view');
    fireEvent.click(screen.getByTestId('order-detail-dismiss'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('after Back from an initialView receipt, dismissing a new receipt returns to detail', async () => {
    const onClose = vi.fn();
    render(sheet(sale(), undefined, undefined, 'receipt', onClose));
    fireEvent.click(within(await screen.findByTestId('order-detail-receipt-view')).getByRole('button', { name: 'Back' }));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    await screen.findByTestId('order-detail-receipt-view');
    fireEvent.click(screen.getByTestId('order-detail-dismiss'));
    expect(await screen.findByTestId('order-detail-receipt')).toBeTruthy();
    expect(screen.queryByTestId('order-detail-receipt-view')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Back from a reprint opened by initialView returns to the order detail', async () => {
    render(sheet(sale(), undefined, undefined, 'receipt'));
    const view = await screen.findByTestId('order-detail-receipt-view');
    expect(screen.queryByTestId('order-detail-tab-view')).toBeNull();
    fireEvent.click(within(view).getByRole('button', { name: 'Back' }));
    expect(await screen.findByTestId('order-detail-receipt')).toBeTruthy();
    expect(screen.getByTestId('order-detail-tab-view')).toBeTruthy();
    expect(screen.queryByTestId('order-detail-receipt-view')).toBeNull();
  });

  it('R1/R2: the Standard footer offers Email Receipt alongside Print and PDF, and sends the synced sale', async () => {
    const props = emailProps();
    render(sheet({ ...sale(), serverRefs: { orderId: 'order_123', totalMinor: 1200 } }, undefined, props));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    const footer = within(screen.getByTestId('paid-footer'));
    expect(footer.getByTestId('paid-download-pdf')).toBeTruthy();
    expect(footer.getByTestId('paid-print')).toBeTruthy();
    fireEvent.click(footer.getByTestId('receipt-email-open'));
    fireEvent.change(await screen.findByTestId('receipt-email-field'), { target: { value: 'buyer@example.com' } });
    fireEvent.click(screen.getByTestId('receipt-email-send'));
    expect((await footer.findByTestId('receipt-email-sent')).textContent).toBe('Receipt sent to buyer@example.com.');
    expect(props.send).toHaveBeenCalledExactlyOnceWith('order_123', 'buyer@example.com', expect.any(String));
  });

  it('R3: an unresolved sale queues by local order id, triggers a drain and shows the queued address', async () => {
    const props = emailProps();
    const order = sale();
    render(sheet(order, undefined, props));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    fireEvent.change(await screen.findByTestId('receipt-email-field'), { target: { value: 'buyer@example.com' } });
    fireEvent.click(screen.getByTestId('receipt-email-send'));
    expect((await screen.findByTestId('receipt-email-queued')).textContent).toContain('buyer@example.com');
    expect(JSON.parse(localStorage.getItem(receiptEmailQueueKey('https://store.test'))!)).toMatchObject([
      { saleId: order.id, email: 'buyer@example.com', status: 'pending', attempts: 0 },
    ]);
    expect(props.drain).toHaveBeenCalledTimes(1);
    expect(props.send).not.toHaveBeenCalled();
  });

  it.each(['unanswered', 'offline'])('R8: a press that ends in the queue (%s) is sent later with its own id', async (reason) => {
    const online = reason === 'unanswered', order = sale();
    const direct = vi.fn(async (_orderId: string, _email: string, _clientEmailId?: string) => { throw new CustomerServiceError('network', 'No answer'); });
    render(sheet({ ...order, serverRefs: { orderId: 'order_123', totalMinor: 1200 } }, undefined, { ...emailProps(), online, send: direct }, 'receipt'));
    fireEvent.click(await screen.findByTestId('receipt-email-open'));
    fireEvent.change(await screen.findByTestId('receipt-email-field'), { target: { value: 'buyer@example.com' } });
    fireEvent.click(screen.getByTestId('receipt-email-send'));
    await screen.findByTestId('receipt-email-queued');
    const [{ clientEmailId }] = loadReceiptEmailQueue(localStorage, 'https://store.test');
    expect(clientEmailId).toEqual(expect.any(String));
    expect(direct.mock.calls).toEqual(online ? [['order_123', 'buyer@example.com', clientEmailId]] : []);
    const send = vi.fn(async () => {});
    const hook = renderHook(() => useReceiptEmailQueueDrain(true, 1, true, { storage: localStorage, baseUrl: 'https://store.test',
      now: () => Date.now() + 60_000, resolveOrderId: async () => 'order_123', send }));
    await screen.findByTestId('receipt-email-sent');
    expect(send).toHaveBeenCalledExactlyOnceWith('order_123', 'buyer@example.com', clientEmailId);
    hook.unmount();
  });

  it('keeps the email dialog open without draining when the queue cannot be saved', async () => {
    const props = emailProps();
    render(sheet(sale(), undefined, props));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    fireEvent.change(await screen.findByTestId('receipt-email-field'), { target: { value: 'buyer@example.com' } });
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('Unavailable'); });
    fireEvent.click(screen.getByTestId('receipt-email-send'));
    expect(screen.getByTestId('receipt-email-dialog')).toBeTruthy();
    expect(props.drain).not.toHaveBeenCalled();
  });

  it('R4: the thermal 80mm reprint also offers Email Receipt', async () => {
    saveReceiptTemplate(localStorage, 'https://store.test', 'thermal-80mm');
    render(sheet(sale(), undefined, emailProps()));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    expect(screen.getByTestId('receipt-thermal-frame')).toBeTruthy();
    expect(within(screen.getByTestId('paid-footer')).getByTestId('receipt-email-open')).toBeTruthy();
  });

  it("R5: a drain pass that sends this sale's queued row turns the notice into Receipt sent", async () => {
    const order = sale();
    const baseUrl = 'https://store.test';
    render(sheet(order, undefined, emailProps(), 'receipt'));
    act(() => { enqueueReceiptEmail(localStorage, baseUrl, order.id, 'buyer@example.com', Date.now()); });
    expect(await screen.findByTestId('receipt-email-queued')).toBeTruthy();
    const send = vi.fn(async () => {});
    const hook = renderHook(() => useReceiptEmailQueueDrain(true, 1, true, { storage: localStorage, baseUrl, now: Date.now,
      resolveOrderId: async saleId => saleId === order.id ? 'order_123' : undefined, send }));
    expect((await screen.findByTestId('receipt-email-sent')).textContent).toBe('Receipt sent to buyer@example.com.');
    expect(send).toHaveBeenCalledExactlyOnceWith('order_123', 'buyer@example.com', undefined);
    expect(screen.queryByTestId('receipt-email-queued')).toBeNull();
    hook.unmount();
  });

  it("R6: a pass that sends another sale's row leaves this sheet's notice alone", async () => {
    const order = sale();
    const baseUrl = 'https://store.test';
    render(sheet(order, undefined, emailProps(), 'receipt'));
    act(() => {
      enqueueReceiptEmail(localStorage, baseUrl, order.id, 'buyer@example.com', Date.now());
      enqueueReceiptEmail(localStorage, baseUrl, 'other-sale', 'other@example.com', Date.now());
    });
    expect(await screen.findByTestId('receipt-email-queued')).toBeTruthy();
    const send = vi.fn(async () => {});
    const hook = renderHook(() => useReceiptEmailQueueDrain(true, 1, true, { storage: localStorage, baseUrl, now: Date.now,
      resolveOrderId: async saleId => saleId === 'other-sale' ? 'order_other' : undefined, send }));
    await act(async () => {});
    expect(send).toHaveBeenCalledExactlyOnceWith('order_other', 'other@example.com', undefined);
    expect(screen.getByTestId('receipt-email-queued').textContent).toContain('buyer@example.com');
    expect(screen.queryByTestId('receipt-email-sent')).toBeNull();
    hook.unmount();
  });

  it("R7: once this sale's receipt is sent, a pass that sends another sale's row keeps Receipt sent", async () => {
    const baseUrl = 'https://store.test';
    render(sheet({ ...sale(), serverRefs: { orderId: 'order_123', totalMinor: 1200 } }, undefined, emailProps(), 'receipt'));
    fireEvent.click(await screen.findByTestId('receipt-email-open'));
    fireEvent.change(await screen.findByTestId('receipt-email-field'), { target: { value: 'buyer@example.com' } });
    fireEvent.click(screen.getByTestId('receipt-email-send'));
    expect((await screen.findByTestId('receipt-email-sent')).textContent).toBe('Receipt sent to buyer@example.com.');

    act(() => { enqueueReceiptEmail(localStorage, baseUrl, 'other-sale', 'other@example.com', Date.now()); });
    const send = vi.fn(async () => {});
    const hook = renderHook(() => useReceiptEmailQueueDrain(true, 1, true, { storage: localStorage, baseUrl, now: Date.now,
      resolveOrderId: async saleId => saleId === 'other-sale' ? 'order_other' : undefined, send }));
    await act(async () => {});
    expect(send).toHaveBeenCalledExactlyOnceWith('order_other', 'other@example.com', undefined);
    expect(screen.getByTestId('receipt-email-sent').textContent).toBe('Receipt sent to buyer@example.com.');
    expect(screen.queryByTestId('receipt-email-queued')).toBeNull();
    hook.unmount();
  });

  it('the Standard reprint names the cashier who rang the sale', async () => {
    render(sheet(sale('alex@store.test'), { 'alex@store.test': 'Alex Smith' }));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    expect(screen.getByText('Cashier: Alex Smith')).toBeTruthy();
  });

  it('zooms only the Standard reprint below the controls, not its footer', async () => {
    render(sheet(sale()));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    const control = screen.getByTestId('receipt-zoom-control');
    const receipt = screen.getByTestId('receipt-order');
    expect(control.compareDocumentPosition(receipt) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(receipt.closest('[data-print="zoom-scale"]')).not.toBeNull();
    expect(screen.getByTestId('paid-footer').closest('[data-print="zoom-box"]')).toBeNull();
    for (let i = 0; i < 3; i++) fireEvent.click(screen.getByTestId('receipt-zoom-in'));
    expect(screen.getByTestId('receipt-zoom-percent').textContent).toBe('130%');
  });

  it('the Standard reprint shows the cashier email when no name is known', async () => {
    render(sheet(sale('alex@store.test')));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    expect(screen.getByText('Cashier: alex@store.test')).toBeTruthy();
  });

  it('the Standard reprint omits the Cashier line for a sale without a cashier', async () => {
    render(sheet(sale()));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    const receipt = within(await screen.findByTestId('order-detail-receipt-view'));
    expect(receipt.queryByText(/Cashier:/)).toBeNull();
  });

  it('the Thermal 80mm reprint names the cashier who rang the sale', async () => {
    saveReceiptTemplate(localStorage, 'https://store.test', 'thermal-80mm');
    render(sheet(sale('alex@store.test'), { 'alex@store.test': 'Alex Smith' }));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    const page = screen.getByTestId('receipt-thermal-frame').getAttribute('srcdoc');
    expect(page).toContain('Cashier');
    expect(page).toContain('Alex Smith');
  });

  it('with Thermal 80mm saved, the reprint shows the 80mm page of this sale and prints it through the queue', async () => {
    saveReceiptTemplate(localStorage, 'https://store.test', 'thermal-80mm');
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const order = sale();
    render(sheet(order));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    const page = screen.getByTestId('receipt-thermal-frame').getAttribute('srcdoc');
    expect(screen.getByTestId('receipt-printer-mismatch').dataset.print).toBe('hide');
    expect(document.getElementById(PRINT_STYLE_ID)?.textContent).toContain('[data-print="hide"] { display: none !important }');
    expect(page).toContain('width: 48ch');
    expect(page).toContain(orderReference(order));
    expect(page).not.toContain(order.id);
    expect(page).toContain('Blue shirt');
    expect(page).toContain(settings.storeName);
    expect(page).toContain(settings.location.addressLine);
    expect(page).toContain('Copy 1');
    expect(page).not.toContain('Cashier');
    expect(screen.getByTestId('paid-print').dataset.variant).toBe('default');
    fireEvent.click(screen.getByTestId('paid-print'));
    expect(screen.getByTestId('paid-print').textContent).toBe('Print again');
    expect(printSalePage).toHaveBeenCalledOnce();
    expect(printSalePage).toHaveBeenCalledWith(page);
    expect(print).not.toHaveBeenCalled();
  });

  it('shows each store address and phone line on the thermal reprint', async () => {
    const receiptAddress = 'Street 1\n1165 Copenhagen\n+45 1234';
    saveCachedSettings(localStorage, 'https://store.test', { ...settings, location: { ...settings.location, receiptAddress } });
    saveReceiptTemplate(localStorage, 'https://store.test', 'thermal-80mm');
    render(sheet(sale()));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    const page = screen.getByTestId('receipt-thermal-frame').getAttribute('srcdoc')!;
    const receipt = within(new DOMParser().parseFromString(page, 'text/html').body);
    for (const line of receiptAddress.split('\n')) expect(receipt.getByText(line)).toBeTruthy();
  });

  it("a synced sale's thermal reprint prints the same order reference as its other receipts", async () => {
    saveReceiptTemplate(localStorage, 'https://store.test', 'thermal-80mm');
    const order = { ...sale(), serverRefs: { orderId: 'server-order', displayId: '1042', totalMinor: 1200 } };
    render(sheet(order));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    expect(screen.getByTestId('receipt-thermal-frame').getAttribute('srcdoc')).toContain(orderReference(order));
  });

  it('Back on a thermal reprint returns to the order detail', async () => {
    saveReceiptTemplate(localStorage, 'https://store.test', 'thermal-80mm');
    render(sheet(sale()));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    const back = screen.getByTestId('paid-new-sale');
    expect(back.textContent).toBe('Back');
    fireEvent.click(back);
    expect(await screen.findByTestId('order-detail-receipt')).toBeTruthy();
  });

  it("choosing 58mm in the reprint's picker shows the 58mm page only for that order", async () => {
    const { rerender } = render(sheet(sale()));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    fireEvent.click(screen.getByTestId('receipt-zoom-in'));
    expect(screen.getByTestId('receipt-zoom-percent').textContent).toBe('110%');
    fireEvent.click(screen.getByTestId('receipt-template-select'));
    fireEvent.click(await screen.findByTestId('receipt-template-option-thermal-58mm'));
    expect(screen.getByTestId('receipt-thermal-frame').getAttribute('srcdoc')).toContain('width: 32ch');
    expect(screen.getByTestId('receipt-zoom-percent').textContent).toBe('110%');
    expect(loadReceiptTemplate(localStorage, 'https://store.test')).toBe('standard');

    fireEvent.click(screen.getByTestId('paid-new-sale'));
    await screen.findByTestId('order-detail-receipt');
    const nextOrder = sale();
    rerender(sheet(nextOrder));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    expect(screen.getByTestId('receipt-template-select').textContent).toContain('Standard Receipt');
    expect(screen.getByTestId('receipt-order').textContent).toBe(`Order ${orderReference(nextOrder)}`);
  });

  it('asks for enlarging with a thermal template only', async () => {
    render(sheet(sale(), undefined, undefined, 'receipt'));
    await screen.findByTestId('order-detail-receipt-view');
    const enlarge = () => vi.mocked(ReceiptZoom).mock.lastCall![0].enlarge;
    expect(enlarge()).toBe(false);
    for (const [template, expected] of [['thermal-80mm', true], ['gift', false], ['thermal-58mm', true], ['standard', false]] as const) {
      fireEvent.click(screen.getByTestId('receipt-template-select'));
      fireEvent.click(await screen.findByTestId(`receipt-template-option-${template}`));
      expect(enlarge()).toBe(expected);
    }
  });

  it('Receipt swaps the detail for TallyUI\'s receipt of the sale, with the cached store name', async () => {
    const order = sale();
    render(sheet(order));
    const detail = within(await screen.findByTestId('order-detail-sheet'));
    expect(detail.getByTestId('order-detail-close').textContent).toBe('Close');
    fireEvent.click(detail.getByTestId('order-detail-receipt'));
    const receipt = within(await screen.findByTestId('order-detail-receipt-view'));
    expect(receipt.getByTestId('receipt-order').textContent).toBe(`Order ${orderReference(order)}`);
    expect(receipt.getByText('Default Store')).toBeTruthy();
    expect(receipt.getByText('Blue shirt')).toBeTruthy();
    expect(receipt.getByLabelText(`Total: ${formatMoney({ amount: order.totalMinor, currency: 'EUR' })}`)).toBeTruthy();
    expect(screen.queryByTestId('order-detail-receipt')).toBeNull();
  });

  it('keeps the footer and Print outside the scrolling receipt', async () => {
    render(sheet(sale()));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    const view = await screen.findByTestId('order-detail-receipt-view');
    const receipt = within(view);
    const scrollView = receipt.getByTestId('order-detail-receipt-view-scroll');
    const scroll = within(scrollView);
    expect(scroll.getByText('Blue shirt')).toBeTruthy();
    expect(receipt.getByTestId('receipt-zoom-control')).toBeTruthy();
    expect(receipt.getByTestId('receipt-template-select')).toBeTruthy();
    expect(receipt.getByTestId('paid-footer')).toBeTruthy();
    expect(receipt.getByTestId('paid-print')).toBeTruthy();
    expect(scroll.queryByTestId('receipt-zoom-control')).toBeNull();
    expect(scroll.queryByTestId('receipt-template-select')).toBeNull();
    expect(scroll.queryByTestId('paid-footer')).toBeNull();
    expect(scroll.queryByTestId('paid-print')).toBeNull();
    const printable = view.querySelector('[data-print="receipt"]');
    expect(printable?.contains(scrollView)).toBe(true);
    expect(printable?.contains(receipt.getByTestId('receipt-template-select'))).toBe(false);
    expect(printable?.contains(receipt.getByTestId('paid-footer'))).toBe(false);
  });

  it('unclips the scrolling receipt frame in print', async () => {
    render(sheet(sale()));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    await screen.findByTestId('order-detail-receipt-view');
    const css = document.getElementById(PRINT_STYLE_ID)?.textContent;
    const rule = css?.match(/\[data-print="receipt"\]\s+\[data-print="scroll"\]\s*\{([^}]*)\}/)?.[1];
    expect(rule).toContain('overflow: visible');
    expect(rule).toContain('height: auto');
  });

  it('Print receipt on the reprint calls window.print once', async () => {
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    render(sheet(sale()));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    fireEvent.click(within(await screen.findByTestId('order-detail-receipt-view')).getByRole('button', { name: 'Print receipt' }));
    expect(print).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('paid-print').textContent).toBe('Print again');
    fireEvent.click(screen.getByTestId('receipt-template-select'));
    fireEvent.click(await screen.findByTestId('receipt-template-option-thermal-58mm'));
    expect(screen.getByTestId('paid-print').textContent).toBe('Print receipt');
  });

  it('Back returns to the order detail', async () => {
    render(sheet(sale()));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    fireEvent.click(within(await screen.findByTestId('order-detail-receipt-view')).getByRole('button', { name: 'Back' }));
    expect(await screen.findByTestId('order-detail-receipt')).toBeTruthy();
    expect(screen.queryByTestId('order-detail-receipt-view')).toBeNull();
  });

  it.each(['X', 'Escape'])('%s returns from Receipt to detail, then closes the sheet', async (action) => {
    const onClose = vi.fn();
    render(sheet(sale(), undefined, undefined, 'detail', onClose));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    await screen.findByTestId('order-detail-receipt-view');
    const dismiss = action === 'Escape'
      ? () => fireEvent.keyDown(screen.getByTestId('order-detail-sheet'), { key: 'Escape' })
      : () => fireEvent.click(screen.getByTestId('order-detail-dismiss'));
    dismiss();
    expect(await screen.findByTestId('order-detail-receipt')).toBeTruthy();
    expect(screen.queryByTestId('order-detail-receipt-view')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    dismiss();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('re-opening the sheet after a close starts on the order detail', async () => {
    const order = sale();
    const { rerender } = render(sheet(order));
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    expect(await screen.findByTestId('order-detail-receipt-view')).toBeTruthy();
    rerender(sheet(null));
    expect(screen.queryByTestId('order-detail-sheet')).toBeNull();
    rerender(sheet(order));
    expect(await screen.findByTestId('order-detail-receipt')).toBeTruthy();
    expect(screen.queryByTestId('order-detail-receipt-view')).toBeNull();
  });

  it('on web, the reprint adds its print-only stylesheet', async () => {
    render(sheet(sale()));
    await screen.findByTestId('order-detail-receipt');
    expect(document.getElementById(PRINT_STYLE_ID)).toBeNull();
    fireEvent.click(screen.getByTestId('order-detail-receipt'));
    await screen.findByTestId('order-detail-receipt-view');
    expect(document.getElementById(PRINT_STYLE_ID)?.textContent).toContain('@media print');
    expect(document.getElementById(PRINT_STYLE_ID)?.textContent).toContain(RECEIPT_ZOOM_PRINT_RULES);
  });

  describe('the Orders reprint register line', () => {
    const front = { id: 'register-1', name: 'Front till' }, back = { id: 'register-2', name: 'Back till' };
    const opening = { expectedFloatMinor: null, countedFloatMinor: 0, openedBy: 'cashier', businessDay: { year: 2026, month: 12, day: 16 } };
    let store: Awaited<ReturnType<typeof openOrderStore>>;
    let baseUrl: string, sessionId: string;
    beforeEach(async () => {
      baseUrl = `https://receipt-register-${randomToken(8)}.test`;
      store = await openOrderStore(baseUrl);
      const { sessions } = registerCollections(store.orders);
      await bindRegister(sessions, baseUrl, front);
      sessionId = (await openSession(sessions, { ...opening, registerId: front.id, storeKey: baseUrl })).id;
      vi.mocked(useOutboxOrders).mockReturnValue(store.orders);
      vi.mocked(useRegisterList).mockReturnValue([back, front]);
    });
    afterEach(async () => {
      vi.mocked(useOutboxOrders).mockReturnValue(null);
      vi.mocked(useRegisterList).mockReturnValue(null);
      await store.close();
    });

    it('shows the register for the sale session', async () => {
      render(sheet({ ...sale(), sessionId }, undefined, undefined, 'receipt'));
      expect((await screen.findByTestId('receipt-register')).textContent).toBe('Register: Front till');
    });

    it('omits the register when the session document is missing', async () => {
      render(sheet({ ...sale(), sessionId: 'missing' }, undefined, undefined, 'receipt'));
      await screen.findByTestId('receipt-order');
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
      expect(screen.queryByTestId('receipt-register')).toBeNull();
    });

    it('shows the sale register after the till is rebound', async () => {
      const { sessions } = registerCollections(store.orders);
      await bindRegister(sessions, baseUrl, back);
      await openSession(sessions, { ...opening, registerId: back.id, storeKey: baseUrl });
      render(sheet({ ...sale(), sessionId }, undefined, undefined, 'receipt'));
      expect((await screen.findByTestId('receipt-register')).textContent).toBe('Register: Front till');
    });
  });

  describe('the Orders reprint to a network printer', () => {
    let db: RxDatabase;
    beforeEach(async () => {
      addRxPlugin(RxDBDevModePlugin);
      db = await createRxDatabase({ name: `reprint${randomToken(8)}`, multiInstance: false, storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }) });
      const printers = await addPrinterProfileCollection(db);
      await printers.insert(BUILT_IN_PRINTER);
      await printers.insert({ id: 'counter', name: 'Counter', connectionType: 'network', vendor: 'epson',
        address: '10.0.0.5', port: 9100, language: 'esc-pos', autoOpenDrawer: true });
      vi.mocked(useOutboxOrders).mockReturnValue({ database: db } as unknown as RxCollection<PosOrder>);
    });
    afterEach(async () => { vi.mocked(useOutboxOrders).mockReturnValue(null); await db.close(); });

    it('a thermal reprint goes to the chosen network printer without opening the drawer', async () => {
      saveReceiptTemplate(localStorage, 'https://store.test', 'thermal-80mm');
      saveReceiptPrinter(localStorage, 'https://store.test', 'thermal-80mm', 'counter');
      const requests = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, status: 200, text: async () => '<response success="true"/>' }));
      vi.stubGlobal('fetch', requests);
      const dialog = vi.spyOn(window, 'print').mockImplementation(() => {});
      const order = sale();
      render(sheet(order));
      fireEvent.click(await screen.findByTestId('order-detail-receipt'));
      await waitFor(() => expect(screen.getByTestId('receipt-printer-select').textContent).toBe('Auto — Counter'));
      expect(screen.queryByTestId('receipt-printer-mismatch')).toBeNull();
      fireEvent.click(screen.getByTestId('paid-print'));
      const epos = await waitFor(() => {
        const calls = requests.mock.calls.filter(([url]) => String(url).includes('/epos/'));
        expect(calls.map(([url]) => url)).toEqual(['http://10.0.0.5:8008/cgi-bin/epos/service.cgi?devid=local_printer&timeout=10000']);
        return calls;
      });
      const hex = String(epos[0]![1]?.body).match(/<command>([0-9a-f]+)<\/command>/)?.[1]!;
      const text = Buffer.from(hex, 'hex').toString('latin1');
      expect(text).toContain('Blue shirt');
      expect(text).toContain(orderReference(order));
      expect(text).not.toContain(order.id);
      expect(hex).not.toContain('101401');
      expect(hex).not.toContain('1b70');
      expect(printSalePage).not.toHaveBeenCalled();
      expect(dialog).not.toHaveBeenCalled();
    });

    it('prints a 58mm reprint at 32 columns on the saved network printer', async () => {
      saveReceiptTemplate(localStorage, 'https://store.test', 'thermal-58mm');
      saveReceiptPrinter(localStorage, 'https://store.test', 'thermal-58mm', 'counter');
      const requests = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, status: 200, text: async () => '<response success="true"/>' }));
      vi.stubGlobal('fetch', requests);
      render(sheet(sale()));
      fireEvent.click(await screen.findByTestId('order-detail-receipt'));
      await waitFor(() => expect(screen.getByTestId('receipt-printer-select').textContent).toBe('Auto — Counter'));
      requests.mockClear();
      fireEvent.click(screen.getByTestId('paid-print'));
      await waitFor(() => expect(requests).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('/epos/'), expect.anything()));
      const hex = String(requests.mock.calls[0]![1]?.body).match(/<command>([0-9a-f]+)<\/command>/)?.[1]!;
      expect(Buffer.from(hex, 'hex').toString('latin1').split('\n')).toContain('-'.repeat(32));
    });

    it("the reprint's Printer select sends this 80mm receipt to Counter without saving the choice", async () => {
      saveReceiptTemplate(localStorage, 'https://store.test', 'thermal-80mm');
      saveReceiptPrinter(localStorage, 'https://store.test', 'thermal-80mm', SYSTEM_PRINTER_ID);
      const requests = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, status: 200, text: async () => '<response success="true"/>' }));
      vi.stubGlobal('fetch', requests);
      render(sheet(sale()));
      fireEvent.click(await screen.findByTestId('order-detail-receipt'));
      fireEvent.click(screen.getByTestId('paid-print'));
      expect(screen.getByTestId('paid-print').textContent).toBe('Print again');
      fireEvent.click(screen.getByTestId('receipt-printer-select'));
      await screen.findByTestId('receipt-printer-option-counter');
      expect(screen.getAllByTestId(/^receipt-printer-option-/).map((option) => option.textContent)).toEqual(['Print dialog', 'Counter']);
      fireEvent.click(screen.getByTestId('receipt-printer-option-counter'));
      expect(loadReceiptPrinter(localStorage, 'https://store.test', 'thermal-80mm')).toBe(SYSTEM_PRINTER_ID);
      expect(loadReceiptPrinter(localStorage, 'https://store.test', 'thermal-58mm')).toBeNull();
      expect(screen.getByTestId('receipt-printer-select').textContent).toBe('Counter');
      expect(screen.getByTestId('paid-print').textContent).toBe('Print receipt');
      requests.mockClear();
      fireEvent.click(screen.getByTestId('paid-print'));
      await waitFor(() => expect(requests).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('10.0.0.5:8008/cgi-bin/epos/'), expect.anything()));
    });

    it('a reprint whose saved printer was deleted goes to a printer that fits', async () => {
      saveReceiptTemplate(localStorage, 'https://store.test', 'thermal-80mm');
      saveReceiptPrinter(localStorage, 'https://store.test', 'thermal-80mm', 'gone');
      const requests = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, status: 200, text: async () => '<response success="true"/>' }));
      vi.stubGlobal('fetch', requests);
      render(sheet(sale()));
      fireEvent.click(await screen.findByTestId('order-detail-receipt'));
      await waitFor(() => expect(screen.getByTestId('receipt-printer-select').textContent).toBe('Auto — Counter'));
      requests.mockClear();
      fireEvent.click(screen.getByTestId('paid-print'));
      await waitFor(() => expect(requests).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('10.0.0.5:8008/cgi-bin/epos/'), expect.anything()));
      expect(printSalePage).not.toHaveBeenCalled();
    });

    it('a reprint whose saved printer was deleted, with none that fits, prints the page through the print dialog', async () => {
      saveReceiptTemplate(localStorage, 'https://store.test', 'thermal-58mm');
      saveReceiptPrinter(localStorage, 'https://store.test', 'thermal-58mm', 'gone');
      const requests = vi.fn(async (_url: string) => ({ ok: true, status: 200, text: async () => '<response success="true"/>' }));
      vi.stubGlobal('fetch', requests);
      render(sheet(sale()));
      fireEvent.click(await screen.findByTestId('order-detail-receipt'));
      fireEvent.click(screen.getByTestId('receipt-printer-select'));
      await screen.findByTestId('receipt-printer-option-counter');
      const page = screen.getByTestId('receipt-thermal-frame').getAttribute('srcdoc');
      fireEvent.click(screen.getByTestId('paid-print'));
      expect(printSalePage).toHaveBeenCalledTimes(1);
      expect(printSalePage).toHaveBeenCalledWith(page);
      expect(requests.mock.calls.filter(([url]) => String(url).includes('/epos/'))).toHaveLength(0);
      expect(screen.getByTestId('receipt-printer-select').textContent).toBe('Auto — Print dialog');
    });

    it('a failed network reprint says it could not print and opens no print dialog', async () => {
      saveReceiptTemplate(localStorage, 'https://store.test', 'thermal-80mm');
      saveReceiptPrinter(localStorage, 'https://store.test', 'thermal-80mm', 'counter');
      vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
      const dialog = vi.spyOn(window, 'print').mockImplementation(() => {});
      render(sheet(sale()));
      fireEvent.click(await screen.findByTestId('order-detail-receipt'));
      await waitFor(() => expect(screen.getByTestId('receipt-printer-select').textContent).toBe('Auto — Counter'));
      vi.mocked(fetch).mockClear();
      fireEvent.click(screen.getByTestId('paid-print'));
      expect((await screen.findByTestId('paid-print-status')).textContent).toBe("Couldn't print. Check the printer's address and that it is on.");
      expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('/epos/'), expect.anything());
      expect(printSalePage).not.toHaveBeenCalled();
      expect(dialog).not.toHaveBeenCalled();
    });
  });
});
