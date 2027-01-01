// @vitest-environment jsdom
import { useState, type ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatMoney, type StoreOrder } from '@tallyui/core';
import { PortalHost } from '@tallyui/primitives';
import { StoreOrderDetailSheet } from '../components/store-order-detail-sheet';
import { loadReceiptEmailQueue } from '../lib/receipt-email-queue';
import { printSalePage, receiptHtmlPage, receiptTemplatePage, saveReceiptTemplate } from '../lib/receipt-templates';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { saveCachedSettings, type StoreSettings } from '../lib/store-settings';
import { useAddressStep } from '../lib/use-address-step';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('@tallyui/components', async (original) => {
  const actual = await original<typeof import('@tallyui/components')>();
  return { ...actual, Button: (props: ComponentProps<typeof actual.Button>) =>
    <actual.Button {...props} dataSet={{ ...props.dataSet, variant: props.variant ?? 'default' }} /> };
});

vi.mock('../lib/outbox-context', async (original) => ({
  ...await original<typeof import('../lib/outbox-context')>(), useOutboxOrders: vi.fn(() => null),
}));
vi.mock('../lib/receipt-templates', async (original) => {
  const actual = await original<typeof import('../lib/receipt-templates')>();
  return { ...actual, printSalePage: vi.fn(), receiptHtmlPage: vi.fn(actual.receiptHtmlPage) };
});

const settings: StoreSettings = {
  storeName: 'Default Store', currency: 'EUR',
  location: { id: 'loc_1', name: 'European Warehouse', addressLine: 'Street 1, Copenhagen', countryCode: 'dk' },
};
const formatDate = (iso: string) => iso.slice(0, 10);

beforeEach(() => {
  vi.mocked(printSalePage).mockClear();
  vi.mocked(receiptHtmlPage).mockClear();
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  saveSession(localStorage, { baseUrl: 'https://store.test', email: 'admin@store.test', token: 'token' });
  saveCachedSettings(localStorage, 'https://store.test', settings);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

// Another till's sale carries its clientOrderId; a web order has none.
function storeOrder(overrides: Partial<StoreOrder> = {}): StoreOrder {
  return {
    id: 'order_1', reference: '1001', status: 'completed', placedAt: '2026-11-30T09:00:00.000Z', currency: 'EUR',
    pricesIncludeTax: false, customer: null, fees: [], taxLines: [], taxMinor: 0, refunds: [],
    lines: [{ id: 'shirt', name: 'Blue shirt', quantity: 1, subtotalMinor: 1200, subtotalTaxMinor: 0, totalMinor: 1200, taxMinor: 0 }],
    discountMinor: 0, discountTaxMinor: 0, coupons: [], shipping: [], totalMinor: 1200,
    payments: [{ method: 'cash', amountMinor: 1200 }], clientOrderId: 'pos_sale_1',
    ...overrides,
  };
}

function sheet(order: StoreOrder | null, cashier?: string, initialView?: 'detail' | 'receipt', onClose = vi.fn(), note?: string,
  receiptEmail?: ComponentProps<typeof StoreOrderDetailSheet>['receiptEmail']) {
  return <SessionProvider><StoreOrderDetailSheet order={order} cashier={cashier} note={note} initialView={initialView} onClose={onClose} formatDate={formatDate} receiptEmail={receiptEmail} />
    <PortalHost /></SessionProvider>;
}

async function openReceipt() {
  fireEvent.click(await within(await screen.findByTestId('store-order-detail-sheet')).findByTestId('order-detail-receipt'));
  return within(await screen.findByTestId('store-order-receipt-view'));
}

describe("a store order's Receipt (as6, DEMO 10.3e)", () => {
  it("another till's sale offers Receipt, which shows TallyUI's receipt of the store's copy in place of the tabs", async () => {
    render(sheet(storeOrder()));
    expect(await screen.findByTestId('store-order-tab-view')).toBeTruthy();
    const receipt = await openReceipt();
    expect(receipt.getByTestId('receipt-order').textContent).toBe('Order #1001');
    expect(receipt.getByText('Default Store')).toBeTruthy();
    expect(receipt.getByText('Blue shirt')).toBeTruthy();
    expect(receipt.getByLabelText(`Total: ${formatMoney({ amount: 1200, currency: 'EUR' })}`)).toBeTruthy();
    expect(screen.queryByTestId('store-order-tab-view')).toBeNull();
    expect(screen.queryByTestId('store-order-tab-json')).toBeNull();
    expect(screen.queryByTestId('order-detail-receipt')).toBeNull();
  });

  it("its sheet and its Standard and thermal reprints add the percent to the store's tax name", async () => {
    const order = storeOrder({ taxLines: [{ label: 'Danish VAT', ratePpm: 250_000, amountMinor: 300 }], taxMinor: 300, totalMinor: 1500 });
    render(sheet(order));
    expect(await screen.findByText('Danish VAT 25%')).toBeTruthy();
    expect((await openReceipt()).getByLabelText('Danish VAT 25%: €3.00')).toBeTruthy();
    cleanup();
    saveReceiptTemplate(localStorage, 'https://store.test', 'thermal-80mm');
    render(sheet(order));
    await openReceipt();
    expect(screen.getByTestId('receipt-thermal-frame').getAttribute('srcdoc')).toContain('Danish VAT 25%');
  });

  it.each([['25%', 250_000, 'Tax 25%'], ['', 250_000, 'Tax 25%'], ['6.66667%', 66_667, 'Tax 6.6667%'], ['1001', 250_000, '1001 25%']])('its sheet and its Standard and thermal reprints name a rate the store calls "%s"', async (label, ratePpm, shown) => {
    const order = storeOrder({ taxLines: [{ label, ratePpm, amountMinor: 300 }], taxMinor: 300, totalMinor: 1500 });
    render(sheet(order));
    expect(await screen.findByText(shown)).toBeTruthy();
    expect((await openReceipt()).getByLabelText(`${shown}: €3.00`)).toBeTruthy();
    cleanup();
    saveReceiptTemplate(localStorage, 'https://store.test', 'thermal-80mm');
    render(sheet(order));
    await openReceipt();
    expect(screen.getByTestId('receipt-thermal-frame').getAttribute('srcdoc')).toContain(shown);
  });

  it('two tax names at one percent both read Tax n% on the Standard reprint', async () => {
    render(sheet(storeOrder({ taxLines: [{ label: 'State', ratePpm: 50_000, amountMinor: 60 }, { label: 'City', ratePpm: 50_000, amountMinor: 60 }],
      taxMinor: 120, totalMinor: 1320 })));
    expect((await openReceipt()).getAllByLabelText('Tax 5%: €0.60')).toHaveLength(2);
  });

  it('keeps the footer and Print outside the scrolling receipt', async () => {
    render(sheet(storeOrder()));
    const receipt = await openReceipt();
    const scroll = within(receipt.getByTestId('store-order-receipt-view-scroll'));
    expect(scroll.getByText('Blue shirt')).toBeTruthy();
    expect(receipt.getByTestId('receipt-zoom-control')).toBeTruthy();
    expect(receipt.getByTestId('receipt-template-select')).toBeTruthy();
    expect(receipt.getByTestId('paid-footer')).toBeTruthy();
    expect(receipt.getByTestId('paid-print')).toBeTruthy();
    expect(scroll.queryByTestId('receipt-zoom-control')).toBeNull();
    expect(scroll.queryByTestId('receipt-template-select')).toBeNull();
    expect(scroll.queryByTestId('paid-footer')).toBeNull();
    expect(scroll.queryByTestId('paid-print')).toBeNull();
  });

  it('a web order also offers Receipt and shows its receipt', async () => {
    render(sheet(storeOrder({ id: 'order_web', reference: '1002', clientOrderId: undefined,
      lines: [{ id: 'mug', name: 'Red mug', quantity: 2, subtotalMinor: 800, subtotalTaxMinor: 0, totalMinor: 800, taxMinor: 0 }],
      totalMinor: 800, payments: [{ method: 'card', amountMinor: 800 }] })));
    const receipt = await openReceipt();
    expect(receipt.getByTestId('receipt-order').textContent).toBe('Order #1002');
    expect(receipt.getByText('Red mug')).toBeTruthy();
    expect(receipt.getByLabelText(`Total: ${formatMoney({ amount: 800, currency: 'EUR' })}`)).toBeTruthy();
  });

  // 1 of 3 units (€2.00 and 25 % tax each) came back: Medusa's live figures cover 2, the payment stays whole.
  it.each([['another till\'s sale', 'pos_sale_1'], ['a web order', undefined]])('%s with a return changes to the sold figures when the reread arrives, on the open sheet and its open reprint', async (_, clientOrderId) => {
    const rate = { code: 'DK25', ratePpm: 250_000 };
    const line = { id: 'hat', name: 'Hat', quantity: 3, subtotalMinor: 400, subtotalTaxMinor: 100, totalMinor: 400, taxMinor: 100, taxLines: [{ ...rate, amountMinor: 100 }] };
    const listed = storeOrder({ clientOrderId, lines: [line], taxLines: [{ label: 'VAT', ...rate, amountMinor: 100 }], taxMinor: 100, totalMinor: 500,
      payments: [{ method: 'pp_system_default', amountMinor: 750 }], refunds: [{ id: 'ref_1', amountMinor: 250 }] });
    const reread = { ...listed, lines: [{ ...line, soldTotalMinor: 600, soldTaxMinor: 150, returnedQuantity: 1, taxLines: [{ ...rate, amountMinor: 150 }] }] };
    const onClose = vi.fn();
    // Before the reread arrives the screen passes the list copy itself.
    const shown = (refundOrder: StoreOrder) => <SessionProvider><StoreOrderDetailSheet order={listed} refundOrder={refundOrder} onClose={onClose}
      formatDate={formatDate} /><PortalHost /></SessionProvider>;
    const expectSheet = async (lineTotal: string, tax: string, total: string) => {
      expect((await screen.findByTestId('order-detail-line-total-0')).textContent).toBe(lineTotal);
      expect(screen.getByTestId('order-detail-tax').textContent).toContain(tax);
      expect(screen.getByTestId('order-detail-total').textContent).toContain(total);
    };
    const { rerender } = render(shown(listed));
    await expectSheet('€4.00', '€1.00', '€5.00');
    rerender(shown(reread));
    await expectSheet('€6.00', '€1.50', '€7.50');
    rerender(shown(listed));
    const receipt = await openReceipt();
    expect(receipt.getByLabelText('Total: €5.00')).toBeTruthy();
    rerender(shown(reread));
    expect(receipt.getByLabelText('Total: €7.50')).toBeTruthy();
    expect(receipt.getByLabelText('VAT 25%: €1.50')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("a web order paid by Medusa's manual provider reprints Manual payment", async () => {
    render(sheet(storeOrder({ clientOrderId: undefined, payments: [{ method: 'pp_system_default', amountMinor: 1200 }] })));
    const receipt = await openReceipt();
    expect(receipt.getByText('Manual payment')).toBeTruthy();
    expect(receipt.queryByText(/pp_system_default|Pp system default/i)).toBeNull();
  });

  it("a provider payment reprints the provider's name", async () => {
    render(sheet(storeOrder({ clientOrderId: undefined, payments: [{ method: 'pp_stripe_stripe', amountMinor: 1200 }] })));
    const receipt = await openReceipt();
    expect(receipt.getByText('Stripe')).toBeTruthy();
  });

  it("a till sale's kinded payment keeps its own label", async () => {
    render(sheet(storeOrder({ payments: [{ method: 'pp_system_default', kind: 'cash', amountMinor: 1200 }] })));
    const receipt = await openReceipt();
    expect(receipt.getByText('Cash tendered')).toBeTruthy();
    expect(receipt.queryByText('Manual payment')).toBeNull();
  });

  it('on web with no saved template, the Template and Printer pickers show and Print receipt calls window.print once', async () => {
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    render(sheet(storeOrder()));
    const receipt = await openReceipt();
    expect(receipt.getByTestId('receipt-template-select').textContent).toContain('Standard Receipt');
    expect(receipt.getByTestId('receipt-printer-select').textContent).toBe('Auto — Print dialog');
    expect(receipt.getByTestId('paid-print').dataset.variant).toBe('default');
    fireEvent.click(receipt.getByRole('button', { name: 'Print receipt' }));
    expect(print).toHaveBeenCalledTimes(1);
    expect(receipt.getByTestId('paid-print').textContent).toBe('Print again');
  });

  it.each(['Ring the bell', '—', '   ', undefined])('Standard receipt with customer note %s', async (note) => {
    render(sheet(storeOrder(), undefined, undefined, undefined, note));
    const receipt = await openReceipt();
    if (note === 'Ring the bell') expect(receipt.getByTestId('receipt-note').textContent).toBe(note);
    else expect(receipt.queryByTestId('receipt-note')).toBeNull();
  });

  it.each(['Ring the bell', '—', '   ', undefined])('Thermal 80mm receipt with customer note %s', async (note) => {
    saveReceiptTemplate(localStorage, 'https://store.test', 'thermal-80mm');
    render(sheet(storeOrder(), undefined, undefined, undefined, note));
    const receipt = await openReceipt();
    const page = receipt.getByTestId('receipt-thermal-frame').getAttribute('srcdoc');
    const data = vi.mocked(receiptHtmlPage).mock.lastCall![1];
    expect(data.footer.barcode).toBe('1001');
    if (note === 'Ring the bell') expect(page).toContain(note);
    else expect(page).toBe(receiptTemplatePage('80mm', { ...data, footer: { barcode: '1001' } }));
  });

  it('with Thermal 80mm saved, the reprint shows the thermal page of this order', async () => {
    saveReceiptTemplate(localStorage, 'https://store.test', 'thermal-80mm');
    render(sheet(storeOrder()));
    const receipt = await openReceipt();
    const page = receipt.getByTestId('receipt-thermal-frame').getAttribute('srcdoc');
    expect(receipt.getByTestId('receipt-printer-mismatch')).toBeTruthy();
    expect(page).toContain('#1001');
    expect(page).toContain('Blue shirt');
  });

  it("Back returns to the order's View, and another order opens on its View", async () => {
    const { rerender } = render(sheet(storeOrder()));
    const receipt = await openReceipt();
    fireEvent.click(receipt.getByRole('button', { name: 'Back' }));
    expect(await screen.findByTestId('order-detail-receipt')).toBeTruthy();
    expect(screen.getByTestId('store-order-tab-view')).toBeTruthy();
    expect(screen.queryByTestId('store-order-receipt-view')).toBeNull();
    await openReceipt();
    rerender(sheet(storeOrder({ id: 'order_2', reference: '1003' })));
    expect(await screen.findByTestId('order-detail-receipt')).toBeTruthy();
    expect(screen.queryByTestId('store-order-receipt-view')).toBeNull();
  });

  it.each(['X', 'Escape'])("%s returns from Receipt to the order's View, then closes the sheet", async (action) => {
    const onClose = vi.fn();
    render(sheet(storeOrder(), undefined, 'detail', onClose));
    await openReceipt();
    const dismiss = action === 'Escape'
      ? () => fireEvent.keyDown(screen.getByTestId('store-order-detail-sheet'), { key: 'Escape' })
      : () => fireEvent.click(screen.getByTestId('store-order-dismiss'));
    dismiss();
    expect(await screen.findByTestId('order-detail-receipt')).toBeTruthy();
    expect(screen.queryByTestId('store-order-receipt-view')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    dismiss();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // The list with its order's step in the browser's history, as the Orders screen has it. `late`: the router writes the
  // address after the sheet's effects instead of before.
  function openFromList(initialView: 'detail' | 'receipt', late = true) {
    window.history.pushState({ id: 'sale' }, '', '/');
    window.history.pushState({ id: 'orders' }, '', '/orders');
    const order = storeOrder();
    const write = (to: string) => window.history.replaceState({ id: 'orders' }, '', to);
    const named = (view?: string) => write(`/orders?orderId=1${view === 'receipt' ? '&view=receipt' : ''}`);
    function Orders() {
      const [open, setOpen] = useState<'detail' | 'receipt' | null>(null);
      const step = useAddressStep({ path: '/orders', active: true, keys: ['orderId'], open: open !== null,
        onStep: to => setOpen(to ? to.view === 'receipt' ? 'receipt' : 'detail' : null) });
      const onClose = () => { setOpen(null); write('/orders'); step.close(); };
      const onReceiptChange = (showing: boolean) => {
        const go = () => named(showing ? 'receipt' : undefined);
        if (late) queueMicrotask(go); else go();
      };
      return <SessionProvider><button data-testid="row" onClick={() => { setOpen(initialView); step.open(); named(initialView); }} />
        <StoreOrderDetailSheet order={open ? order : null} initialView={open ?? 'detail'} onReceiptChange={onReceiptChange} onClose={onClose}
          formatDate={formatDate} /><PortalHost /></SessionProvider>;
    }
    render(<Orders />);
    fireEvent.click(screen.getByTestId('row'));
  }
  // Longer than the browser needs, so a step too many shows as well.
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 40)); });
  const back = async () => { window.history.back(); await settle(); };
  const at = () => [window.location.pathname + window.location.search, screen.queryByTestId('store-order-detail-sheet') !== null,
    screen.queryByTestId('store-order-receipt-view') !== null];
  const showReceipt = async () => {
    fireEvent.click(await screen.findByTestId('order-detail-receipt'));
    await settle();
    expect(at()).toStrictEqual(['/orders?orderId=1&view=receipt', true, true]);
  };

  it.each([{ late: true }, { late: false }])('B12–B14 Back, ✕ and Escape return from the receipt to its order, and the next Back to the list (late: $late)', async ({ late }) => {
    openFromList('detail', late);
    const ways = [back, async () => { fireEvent.click(screen.getByTestId('store-order-dismiss')); await settle(); },
      async () => { fireEvent.keyDown(screen.getByTestId('store-order-detail-sheet'), { key: 'Escape' }); await settle(); }, back];
    for (const leave of ways) {
      await showReceipt();
      await leave();
      expect(at()).toStrictEqual(['/orders?orderId=1', true, false]);
    }
    await back();
    expect(at()).toStrictEqual(['/orders', false, false]);
    await back();
    expect(at()[0]).toBe('/');
  });

  it.each(['Back', '✕'])('B15 a receipt opened from the list has no step of its own, and %s closes it to the list', async way => {
    openFromList('receipt');
    const push = vi.spyOn(window.history, 'pushState');
    await screen.findByTestId('store-order-receipt-view');
    if (way === 'Back') await back();
    else { fireEvent.click(screen.getByTestId('store-order-dismiss')); await settle(); }
    expect(at()).toStrictEqual(['/orders', false, false]);
    await back();
    expect(at()[0]).toBe('/');
    expect(push).not.toHaveBeenCalled();
  });

  it('dismissing an initialView receipt closes the sheet on the first press', async () => {
    const onClose = vi.fn();
    render(sheet(storeOrder(), undefined, 'receipt', onClose));
    await screen.findByTestId('store-order-receipt-view');
    fireEvent.click(screen.getByTestId('store-order-dismiss'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("after Back from an initialView receipt, dismissing a new receipt returns to the order's View", async () => {
    const onClose = vi.fn();
    render(sheet(storeOrder(), undefined, 'receipt', onClose));
    fireEvent.click(within(await screen.findByTestId('store-order-receipt-view')).getByRole('button', { name: 'Back' }));
    await openReceipt();
    fireEvent.click(screen.getByTestId('store-order-dismiss'));
    expect(await screen.findByTestId('order-detail-receipt')).toBeTruthy();
    expect(screen.queryByTestId('store-order-receipt-view')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  const emailProps = (online = true) => ({ online, send: vi.fn(async () => {}), drain: vi.fn(), onUnauthorized: vi.fn() });
  const emailed = (order: StoreOrder | null, props: ReturnType<typeof emailProps>) => sheet(order, undefined, 'receipt', undefined, undefined, props);
  const customer = { id: 'ada', name: 'Ada', email: 'ada@example.com' };

  it.each([true, false])("emails another till's receipt to its store order (online: %s)", async (online) => {
    const props = emailProps(online);
    const order = storeOrder({ customer });
    const { rerender } = render(emailed(order, props));
    fireEvent.click(await screen.findByTestId('receipt-email-open'));
    const field = await screen.findByTestId('receipt-email-field') as HTMLInputElement;
    expect(field.value).toBe('ada@example.com');
    fireEvent.change(field, { target: { value: 'buyer@example.com' } });
    fireEvent.click(screen.getByTestId('receipt-email-send'));
    const notice = await within(screen.getByTestId('paid-footer')).findByTestId(online ? 'receipt-email-sent' : 'receipt-email-queued');
    expect(notice.textContent).toContain('buyer@example.com');
    const queue = loadReceiptEmailQueue(localStorage, 'https://store.test');
    if (!online) {
      expect(queue).toMatchObject([{ saleId: 'pos_sale_1', orderId: 'order_1', email: 'buyer@example.com', status: 'pending' }]);
      expect(queue).toHaveLength(1);
      expect(props.drain).toHaveBeenCalledOnce();
      expect(props.send).not.toHaveBeenCalled();
      return;
    }
    expect(props.send).toHaveBeenCalledExactlyOnceWith('order_1', 'buyer@example.com', expect.any(String));
    expect(queue).toEqual([]);
    for (const next of [storeOrder({ id: 'order_2', clientOrderId: 'pos_sale_2' }), order]) {
      rerender(emailed(next, props));
      expect(await screen.findByTestId('receipt-email-open')).toBeTruthy();
      expect(screen.queryByTestId('receipt-email-sent')).toBeNull();
    }
  });

  it.each([['without receiptEmail', {}, false], ['on a web order', { clientOrderId: undefined }, true]])('the footer has no Email Receipt %s', async (_, overrides, offered) => {
    render(sheet(storeOrder(overrides), undefined, undefined, undefined, undefined, offered ? emailProps() : undefined));
    await openReceipt();
    const footer = within(screen.getByTestId('paid-footer'));
    expect(footer.getByTestId('paid-print')).toBeTruthy();
    expect(footer.queryByTestId('receipt-email-open')).toBeNull();
  });

  it.each([['ada@example.com', 'Cashier: ada@example.com'], ['—', null]] as const)('with cashier %s the Standard receipt shows %s',
    async (cashier, line) => {
      render(sheet(storeOrder(), cashier));
      const receipt = await openReceipt();
      if (line) expect(receipt.getByText(line)).toBeTruthy();
      else expect(receipt.queryByText(/Cashier:/)).toBeNull();
    });

  describe('Not paid', () => {
    const unpaid = { status: 'pending', payments: [], totalMinor: 1400 } satisfies Partial<StoreOrder>;
    const one = storeOrder().payments;
    const show = async (overrides: Partial<StoreOrder>, capturedAt?: string | null, initialView: 'detail' | 'receipt' = 'receipt') => {
      render(<SessionProvider><StoreOrderDetailSheet order={storeOrder({ ...unpaid, ...overrides })} capturedAt={capturedAt} initialView={initialView}
        onClose={vi.fn()} formatDate={formatDate} /><PortalHost /></SessionProvider>);
      await screen.findByTestId(initialView === 'receipt' ? 'store-order-receipt-view' : 'store-order-detail');
    };
    const line = () => screen.queryByTestId('store-order-receipt-not-paid')?.textContent;

    it.each(['detail', 'receipt'] as const)('an unpaid order opened on its %s says so on the receipt only', async (initialView) => {
      await show({}, null, initialView);
      if (initialView === 'detail') {
        expect(line()).toBeUndefined();
        await openReceipt();
      }
      expect(line()).toBe('Not paid · €14.00 due');
      const receipt = screen.getByTestId('store-order-receipt-view');
      expect(receipt.textContent).not.toContain('Not paid');
      fireEvent.click(within(receipt).getByRole('button', { name: 'Back' }));
      expect(await screen.findByTestId('store-order-detail-no-payments')).toBeTruthy();
      expect(line()).toBeUndefined();
      fireEvent.click(screen.getByTestId('store-order-tab-json'));
      expect(line()).toBeUndefined();
    });

    // An authorized payment shows its amount on the order; the receipt names the order's total, not that amount.
    it.each<[string, Partial<StoreOrder>, string | null | undefined, boolean]>([
      ['on hold', { status: 'requires_action' }, null, true],
      ['paid', { status: 'completed', payments: one }, undefined, false],
      ['cancelled', { status: 'canceled' }, null, false],
      ['of total 0', { totalMinor: 0 }, null, false],
      ['that needs no payment', { needsPayment: false }, null, false],
      ['with an unreadable payment record', { paymentRecordUnreadable: true }, null, false],
      ['with a refund', { refunds: [{ id: 'ref_1', amountMinor: 300 }] }, null, false],
      ['with no payment, not read', {}, undefined, false],
      ['with no payment, read as not captured', {}, null, true],
      ['with one payment not captured', { payments: one }, null, true],
      ['with one payment not read', { payments: one }, undefined, false],
      ['with one captured payment', { payments: one }, '2026-12-01T10:00:00.000Z', false],
      ['with two payments not captured', { payments: [...one, ...one] }, null, false],
      ['cancelled, one payment not captured', { status: 'canceled', payments: one }, null, false],
      ['of total 0, one payment not captured', { totalMinor: 0, payments: one }, null, false],
      ['that needs no payment, one not captured', { needsPayment: false, payments: one }, null, false],
      ['unreadable, one payment not captured', { paymentRecordUnreadable: true, payments: one }, null, false],
      ['with a refund, one payment not captured', { refunds: [{ id: 'ref_1', amountMinor: 300 }], payments: one }, null, false],
    ])('an order %s', async (_, overrides, capturedAt, shown) => {
      await show(overrides, capturedAt);
      expect(line()).toBe(shown ? 'Not paid · €14.00 due' : undefined);
    });

    it('the order view of one payment not captured is unchanged', async () => {
      await show({ payments: one }, null, 'detail');
      expect(screen.queryByTestId('store-order-detail-no-payments')).toBeNull();
      expect(screen.getByTestId('store-order-detail').textContent).not.toContain('Not paid');
    });

    it('the printed page of an unpaid order has no Not paid', async () => {
      saveReceiptTemplate(localStorage, 'https://store.test', 'thermal-80mm');
      await show({}, null);
      expect(line()).toBe('Not paid · €14.00 due');
      const page = screen.getByTestId('receipt-thermal-frame').getAttribute('srcdoc');
      expect(page).toContain('#1001');
      expect(page).not.toContain('Not paid');
    });
  });
});
