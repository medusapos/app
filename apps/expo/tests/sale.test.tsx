// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { router } from 'expo-router';
import { useContext } from 'react';
import { createRxDatabase, randomToken, type RxCollection, type RxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectorUnauthorizedError, formatMoney, type StoreSettings as PricingSettings } from '@tallyui/core';
import { medusaConnector } from '@tallyui/connector-medusa';
import { addPrinterProfileCollection, catalogueEntries, countsTowardPaid, createOrderBuilder, PrintError, SYSTEM_PRINTER_ID, TaxProvider, taxProviderProps, useSale, useStoreSettings, type PosOrder } from '@tallyui/pos';
import { Cart, orderReference, Receipt, Tender } from '@tallyui/components';
import { PortalHost } from '@tallyui/primitives';
import { OutboxStrip, StripHeightContext } from '../components/store-refused';
import { COLLAPSED_STRIP_HEIGHT } from '../components/sign-in-again';
import { formatDate } from '../lib/format-date';
import { useOutboxContext } from '../lib/outbox-context';
import { useOutstandingSales } from '../lib/outstanding-sales';
import { NetworkPrintError } from '../lib/print-failure';
import { printerProfilesOf } from '../lib/printers';
import { DEFAULT_CART_SETTINGS, saveCartSettings } from '../lib/cart-settings';
import * as receiptTemplates from '../lib/receipt-templates';
import { loadReceiptPrinter, saveReceiptPrinter, saveReceiptTemplate } from '../lib/receipt-templates';
import { savePrintingSettings } from '../lib/printing-settings';
import * as thermalPrinting from '../lib/thermal-printing';
import { fetchStoreSettings, loadCachedSettings, saveCachedSettings, StoreSettingsError, type StoreSettings } from '../lib/store-settings';
import { useSession } from '../lib/session-context';
import * as couponReads from '../lib/store-coupons';
import { sessionFixture } from './session-fixture';
import { capabilities } from './pos-connector-mock';
import ProductsScreen from '../components/sale-screen';
import { useRegister } from '../lib/register-context';
import { openRegisterFixture } from './register-fixture';
import { setWindowWidth } from './window-width';
import { cartLineCells, keyIn, pickMethod, take, tenderBalance, tenderEntry } from './tender-pane';

vi.mock('../lib/pos-connector', async (importOriginal) => (await import('./pos-connector-mock')).mockPosConnector(importOriginal));
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, router: { replace: vi.fn(), push: vi.fn(), setParams: vi.fn() }, Stack: { Screen: () => null } }));
// expo-localization's native module isn't available under vitest.
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }] }));
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({
  useOutboxContext: vi.fn(), useOutboxOrders: () => null,
}));
// The register (ADR 0017): bound and open (register-fixture.ts); register-screen.test.tsx covers the gate itself.
vi.mock('../lib/outstanding-sales', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/outstanding-sales')>(), useOutstandingSales: vi.fn(),
}));
vi.mock('../lib/register-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
// No products, unless a test puts some on the shelf.
const shelf = vi.hoisted(() => ({ products: [] as unknown[] }));
vi.mock('../lib/use-replicated-products', () => ({
  useReplicatedProducts: () => ({ products: shelf.products, state: 'synced', error: null, pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn() }),
}));
// store-settings-flow.test.tsx covers the settings states; here the store settings are ready.
vi.mock('@tallyui/pos', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tallyui/pos')>(), useStoreSettings: vi.fn(),
}));
vi.mock('../lib/store-settings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn(),
}));

const settings: StoreSettings = {
  storeName: 'Test shop', currency: 'EUR', location: { id: 'loc', name: 'Main', addressLine: '1 High Street', countryCode: 'dk' },
};
const store = { name: settings.storeName, address: settings.location.addressLine };
const taxLabel = (ppm: number) => `Tax ${ppm / 10000}%`;
const pricing: PricingSettings = { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 } };
const taxContext = { getTaxRatePpm: () => 250000, pricesIncludeTax: false };
const session = { baseUrl: 'https://store.test', email: 'cashier@store.test', token: 'token' };
const traits = medusaConnector.traits.product;
const product = {
  id: 'shirt', title: 'Shirt', status: 'published', variants: [
    { id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12.5, currency_code: 'eur' }] },
    { id: 'red', title: 'Red', sku: 'RED', prices: [{ amount: 10, currency_code: 'eur' }] },
  ],
};
const entries = catalogueEntries([product], traits);
let sale: ReturnType<typeof useSale>;
type HarnessProps = { onSaleCompleted?: (order: PosOrder) => Promise<void> | void; with?: PricingSettings };
function SaleHarness(props: HarnessProps) {
  return <TaxProvider {...taxProviderProps(props.with ?? pricing)}><SaleView {...props} /></TaxProvider>;
}
function SaleView({ onSaleCompleted, with: shown = pricing }: HarnessProps) {
  sale = useSale(shown, { registerId: 'register-1', cashierRef: session.email, onSaleCompleted });
  const topInset = useContext(StripHeightContext);
  if (sale.stage.kind === 'receipt') return <Receipt order={sale.stage.order} posOrder={sale.stage.posOrder} store={store} taxLabel={taxLabel}
    topInset={topInset} formatDate={formatDate}
    cashier={session.email} registerId="register-1" newSale={sale.newSale} />;
  return sale.stage.kind === 'cart' ? <Cart sale={sale} taxLabel={taxLabel} /> : <Tender sale={sale} confirmVoid />;
}
const money = (amount: number) => formatMoney({ amount, currency: settings.currency });
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const captured = () => sale.order.payments.filter(countsTowardPaid);
function confirmVoid(id: string) {
  fireEvent.click(screen.getByTestId(`tender-leg-${id}-void`));
  fireEvent.click(screen.getByTestId('tender-leg-void-dialog-confirm'));
}
function addSaleLines() { act(() => { sale.add(entries[0], traits); sale.add(entries[1], traits); sale.add(entries[0], traits); }); }

beforeEach(() => {
  setWindowWidth(1280, 0);
  vi.mocked(useOutstandingSales).mockReturnValue([]);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: null, record: vi.fn(), state: { pending: 0, sending: false }, recent: [], savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn().mockResolvedValue(true), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn().mockResolvedValue(false) });
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  vi.mocked(fetchStoreSettings).mockReset().mockResolvedValue(settings);
  vi.mocked(useStoreSettings).mockReturnValue({ state: 'ready', settings: pricing, refresh: () => {} });
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
  capabilities.mockResolvedValue(undefined);
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks(); });

describe('sale', () => {
  it.each(['auth', 'refused'])('pads the receipt immediately by the fixed %s strip height, on screen only', async (kind) => {
    const view = render(<OutboxStrip><SaleHarness /></OutboxStrip>);
    addSaleLines();
    click('Card terminal');
    await act(async () => { await sale.complete(); });
    const content = screen.getByText('Test shop').parentElement!;
    expect(content.previousElementSibling).toBeNull();
    const state = { pending: 1, sending: false, ...(kind === 'auth' ? { authRequired: true } : { refused: { status: 400, reason: 'protocol' } }) };
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), state });
    view.rerender(<OutboxStrip><SaleHarness /></OutboxStrip>);
    const strip = screen.getByRole('button', { name: kind === 'auth' ? 'Sign in' : 'Details' }).parentElement!.parentElement!;
    expect(getComputedStyle(strip).height).toBe(`${COLLAPSED_STRIP_HEIGHT}px`);
    const pad = content.previousElementSibling!;
    expect(pad).not.toBeNull();
    expect(getComputedStyle(pad).height).toBe(`${COLLAPSED_STRIP_HEIGHT}px`);
    expect(pad.getAttribute('data-print')).toBe('hide');
    expect(pad.textContent).toBe('');
    click(kind === 'auth' ? 'Sign in' : 'Details');
    expect((strip as HTMLElement).style.height).toBe('');
    expect(getComputedStyle(pad).height).toBe(`${COLLAPSED_STRIP_HEIGHT}px`);
    click('Later');
    expect(getComputedStyle(strip).height).toBe(`${COLLAPSED_STRIP_HEIGHT}px`);
    expect(getComputedStyle(pad).height).toBe(`${COLLAPSED_STRIP_HEIGHT}px`);
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), state: { pending: 0, sending: false } });
    view.rerender(<OutboxStrip><SaleHarness /></OutboxStrip>);
    expect(content.previousElementSibling).toBeNull();
  });

  it('merges variants and displays builder quantities, unit prices, line totals and order totals', () => {
    setWindowWidth(1280, 800); // the cart's Price column needs a window 480 or more high
    render(<SaleHarness />);
    addSaleLines();
    const expected = createOrderBuilder({ currency: settings.currency, taxContext });
    expected.addLine({ productId: 'shirt', variantId: 'blue', name: 'Shirt · Blue', unitPrice: { amount: 1250, currency: 'EUR' }, quantity: 2 });
    expected.addLine({ productId: 'shirt', variantId: 'red', name: 'Shirt · Red', unitPrice: { amount: 1000, currency: 'EUR' } });
    const order = expected.getSnapshot();
    expect(sale.order.lineItems.map((line) => line.quantity)).toEqual([2, 1]);
    for (const line of order.lineItems) {
      expect(cartLineCells(line.name)).toEqual([String(line.quantity), line.name, money(line.unitPriceMinor), money(line.netMinor)]);
    }
    const footer = within(screen.getByTestId('cart-footer'));
    expect(footer.getByText('Subtotal').parentElement!.textContent).toBe(`Subtotal${money(order.subtotalMinor)}`);
    expect(footer.getByTestId('cart-total-tax-0').textContent).toBe(`Tax 25%Excluding tax${money(order.taxMinor)}`);
    expect(footer.getByText('Total').parentElement!.textContent).toBe(`Total${money(order.totalMinor)}`);
    click('Increase Shirt · Red');
    expect(sale.order.lineItems[1].quantity).toBe(2);
  });

  it('removes at zero or with Remove and cannot tender an empty cart', () => {
    render(<SaleHarness />);
    addSaleLines();
    click('Decrease Shirt · Red');
    expect(sale.order.lineItems.map((line) => line.variantId)).toEqual(['blue']);
    click('Remove Shirt · Blue');
    expect(sale.order.lineItems).toEqual([]);
    expect(screen.getByText('Tap a product to start a sale')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cash' })).toBeNull(); // the empty cart draws no foot (TallyUI 3.19.0)
    expect(screen.queryByRole('button', { name: 'Card terminal' })).toBeNull();
    act(() => sale.startTender('cash'));
    expect(sale.stage.kind).toBe('cart');
  });

  it('completes cash with builder change and a finalized payment, prints, then starts a fresh sale', async () => {
    const completed = vi.fn();
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    render(<SaleHarness onSaleCompleted={completed} />);
    addSaleLines();
    const before = sale.order;
    expect(before.totalMinor).toBe(4375);
    click('Cash');
    expect(screen.getByTestId('tender-quick-exact').textContent).toBe(`Exact ${money(4375)}`);
    expect(tenderBalance()).toBe(money(4375));
    keyIn('50.00');
    expect(tenderEntry()).toBe(money(5000));
    take();
    // TallyUI 5.0.0 records a cash leg net at Take, its change on the leg (use-sale.ts addTender: amountMinor = min(entry, due)).
    expect(sale.order.payments[0]).toMatchObject({ amountMinor: 4375, tenderedMinor: 5000, changeMinor: 625 });
    expect(screen.getByTestId('tender-change').textContent).toBe(`Change ${money(625)}`);
    await act(async () => { click('Complete sale'); });
    expect(sale.stage.kind).toBe('receipt');
    expect(screen.getByLabelText(`Change: ${money(625)}`)).toBeTruthy();
    expect(screen.getByLabelText(`Cash: ${money(4375)}`)).toBeTruthy();
    expect(screen.getByLabelText(`Tendered: ${money(5000)}`)).toBeTruthy();
    expect(screen.getAllByLabelText(`Tax 25%: ${money(before.taxMinor)}`)).toHaveLength(1);
    expect(screen.getByText('Test shop')).toBeTruthy();
    expect(screen.getByText('1 High Street')).toBeTruthy();
    const finalized = completed.mock.calls[0][0] as PosOrder;
    expect(screen.getByTestId('receipt-order').textContent).toBe(`Order ${finalized.id.slice(-8)}`);
    expect(screen.getByText(new Date(finalized.createdAt).toLocaleString())).toBeTruthy();
    expect(screen.queryByText(before.createdAt)).toBeNull();
    expect(screen.queryByText(/^Register:/)).toBeNull();
    expect(screen.getByText(`Cashier: ${session.email}`)).toBeTruthy();
    expect(completed).toHaveBeenCalledTimes(1);
    expect(completed.mock.calls[0][0]).toMatchObject({ registerId: 'register-1', cashierRef: session.email,
      totalMinor: 4375, payments: [{ method: 'cash', amountMinor: 4375, tenderedMinor: 5000, changeMinor: 625 }] });
    click('Print receipt');
    expect(print).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Print receipt' }).closest('[data-print="hide"]')).toBeTruthy();
    expect(document.querySelectorAll('#pos-print-style')).toHaveLength(1);
    expect(document.getElementById('pos-print-style')?.textContent).toContain('@media print');
    click('New sale');
    expect(sale.stage.kind).toBe('cart');
    expect(sale.order.id).not.toBe(before.id);
    expect(sale.order.lineItems).toEqual([]);
    expect(sale.order.payments).toEqual([]);
    expect(screen.getByText('Tap a product to start a sale')).toBeTruthy();
  });

  // A long synchronous tender sequence; a loaded CI runner took >5 s (#390, #391, #395).
  it('keeps an underpaid tender on finalize failure, replaces amounts and removes it on Back', async () => {
    const completed = vi.fn();
    render(<><SaleHarness onSaleCompleted={completed} /><PortalHost /></>);
    addSaleLines();
    click('Cash');
    keyIn('10.00');
    take();
    expect(screen.getByTestId(`tender-leg-${sale.order.payments[0].id}`).textContent).toContain(money(1000));
    expect(tenderBalance()).toBe(money(sale.order.balanceDueMinor));
    expect(screen.getByRole('button', { name: 'Complete sale' }).getAttribute('aria-disabled')).toBe('true');
    const tender = sale.order.payments[0];
    await act(async () => { await sale.complete(); });
    expect(screen.getByRole('alert').textContent).toBe('finalize: underpaid');
    expect(sale.stage).toEqual({ kind: 'tender', method: 'cash' });
    expect(sale.order.payments).toEqual([tender]);
    expect(completed).not.toHaveBeenCalled();
    // The pane replaces an amount by cancelling the leg (it stays on the ledger as voided and is never sent) and taking another.
    confirmVoid(tender.id);
    keyIn('20.00');
    take();
    expect(captured()).toHaveLength(1);
    expect(captured()[0].amountMinor).toBe(2000);
    confirmVoid(captured()[0].id);
    keyIn('50.00');
    take();
    expect(captured()).toHaveLength(1);
    // TallyUI 5.0.0 use-sale.ts addTender: the cash leg is net (the due), the keyed 50.00 is its tenderedMinor.
    expect(captured()[0]).toMatchObject({ amountMinor: 4375, tenderedMinor: 5000, changeMinor: 625 });
    expect(sale.error).toBeNull();
    confirmVoid(captured()[0].id);
    keyIn('20.00');
    take();
    // TallyUI 5.0.0 tender-pane.tsx:328: Back with part of the money taken opens the cancel view; Cancel and void voids it
    // (cancel-payment-view.tsx:75), and a voided leg stays on the ledger.
    click('Back');
    click('Cancel and void');
    expect(sale.stage.kind).toBe('cart');
    expect(captured()).toEqual([]);
    expect(sale.order.balanceDueMinor).toBe(sale.order.totalMinor);
  }, 15_000);

  // v2's X on a fully paid sale is Done (ruling of 20 Dec 2026, TallyUI 6.51.0).
  it('Back on a fully paid tender completes the sale once and asks nothing', async () => {
    const completed = vi.fn();
    render(<><SaleHarness onSaleCompleted={completed} /><PortalHost /></>);
    addSaleLines();
    click('Cash');
    keyIn('50.00');
    take();
    expect(sale.stage.kind).toBe('tender');
    const back = screen.getByRole('button', { name: 'Back' });
    await act(async () => { fireEvent.click(back); fireEvent.click(back); });
    expect(sale.stage.kind).toBe('receipt');
    expect(screen.queryByTestId('tender-cancel-view')).toBeNull();
    expect(completed).toHaveBeenCalledTimes(1);
  });

  it('records quick cash amounts through the same single pending payment', async () => {
    render(<SaleHarness />);
    addSaleLines();
    click('Cash');
    // The first quick-cash chip offers the exact total.
    fireEvent.click(screen.getByTestId('tender-quick-exact'));
    expect(tenderEntry()).toBe(money(4375));
    take();
    expect(sale.order.payments).toHaveLength(1);
    expect(sale.order.payments[0].amountMinor).toBe(sale.order.totalMinor);
    expect(sale.order.balanceDueMinor).toBe(0);
    await act(async () => { click('Complete sale'); });
    expect(sale.stage.kind).toBe('receipt');
  });

  it('shows the cashier display name when supplied to the receipt', () => {
    const order = createOrderBuilder({ currency: settings.currency, taxContext }).getSnapshot();
    render(<Receipt order={order} store={store} taxLabel={taxLabel} cashier="Alex Shopkeeper" registerId="register-1" newSale={() => {}} />);
    expect(screen.getByText('Cashier: Alex Shopkeeper')).toBeTruthy();
    expect(screen.queryByText(/^Register:/)).toBeNull();
  });

  it('completes a card terminal payment with its optional reference', async () => {
    const completed = vi.fn();
    render(<SaleHarness onSaleCompleted={completed} />);
    addSaleLines();
    click('Card terminal');
    expect(sale.order.payments).toHaveLength(1);
    expect(sale.order.payments[0]).toMatchObject({ method: 'external', amountMinor: sale.order.totalMinor });
    fireEvent.change(screen.getByRole('textbox', { name: 'Terminal reference' }), { target: { value: 'A1B2' } });
    expect(sale.order.payments).toHaveLength(1);
    await act(async () => { click('Complete sale'); });
    expect(screen.getByLabelText(`Card terminal: ${money(4375)} · A1B2`)).toBeTruthy();
    expect(completed.mock.calls[0][0].payments).toEqual([expect.objectContaining({ method: 'external', amountMinor: 4375, reference: 'A1B2' })]);
    expect(document.querySelectorAll('#pos-print-style')).toHaveLength(1);
  });

  it('waits for the sale to be saved before showing the receipt', async () => {
    let saved!: () => void;
    const completed = vi.fn(() => new Promise<void>((resolve) => { saved = resolve; }));
    render(<SaleHarness onSaleCompleted={completed} />);
    addSaleLines();
    click('Card terminal');
    let completion!: Promise<void>;
    act(() => { completion = sale.complete(); });
    expect(completed).toHaveBeenCalledTimes(1);
    expect(sale.stage.kind).toBe('tender');
    expect(screen.queryByRole('button', { name: 'Print receipt' })).toBeNull();
    await act(async () => { saved(); await completion; });
    expect(sale.stage.kind).toBe('receipt');
  });

  it('keeps the tender and reports a saving failure', async () => {
    render(<SaleHarness onSaleCompleted={async () => { throw new Error('Storage full'); }} />);
    addSaleLines();
    click('Card terminal');
    const before = sale.order;
    await act(async () => { await sale.complete(); });
    expect(sale.stage).toEqual({ kind: 'tender', method: 'external' });
    expect(sale.order).toEqual(before);
    expect(screen.getByRole('alert').textContent).toBe('The sale could not be saved: Storage full');
    expect(screen.queryByRole('button', { name: 'Print receipt' })).toBeNull();
  });

  it('reports CartError without adding an unpriced line', () => {
    render(<SaleHarness />);
    act(() => sale.add({ ...entries[0], variant: { ...entries[0].variant, prices: [] } }, traits));
    expect(screen.getByRole('alert').textContent).toBe('Not for sale at this till');
    expect(sale.order.lineItems).toEqual([]);
  });

  it('takes its tax from the TaxProvider: inclusive settings give pricesIncludeTax with the default rate', () => {
    const inclusive: PricingSettings = { currency: 'EUR', pricesIncludeTax: true, taxRatesPpm: { default: 190000, reduced: 70000 } };
    render(<SaleHarness with={inclusive} />);
    act(() => sale.add(entries[1], traits));
    expect(sale.order.pricesIncludeTax).toBe(true);
    expect(sale.order.lineItems[0]).toMatchObject({ taxInclusive: true, taxLines: [expect.objectContaining({ ratePpm: 190000 })] });
    expect(sale.order.totalMinor).toBe(1000);
    expect(sale.order.taxMinor).toBe(160); // 1000 × 19/119, rounded
  });

  it('holds new tax settings while a card sale is in progress: it completes on the old ones, the next sale uses the new', async () => {
    const completed = vi.fn();
    const inclusive: PricingSettings = { currency: 'EUR', pricesIncludeTax: true, taxRatesPpm: { default: 190000 } };
    const view = render(<SaleHarness onSaleCompleted={completed} />);
    act(() => sale.add(entries[1], traits));
    view.rerender(<SaleHarness onSaleCompleted={completed} />);
    expect(sale.order.lineItems).toHaveLength(1);
    click('Card terminal');
    const before = sale.order;
    view.rerender(<SaleHarness onSaleCompleted={completed} with={inclusive} />);
    expect(sale.stage).toEqual({ kind: 'tender', method: 'external' });
    expect(sale.order).toBe(before);
    expect(sale.idle).toBe(false);
    await act(async () => { click('Complete sale'); });
    expect(completed).toHaveBeenCalledOnce();
    expect(completed.mock.calls[0][0]).toMatchObject({ pricesIncludeTax: false, subtotalMinor: 1000, taxMinor: 250, totalMinor: 1250,
      lines: [expect.objectContaining({ netMinor: 1000, taxLines: [expect.objectContaining({ ratePpm: 250000 })] })],
      payments: [expect.objectContaining({ method: 'external', amountMinor: 1250 })] });
    expect(screen.getByLabelText(`Card terminal: ${money(1250)}`)).toBeTruthy();
    click('New sale');
    expect(sale.order.id).not.toBe(before.id);
    expect(sale.order.pricesIncludeTax).toBe(true);
    act(() => sale.add(entries[1], traits));
    expect(sale.order.totalMinor).toBe(1000);
    expect(sale.order.taxMinor).toBe(160);
  });

  it('holds new settings while the cart has lines, and applies them once it is empty', () => {
    const view = render(<SaleHarness />);
    act(() => sale.add(entries[1], traits));
    const before = sale.order.id;
    view.rerender(<SaleHarness with={{ ...pricing, pricesIncludeTax: true }} />);
    expect(sale.order.id).toBe(before);
    expect(sale.order.pricesIncludeTax).toBe(false);
    click('Remove Shirt · Red');
    expect(sale.idle).toBe(true);
    expect(sale.order.id).not.toBe(before);
    expect(sale.order.pricesIncludeTax).toBe(true);
  });
});

it.each([360, 1280])('pins Take and then Complete sale at %i px', async (width) => {
  setWindowWidth(width);
  saveCartSettings(localStorage, session.baseUrl, { ...DEFAULT_CART_SETTINGS, completeOnPaid: false }, session.email);
  saveCachedSettings(localStorage, session.baseUrl, settings);
  vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), orders: {} as RxCollection<PosOrder> });
  shelf.products = [{ ...product, variants: [product.variants[0]] }];
  try {
    await act(async () => { render(<ProductsScreen />); });
    fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
    if (width === 360) fireEvent.click(screen.getByTestId('phone-tab-cart'));
    await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
    const takeButton = screen.getByTestId('tender-take');
    expect(within(screen.getByTestId('tender-pinned')).getByTestId('tender-take')).toBe(takeButton);
    await act(async () => { fireEvent.click(takeButton); });
    const complete = screen.getByTestId('tender-complete');
    expect(within(screen.getByTestId('tender-pinned')).getByTestId('tender-complete')).toBe(complete);
  } finally {
    shelf.products = [];
  }
});

describe('store settings on the POS screen', () => {
  it('renders cached settings immediately and keeps the POS, with no Offline line, when the fetch is unreachable', async () => {
    setWindowWidth(1280, 800);
    saveCachedSettings(localStorage, session.baseUrl, settings);
    vi.mocked(fetchStoreSettings).mockRejectedValue(new StoreSettingsError('unreachable', 'Could not reach the backend.'));
    render(<ProductsScreen />);
    expect(screen.getByText('Tap a product to start a sale')).toBeTruthy();
    await vi.waitFor(() => expect(fetchStoreSettings).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(screen.queryByText('Offline')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.getByTestId('cart-empty-text').textContent).toBe('Tap a product to start a sale');
    expect(fetchStoreSettings).toHaveBeenCalledExactlyOnceWith(session);
  });

  it('reports an unauthorized fetch to the session', async () => {
    vi.mocked(fetchStoreSettings).mockRejectedValue(new StoreSettingsError('unauthorized', 'Please sign in again.'));
    await act(async () => { render(<ProductsScreen />); });
    expect(useSession().reportUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('shows an error without a cache and Retry refetches and saves the settings', async () => {
    setWindowWidth(1280, 800);
    vi.mocked(fetchStoreSettings).mockRejectedValueOnce(new StoreSettingsError('unreachable', 'Could not reach the backend.'));
    render(<ProductsScreen />);
    expect(await screen.findByText('Could not reach the backend.')).toBeTruthy();
    expect(screen.queryByTestId('cart-empty')).toBeNull();
    click('Retry');
    expect(await screen.findByText('Tap a product to start a sale')).toBeTruthy();
    expect(fetchStoreSettings).toHaveBeenCalledTimes(2);
    expect(loadCachedSettings(localStorage, session.baseUrl)).toEqual(settings);
  });
});

// The #597 review: a cash sale whose save threw, then confirmed stored, finishes by Continue, which starts a new sale
// and never shows the receipt; the outbox's yes opens the drawer instead, through components/sale-screen.tsx's own wiring.
describe('the cash drawer on Continue', () => {
  const EPOS_URL = 'http://10.0.0.5:8008/cgi-bin/epos/service.cgi?devid=local_printer&timeout=10000';
  it('a cash sale whose save threw opens the drawer once when the outbox confirms it stored, and Continue opens no more', async () => {
    const db = await createRxDatabase({ name: `continue${randomToken(8)}`, multiInstance: false, storage: getRxStorageMemory() });
    try {
      await (await addPrinterProfileCollection(db)).insert({ id: 'counter', name: 'Counter', connectionType: 'network',
        vendor: 'epson', address: '10.0.0.5', port: 9100, language: 'esc-pos', autoOpenDrawer: true });
      const pulses = vi.fn(async (_url: string) => ({ ok: true, status: 200, text: async () => '<response success="true" code="" status="0"/>' }));
      vi.stubGlobal('fetch', pulses);
      setWindowWidth(1280, 800);
      shelf.products = [{ ...product, variants: [product.variants[0]] }];
      const record = vi.fn().mockRejectedValue(new Error('Storage full'));
      const isStored = vi.fn().mockResolvedValue(true);
      vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), orders: { database: db } as unknown as RxCollection<PosOrder>, record, isStored });
      saveCachedSettings(localStorage, session.baseUrl, settings);
      await act(async () => { render(<ProductsScreen />); });
      fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
      await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
      await act(async () => { take(); });
      const continueButton = await screen.findByRole('button', { name: 'Continue' });
      expect(isStored).toHaveBeenCalledExactlyOnceWith(record.mock.calls[0][0]);
      expect(record.mock.calls[0][0]).toMatchObject({ payments: [{ method: 'cash' }] });
      fireEvent.click(continueButton);
      expect(screen.getByText('Tap a product to start a sale')).toBeTruthy();
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
      // Only the printer's ePOS calls: the till makes its own requests too.
      expect(pulses.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/epos/'))).toEqual([EPOS_URL]);
    } finally {
      shelf.products = [];
      await db.close();
    }
  });
});

describe('the paid screen network receipt', () => {
  let db: RxDatabase;
  const requests = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, status: 200, text: async () => '<response success="true"/>' }));
  const eposCalls = () => requests.mock.calls.filter(([url]) => String(url).includes('/epos/'));
  beforeEach(async () => {
    db = await createRxDatabase({ name: `paid${randomToken(8)}`, multiInstance: false, storage: getRxStorageMemory() });
    await (await addPrinterProfileCollection(db)).insert({ id: 'counter', name: 'Counter', connectionType: 'network',
      vendor: 'epson', address: '10.0.0.5', port: 9100, language: 'esc-pos', autoOpenDrawer: true });
    vi.stubGlobal('fetch', requests);
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), orders: { database: db } as unknown as RxCollection<PosOrder> });
    setWindowWidth(1280, 800);
    shelf.products = [{ ...product, variants: [product.variants[0]] }];
    saveCachedSettings(localStorage, session.baseUrl, settings);
    saveReceiptTemplate(localStorage, session.baseUrl, 'thermal-80mm');
  });
  afterEach(async () => { shelf.products = []; await db.close(); });

  it.each([401, 500, 'forbidden rejection'])('C10/C11 Add Discount handles a coupon read failure (%s)', async failure => {
    const signedIn = sessionFixture({ ...session, capabilities: { orderCreate: 6, coupons: true, pluginContract: 8 } });
    vi.mocked(useSession).mockReturnValue(signedIn);
    const read = vi.spyOn(couponReads, 'readStoreCoupons');
    if (failure === 'forbidden rejection') read.mockRejectedValueOnce(new ConnectorUnauthorizedError('Forbidden', 403));
    vi.stubGlobal('fetch', async (url: string) => new Response(null, {
      status: new URL(url).pathname === '/tally/v1/promotions' ? Number(failure) : 404,
    }));
    await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
    await screen.findByTestId('product-tile-Shirt');
    fireEvent.click(screen.getByTestId('cart-add-menu'));
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Add Discount' })); });
    expect(read).toHaveBeenCalledTimes(1);
    expect(signedIn.reportUnauthorized).toHaveBeenCalledTimes(failure === 401 ? 1 : 0);
    const sheet = within(screen.getByTestId('cart-add-discount-sheet'));
    fireEvent.click(sheet.getByTestId('add-discount-kind-coupon'));
    fireEvent.click(sheet.getByTestId('add-coupon-combobox'));
    expect(screen.getByText('No coupons found')).toBeTruthy();
    fireEvent.change(screen.getByTestId('add-coupon-search-input'), { target: { value: 'SAVE' } });
    expect(sheet.getByTestId('add-coupon-combobox').textContent).toContain('SAVE');
  });

  async function completeSale(method: 'external' | 'cash') {
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(<><ProductsScreen /><PortalHost /></>); });
    fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
    await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
    pickMethod(method);
    await act(async () => { take(); });
    return view;
  }

  /** The store answers the finished sale with another total. */
  async function answerDiffers(view: ReturnType<typeof render>, serverMinor = 1375) {
    const order = vi.mocked(useOutboxContext().record).mock.calls[0]![0];
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent: [{ ...order, syncStatus: 'applied',
      serverRefs: { orderId: 'order_7', displayId: '7', totalMinor: serverMinor },
      warnings: [{ code: 'total_mismatch', expectedMinor: order.totalMinor, serverMinor }] }] });
    await act(async () => { view.rerender(<><ProductsScreen /><PortalHost /></>); });
    return order;
  }

  it('a different store total shows over the receipt and the next cart, not over a payment, and opens the order', async () => {
    const view = await completeSale('external');
    await screen.findByTestId('paid-pane');
    expect(screen.queryByTestId('total-differs-toast')).toBeNull();
    const order = await answerDiffers(view);
    const toast = () => screen.queryByTestId('total-differs-toast');
    expect(toast()!.textContent).toContain("Order #7: the customer paid €15.63, the store's total is €13.75.");
    // The receipt's toast host stays off the paper.
    expect(toast()!.closest('[data-print="hide"]')).toBeTruthy();
    await act(async () => { click('New sale'); });
    expect(toast()).toBeTruthy();
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
    expect(toast()).toBeNull();
    await act(async () => { click('Back'); });
    expect(toast()).toBeTruthy();
    fireEvent.click(screen.getByTestId('total-differs-open'));
    expect(router.push).toHaveBeenCalledExactlyOnceWith({ pathname: '/orders', params: { saleId: order.id } });
    expect(toast()).toBeNull();
  });

  it('a sale sent hours later, no longer among the recent ones, still shows a different store total', async () => {
    const view = await completeSale('external');
    await screen.findByTestId('paid-pane');
    const order = vi.mocked(useOutboxContext().record).mock.calls[0]![0];
    vi.mocked(useOutstandingSales).mockReturnValue([{ ...order, syncStatus: 'applied',
      serverRefs: { orderId: 'order_7', displayId: '7', totalMinor: 1375 },
      warnings: [{ code: 'total_mismatch', expectedMinor: order.totalMinor, serverMinor: 1375 }] }]);
    await act(async () => { view.rerender(<><ProductsScreen /><PortalHost /></>); });
    expect(useOutboxContext().recent).toEqual([]);
    expect(screen.getByTestId('total-differs-toast').textContent)
      .toContain("Order #7: the customer paid €15.63, the store's total is €13.75.");
  });

  it('T16 a sale the store answered before the Sale screen opened shows no message', async () => {
    const view = await completeSale('external');
    await screen.findByTestId('paid-pane');
    view.unmount();
    const reopened = render(<></>);
    await answerDiffers(reopened);
    await screen.findByTestId('product-tile-Shirt');
    expect(screen.queryByTestId('total-differs-toast')).toBeNull();
  });

  it("the cart follows the store's name for the rate; the paid receipt and the paid bill keep the sale's", async () => {
    saveReceiptTemplate(localStorage, session.baseUrl, 'standard');
    const refresh = vi.fn(async () => {});
    const nameRate = (name: string) => vi.mocked(useStoreSettings).mockReturnValue({ state: 'ready', refresh, settings: { ...pricing,
      pricingContext: { tax_country: 'dk' }, allTaxRates: [{ id: 'txr_std', name, rate: '25', location: { country: 'dk' } }] } });
    nameRate('Danish VAT');
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(<><ProductsScreen /><PortalHost /></>); });
    // The till reads its store settings again for a new session object.
    const rename = async (name: string) => {
      nameRate(name);
      vi.mocked(useSession).mockReturnValue(sessionFixture({ ...session }));
      await act(async () => { view.rerender(<><ProductsScreen /><PortalHost /></>); });
    };
    fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
    expect(screen.getByTestId('cart-total-tax-0').textContent).toBe('Danish VAT 25%Excluding tax€3.13');
    // A sale in progress keeps the settings it started with, name and rate together; the emptied cart takes the new ones.
    await rename('Moms');
    expect(screen.getByTestId('cart-total-tax-0').textContent).toBe('Danish VAT 25%Excluding tax€3.13');
    fireEvent.click(screen.getByRole('button', { name: 'Edit quantity of Shirt' }));
    await act(async () => { fireEvent.click(screen.getByTestId('quantity-popover-remove')); });
    fireEvent.click(screen.getByTestId('product-tile-Shirt'));
    expect(screen.getByTestId('cart-total-tax-0').textContent).toBe('Moms 25%Excluding tax€3.13');
    await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
    pickMethod('external');
    await act(async () => { take(); });
    const paid = (label: string) => {
      expect(within(screen.getByTestId('paid-receipt')).getByLabelText(`${label}: €3.13`)).toBeTruthy();
      expect(screen.getByTestId('paid-summary-tax-0').textContent).toBe(`${label}Excluding tax€3.13`);
    };
    paid('Moms 25%');
    await rename('Danish VAT');
    paid('Moms 25%');
    fireEvent.click(screen.getByTestId('receipt-template-select'));
    fireEvent.click(await screen.findByTestId('receipt-template-option-thermal-80mm'));
    expect(screen.getByTestId('receipt-thermal-frame').getAttribute('srcdoc')).toContain('Moms 25%');
  });

  it('a Gift Receipt pick lasts for that sale only', async () => {
    await completeSale('external');
    fireEvent.click(screen.getByTestId('receipt-template-select'));
    fireEvent.click(await screen.findByTestId('receipt-template-option-gift'));
    expect(screen.getByTestId('receipt-template-select').textContent).toBe('Gift Receipt');
    click('New sale');
    fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
    await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
    pickMethod('external');
    await act(async () => { take(); });
    expect(screen.getByTestId('receipt-template-select').textContent).toBe('Thermal Receipt (80mm)');
  });

  it('says Printed to Counter after a network print and offers Print again', async () => {
    saveReceiptPrinter(localStorage, session.baseUrl, 'thermal-80mm', 'counter');
    await completeSale('external');
    await act(async () => { click('Print receipt'); });
    expect(screen.getByTestId('paid-print-done').textContent).toBe('Printed to Counter');
    expect(within(screen.getByTestId('paid-footer')).queryByTestId('paid-print-done')).toBeNull();
    expect(screen.getAllByTestId('paid-print-done')).toHaveLength(1);
    expect(within(screen.getByTestId('paid-pane')).getByTestId('paid-print-done')).toBeTruthy();
    expect(within(screen.getByTestId('paid-scroll')).queryByTestId('paid-print-done')).toBeNull();
    expect(screen.getByRole('button', { name: 'Print again' })).toBeTruthy();
  });

  it('keeps Counter after switching to the print dialog until the next print succeeds', async () => {
    saveReceiptPrinter(localStorage, session.baseUrl, 'thermal-80mm', 'counter');
    let finish!: () => void;
    const dialog = vi.spyOn(receiptTemplates, 'printSalePage').mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
    await completeSale('external');
    await act(async () => { click('Print receipt'); });
    expect(screen.getByTestId('paid-print-done').textContent).toBe('Printed to Counter');
    fireEvent.click(screen.getByTestId('receipt-printer-select'));
    fireEvent.click(await screen.findByTestId('receipt-printer-option-system'));
    expect(screen.getByTestId('paid-print-done').textContent).toBe('Printed to Counter');
    click('Print again');
    expect(dialog).toHaveBeenCalledOnce();
    expect(screen.getByTestId('paid-print-done').textContent).toBe('Printed to Counter');
    await act(async () => { finish(); });
    expect(screen.getByTestId('paid-print-done').textContent).toBe('Sent to the print dialog');
  });

  it('starts the next paid sale without the previous print or its late reprint', async () => {
    saveReceiptPrinter(localStorage, session.baseUrl, 'thermal-80mm', SYSTEM_PRINTER_ID);
    let finish!: () => void;
    vi.spyOn(receiptTemplates, 'printSalePage').mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    await completeSale('external');
    await act(async () => { click('Print receipt'); });
    expect(screen.getByTestId('paid-print-done').textContent).toBe('Sent to the print dialog');
    click('Print again');
    expect(screen.getByTestId('paid-print-loading')).toBeTruthy();
    click('New sale');
    fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
    await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
    pickMethod('external');
    await act(async () => { take(); });
    expect(screen.queryByTestId('paid-print-done')).toBeNull();
    expect(screen.getByTestId('paid-print').textContent).toBe('Print receipt');
    await act(async () => { finish(); });
    expect(screen.queryByTestId('paid-print-done')).toBeNull();
    expect(screen.getByTestId('paid-print').textContent).toBe('Print receipt');
  });

  it('records Counter when it confirms after a template switch', async () => {
    saveReceiptPrinter(localStorage, session.baseUrl, 'thermal-80mm', 'counter');
    await completeSale('external');
    let finish!: () => void;
    requests.mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ ok: true, status: 200, text: async () => '<response success="true"/>' });
    }));
    await act(async () => { click('Print receipt'); });
    expect(screen.getByTestId('paid-print-loading')).toBeTruthy();
    fireEvent.click(screen.getByTestId('receipt-template-select'));
    fireEvent.click(await screen.findByTestId('receipt-template-option-standard'));
    expect(screen.queryByTestId('paid-print-done')).toBeNull();
    expect(screen.getByRole('button', { name: 'Print receipt' }).getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => { finish(); });
    expect(screen.getByTestId('paid-print-done').textContent).toBe('Printed to Counter');
    expect(screen.getByRole('button', { name: 'Print again' })).toBeTruthy();
  });

  it('keeps the successful destination when a reprint fails and clears only the failure on switch', async () => {
    saveReceiptPrinter(localStorage, session.baseUrl, 'thermal-80mm', 'counter');
    await completeSale('external');
    await act(async () => { click('Print receipt'); });
    requests.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await act(async () => { click('Print again'); });
    expect(screen.getByTestId('paid-print-status').textContent).toBe("Couldn't print. Check the printer's address and that it is on.");
    expect(screen.getByTestId('paid-print-done').textContent).toBe('Printed to Counter');
    fireEvent.click(screen.getByTestId('receipt-printer-select'));
    fireEvent.click(await screen.findByTestId('receipt-printer-option-system'));
    expect(screen.queryByTestId('paid-print-status')).toBeNull();
    expect(screen.getByTestId('paid-print-done').textContent).toBe('Printed to Counter');
    expect(screen.getByRole('button', { name: 'Print again' })).toBeTruthy();
  });

  it('says Sent to the print dialog after a Standard print and offers Print again', async () => {
    saveReceiptTemplate(localStorage, session.baseUrl, 'standard');
    const dialog = vi.spyOn(window, 'print').mockImplementation(() => {});
    await completeSale('external');
    expect(screen.queryByTestId('paid-print-done')).toBeNull();
    await act(async () => { click('Print receipt'); });
    expect(dialog).toHaveBeenCalledTimes(1);
    expect(eposCalls()).toHaveLength(0);
    expect(screen.getByTestId('paid-print-done').textContent).toBe('Sent to the print dialog');
    expect(within(screen.getByTestId('paid-footer')).queryByTestId('paid-print-done')).toBeNull();
    expect(screen.getAllByTestId('paid-print-done')).toHaveLength(1);
    expect(within(screen.getByTestId('paid-pane')).getByTestId('paid-print-done')).toBeTruthy();
    expect(within(screen.getByTestId('paid-scroll')).queryByTestId('paid-print-done')).toBeNull();
    expect(screen.getByRole('button', { name: 'Print again' })).toBeTruthy();
  });

  it('says Sent to the print dialog after a Standard auto-print and offers Print again', async () => {
    saveReceiptTemplate(localStorage, session.baseUrl, 'standard');
    savePrintingSettings(localStorage, session.baseUrl, { autoPrintReceipt: true });
    const dialog = vi.spyOn(window, 'print').mockImplementation(() => {});
    await completeSale('external');
    expect((await screen.findByTestId('paid-print-done')).textContent).toBe('Sent to the print dialog');
    expect(screen.getByRole('button', { name: 'Print again' })).toBeTruthy();
    expect(dialog).toHaveBeenCalledTimes(1);
  });

  it.each(['external', 'cash'] as const)('prints a %s sale directly, with only the cash sale opening the drawer', async (method) => {
    saveReceiptPrinter(localStorage, session.baseUrl, 'thermal-80mm', 'counter');
    const dialog = vi.spyOn(window, 'print').mockImplementation(() => {});
    await completeSale(method);
    await act(async () => { click('Print receipt'); });
    const epos = eposCalls();
    const url = 'http://10.0.0.5:8008/cgi-bin/epos/service.cgi?devid=local_printer&timeout=10000';
    expect(epos.map(([target]) => target)).toEqual(method === 'cash' ? [url, url] : [url]);
    const commands = epos.map(([, init]) => String(init?.body).match(/<command>([0-9a-f]+)<\/command>/)?.[1]);
    if (method === 'cash') expect(commands[0]).toBe('1014010003');
    const receipt = commands[commands.length - 1]!;
    expect(Buffer.from(receipt, 'hex').toString('latin1')).toContain('Shirt');
    expect(receipt).not.toContain('101401');
    expect(receipt).not.toContain('1b70');
    expect(dialog).not.toHaveBeenCalled();
  });

  it('shows a failed network auto-print without opening the print dialog', async () => {
    savePrintingSettings(localStorage, session.baseUrl, { autoPrintReceipt: true });
    saveReceiptPrinter(localStorage, session.baseUrl, 'thermal-80mm', 'counter');
    const dialog = vi.spyOn(window, 'print').mockImplementation(() => {});
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (String(url).includes('/epos/')) throw new TypeError('Failed to fetch');
      return requests(url, init);
    });
    await completeSale('external');
    expect((await screen.findByTestId('paid-print-status')).textContent).toBe("Couldn't print. Check the printer's address and that it is on.");
    expect(dialog).not.toHaveBeenCalled();
    expect(screen.queryByTestId('print-failed-toast')).toBeNull();
    // The button is off until the automatic print settles; with auto-print on it reads "Print receipt · New sale".
    await vi.waitFor(() => expect(screen.getByTestId('paid-new-sale').getAttribute('aria-disabled')).not.toBe('true'));
    fireEvent.click(screen.getByTestId('paid-new-sale'));
    expect(screen.getByTestId('cart-empty')).toBeTruthy();
    expect(screen.queryByTestId('print-failed-toast')).toBeNull();
  });

  describe('auto-print with auto-show off', () => {
    beforeEach(() => {
      saveCartSettings(localStorage, session.baseUrl, { ...DEFAULT_CART_SETTINGS, autoShowReceipt: false });
      savePrintingSettings(localStorage, session.baseUrl, { autoPrintReceipt: true });
    });
    const reprintOpens = (finished: number) => {
      click('Reprint');
      expect(router.push).toHaveBeenCalledExactlyOnceWith({ pathname: '/orders',
        params: { saleId: vi.mocked(useOutboxContext().record).mock.calls[finished]![0].id, view: 'receipt' } });
    };

    it.each(['Close', 'Reprint'])('shows a network failure over the next sale until %s', async (button) => {
      saveReceiptPrinter(localStorage, session.baseUrl, 'thermal-80mm', 'counter');
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        if (String(url).includes('/epos/')) throw new TypeError('Failed to fetch');
        return requests(url, init);
      });
      await completeSale('external');
      const toast = await screen.findByTestId('print-failed-toast');
      expect(screen.getByTestId('cart-empty')).toBeTruthy();
      expect(toast.getAttribute('role')).toBe('alert');
      expect(toast.textContent).toContain("Receipt didn't print");
      expect(toast.textContent).toContain("Couldn't print. Check the printer's address and that it is on.");
      expect(within(toast).getByTestId('print-failed-reprint').textContent).toBe('Reprint');
      fireEvent.click(screen.getByTestId('product-tile-Shirt'));
      if (button === 'Close') fireEvent.click(within(toast).getByTestId('print-failed-close'));
      else reprintOpens(0);
      expect(screen.queryByTestId('cart-empty')).toBeNull();
      expect(screen.queryByTestId('print-failed-toast')).toBeNull();
    });

    it('says what to check when the printer did not answer, and keeps Reprint', async () => {
      saveReceiptPrinter(localStorage, session.baseUrl, 'thermal-80mm', 'counter');
      vi.spyOn(thermalPrinting, 'printReceiptToNetwork').mockRejectedValue(new NetworkPrintError(
        new PrintError('failed', 'Epson ePOS printer at http://10.0.0.5:8008 did not answer within 15000 ms')));
      await completeSale('external');
      const toast = await screen.findByTestId('print-failed-toast');
      expect(screen.getByTestId('cart-empty')).toBeTruthy();
      expect(toast.textContent).toContain("Receipt didn't print");
      expect(toast.textContent).toContain('The printer did not answer. Check it is on and connected, then try again.');
      expect(within(toast).getByTestId('print-failed-reprint').textContent).toBe('Reprint');
      reprintOpens(0);
    });

    it('shows no notice when printing succeeds', async () => {
      saveReceiptPrinter(localStorage, session.baseUrl, 'thermal-80mm', SYSTEM_PRINTER_ID);
      const print = vi.spyOn(receiptTemplates, 'printSalePage').mockResolvedValue(undefined);
      await completeSale('external');
      await screen.findByTestId('cart-empty');
      expect(print).toHaveBeenCalledOnce();
      expect(screen.queryByTestId('print-failed-toast')).toBeNull();
    });

    it.each(['succeeds', 'fails'])('opens the right receipt when the next auto-print %s', async (outcome) => {
      saveReceiptPrinter(localStorage, session.baseUrl, 'thermal-80mm', SYSTEM_PRINTER_ID);
      const print = vi.spyOn(receiptTemplates, 'printSalePage').mockRejectedValueOnce(new Error()).mockResolvedValue(undefined);
      if (outcome === 'fails') print.mockRejectedValueOnce(new Error());
      await completeSale('external');
      await screen.findByTestId('print-failed-toast');
      fireEvent.click(screen.getByTestId('product-tile-Shirt'));
      await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
      pickMethod('external');
      await act(async () => { take(); });
      await screen.findByTestId('cart-empty');
      reprintOpens(outcome === 'fails' ? 1 : 0);
      expect(print).toHaveBeenCalledTimes(2);
      expect(print.mock.calls[1]).not.toEqual(print.mock.calls[0]);
    });

    it('offers Reprint when Standard printWindow throws', async () => {
      saveReceiptTemplate(localStorage, session.baseUrl, 'standard');
      vi.spyOn(window, 'print').mockImplementation(() => { throw new Error('No printer'); });
      await completeSale('external');
      const toast = await screen.findByTestId('print-failed-toast');
      expect(screen.getByTestId('cart-empty')).toBeTruthy();
      expect(toast.textContent).toContain("Couldn't print. Try again.");
      reprintOpens(0);
    });

    it('shows no notice when the cashier cancels the iOS print dialog', async () => {
      saveReceiptPrinter(localStorage, session.baseUrl, 'thermal-80mm', SYSTEM_PRINTER_ID);
      const print = vi.spyOn(receiptTemplates, 'printSalePage').mockRejectedValue({ code: 'ERR_PRINT_INCOMPLETE' });
      await completeSale('external');
      await screen.findByTestId('cart-empty');
      expect(print).toHaveBeenCalledOnce();
      expect(screen.queryByTestId('print-failed-toast')).toBeNull();
    });
  });

  it('prints a 58mm sale to Counter at 32 columns', async () => {
    saveReceiptTemplate(localStorage, session.baseUrl, 'thermal-58mm');
    saveReceiptPrinter(localStorage, session.baseUrl, 'thermal-58mm', 'counter');
    await completeSale('external');
    await act(async () => { click('Print receipt'); });
    const calls = eposCalls();
    expect(calls).toHaveLength(1);
    const hex = String(calls[0]![1]?.body).match(/<command>([0-9a-f]+)<\/command>/)?.[1]!;
    const lines = Buffer.from(hex, 'hex').toString('latin1').split('\n');
    expect(lines).toContain('-'.repeat(32));
    expect(lines).not.toContain('-'.repeat(42));
  });

  it('prints the same order reference as the thermal page instead of the full sale id', async () => {
    saveReceiptPrinter(localStorage, session.baseUrl, 'thermal-80mm', 'counter');
    await completeSale('external');
    const order = vi.mocked(useOutboxContext().record).mock.calls[0]![0];
    expect(screen.getByTestId('receipt-thermal-frame').getAttribute('srcdoc')).toContain(orderReference(order));
    await act(async () => { click('Print receipt'); });
    const hex = String(eposCalls()[0]![1]?.body).match(/<command>([0-9a-f]+)<\/command>/)?.[1]!;
    const text = Buffer.from(hex, 'hex').toString('latin1');
    expect(text).toContain(orderReference(order));
    expect(text).not.toContain(order.saleId!);
  });

  it.each([['nothing', null, 1, 0], ['Print dialog', SYSTEM_PRINTER_ID, 0, 1]] as const)(
    'with %s saved, an 80mm sale prints on the printer Auto names', async (_name, saved, sent, opened) => {
      saveReceiptPrinter(localStorage, session.baseUrl, 'thermal-80mm', saved);
      const dialog = vi.spyOn(receiptTemplates, 'printSalePage').mockResolvedValue(undefined);
      await completeSale('external');
      expect(screen.getByTestId('receipt-printer-select').textContent).toBe(saved ? 'Auto — Print dialog' : 'Auto — Counter');
      await act(async () => { click('Print receipt'); });
      expect(eposCalls()).toHaveLength(sent);
      expect(dialog).toHaveBeenCalledTimes(opened);
    });

  it('prints only this receipt to Counter and returns to Auto on the next sale', async () => {
    saveReceiptPrinter(localStorage, session.baseUrl, 'thermal-80mm', SYSTEM_PRINTER_ID);
    const dialog = vi.spyOn(window, 'print').mockImplementation(() => {});
    await completeSale('external');
    fireEvent.click(screen.getByTestId('receipt-printer-select'));
    fireEvent.click(await screen.findByTestId('receipt-printer-option-counter'));
    expect(loadReceiptPrinter(localStorage, session.baseUrl, 'thermal-80mm')).toBe(SYSTEM_PRINTER_ID);
    await act(async () => { click('Print receipt'); });
    expect(eposCalls()).toHaveLength(1);
    expect(document.getElementById('tallyui-print-frame')).toBeNull();
    expect(dialog).not.toHaveBeenCalled();
    click('New sale');
    fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
    await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
    pickMethod('external');
    await act(async () => { take(); });
    expect(screen.getByTestId('receipt-printer-select').textContent).toBe('Auto — Print dialog');
  });

  it('prints to the saved Counter printer when the picked printer disappears', async () => {
    saveReceiptPrinter(localStorage, session.baseUrl, 'thermal-80mm', 'counter');
    const back = await printerProfilesOf(useOutboxContext().orders!)!.insert({ id: 'back', name: 'Back room', connectionType: 'network',
      vendor: 'epson', address: '10.0.0.6', port: 9100, language: 'esc-pos' });
    await completeSale('external');
    fireEvent.click(screen.getByTestId('receipt-printer-select'));
    fireEvent.click(await screen.findByTestId('receipt-printer-option-back'));
    expect(screen.getByTestId('receipt-printer-select').textContent).toBe('Back room');
    await act(async () => { await back.remove(); });
    expect(await screen.findByText('Auto — Counter')).toBeTruthy();
    await act(async () => { click('Print receipt'); });
    expect(eposCalls().map(([url]) => url)).toEqual([expect.stringContaining('10.0.0.5:8008/cgi-bin/epos/')]);
  });

  it('clears a failed print status when switching from Counter to the print dialog', async () => {
    saveReceiptPrinter(localStorage, session.baseUrl, 'thermal-80mm', 'counter');
    await completeSale('external');
    requests.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await act(async () => { click('Print receipt'); });
    expect((await screen.findByTestId('paid-print-status')).textContent).toBe("Couldn't print. Check the printer's address and that it is on.");
    fireEvent.click(screen.getByTestId('receipt-printer-select'));
    fireEvent.click(await screen.findByTestId('receipt-printer-option-system'));
    expect(screen.queryByTestId('paid-print-status')).toBeNull();
  });
});
