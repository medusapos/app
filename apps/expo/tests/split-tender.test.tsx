// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { toOrderCreateEnvelope, type PosOrder } from '@tallyui/pos';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
import { PRINT_AND_NEW_SALE_LABEL } from '../components/paid-footer';
import { openOrderStore } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { sessionFixture } from './session-fixture';
import { fetchStoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { loadReceiptTemplate, printSalePage, saveReceiptTemplate } from '../lib/receipt-templates';
import { savePrintingSettings } from '../lib/printing-settings';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { setWindowWidth } from './window-width';
import { confirmOfflineTake, keyIn, pickMethod, take, takeLeg, tenderBalance, tenderEntry, tenderLegRows } from './tender-pane';
import { rememberNoReader } from './store-terminal-answer';

vi.mock('../lib/pos-connector', async (original) => (await import('./pos-connector-mock')).mockPosConnector(original));
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, router: { setParams: vi.fn() }, Stack: { Screen: () => null } }));
let uses24hourClock: boolean | null;
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock }] }));
vi.mock('react-native', async (original) => {
  const actual = await original<typeof import('react-native')>();
  return { ...actual, Text: (props: ComponentProps<typeof actual.Text>) =>
    <actual.Text {...props} {...{ dataSet: { class: props.className } }} /> };
});
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(), useOutboxOrders: () => null }));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
vi.mock('../lib/register-context', async (original) => ({
  ...await original<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
// The thermal print queue, observed; the templates and the page stay real.
vi.mock('../lib/receipt-templates', async (original) => ({
  ...await original<typeof import('../lib/receipt-templates')>(), printSalePage: vi.fn(),
}));
vi.mock('../lib/store-settings', async (original) => ({
  ...await original<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn(),
}));

let store: Awaited<ReturnType<typeof openOrderStore>>;
const record = vi.fn(async (_order: PosOrder) => {});
const add = () => fireEvent.click(screen.getByTestId('product-tile-Shirt'));
const headline = () => screen.getByTestId('tender-headline').textContent;
const expectStruck = (element: HTMLElement, struck: boolean) =>
  expect(element.dataset.class!.split(' ').includes('line-through')).toBe(struck);
beforeEach(async () => {
  uses24hourClock = null;
  setWindowWidth(1280);
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  const session = { baseUrl: `https://split-${crypto.randomUUID()}.test`, email: 'admin@store.test', token: 'jwt',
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
  rememberNoReader(session.baseUrl);
  store = await openOrderStore(session.baseUrl);
  record.mockReset().mockResolvedValue(undefined);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, record, state: { pending: 0, sending: false },
    recent: [], savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn(async () => true) });
});
afterEach(async () => {
  cleanup();
  await store.close();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.mocked(printSalePage).mockReset();
});
async function startSplit() {
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  await screen.findByTestId('product-tile-Shirt');
  add();
  // v2's cart foot: Checkout opens the one tender pane, which takes split legs itself.
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  expect(headline()).toBe('To paySplit');
  expect(tenderBalance()).toBe('€24.00');
}
function tender(method: 'card' | 'cash', amount: string) {
  takeLeg(method === 'card' ? 'external' : 'cash', amount);
}
function percentCash(percent: '50' | '33') {
  fireEvent.click(screen.getByTestId('tender-split-chip'));
  fireEvent.click(screen.getByTestId('tender-percent'));
  fireEvent.click(screen.getByTestId(percent === '50' ? 'tender-percent-50' : 'tender-percent-type'));
  if (percent === '33') keyIn('33');
  pickMethod('cash');
  take();
}
function confirmVoid() {
  fireEvent.click(screen.getByTestId('tender-leg-void-dialog-confirm'));
}
async function complete() {
  await screen.findByTestId('paid-new-sale');
  expect(record).toHaveBeenCalledOnce();
  const order = record.mock.calls[0][0];
  return toOrderCreateEnvelope(order, 'register-1');
}

it.each([false, true])('uses the device clock in the checkout title (uses24hourClock: %s)', async (clock) => {
  uses24hourClock = clock;
  await startSplit();
  const title = screen.getByTestId('cart-checkout-title').textContent!;
  expect(title).toMatch(/\d{2}:\d{2}/);
  expect(/\b(?:AM|PM)\b/i.test(title)).toBe(!clock);
});

/** TallyUI's I18nProvider reads the device's language here. */
function deviceLanguage(locale: string) {
  const options = Intl.DateTimeFormat().resolvedOptions();
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ ...options, locale });
}

it.each([
  { language: 'de-DE', clock: null, amPm: false },
  { language: 'en-US', clock: null, amPm: true },
  { language: 'de-DE', clock: false, amPm: true },
])("writes the checkout title's time as a $language device does (uses24hourClock: $clock)", async ({ language, clock, amPm }) => {
  deviceLanguage(language);
  uses24hourClock = clock;
  await startSplit();
  expect(screen.getByTestId('cart-checkout-title').textContent).toMatch(amPm ? / · Today · \d{2}:\d{2}\s[AP]M$/ : / · Today · \d{2}:\d{2}$/);
});

it('takes half the sale in cash with the 50% chip', async () => {
  await startSplit();
  percentCash('50');
  expect(screen.queryByTestId(`${tenderLegRows()[0].dataset.testid}-note`)).toBeNull();
  expect(screen.getByTestId('tender-caption').textContent).toContain('Remaining');
  expect(tenderBalance()).toBe('€12.00');
  tender('card', '12.00');
  const { payload } = await complete();
  expect(payload.payments).toEqual([
    expect.objectContaining({ method: 'cash', amountMinor: 1200 }),
    expect.objectContaining({ method: 'external', amountMinor: 1200 }),
  ]);
}, 15000);

it('takes half the remaining balance after a card leg', async () => {
  await startSplit();
  tender('card', '10.00');
  percentCash('50');
  expect(tenderBalance()).toBe('€7.00');
  tender('card', '7.00');
  const { payload } = await complete();
  expect(payload.payments[1]).toMatchObject({ method: 'cash', amountMinor: 700 });
}, 15000);

it('rounds a typed 33% of €23.99 to 792 minor', async () => {
  await startSplit();
  tender('card', '0.01');
  expect(tenderBalance()).toBe('€23.99');
  percentCash('33');
  expect(tenderBalance()).toBe('€16.07');
  tender('card', '16.07');
  const { payload } = await complete();
  expect(payload.payments[1]).toMatchObject({ method: 'cash', amountMinor: 792 });
}, 15000);

it('keeps the captured leg when the void dialog is dismissed', async () => {
  await startSplit();
  tender('card', '10.00');
  fireEvent.click(screen.getByTestId(/^tender-leg-.*-void$/));
  const dialog = within(screen.getByTestId('tender-leg-void-dialog'));
  expect(dialog.getByText('Cancel this payment?')).toBeTruthy();
  fireEvent.click(dialog.getByTestId('tender-leg-void-dialog-cancel'));
  expect(screen.queryByTestId('tender-leg-void-dialog')).toBeNull();
  expect(screen.getByTestId(/^tender-leg-.*-status$/).textContent).toBe('Captured');
  expect(tenderBalance()).toBe('€14.00');
}, 15000);

it('restores the balance when the void is confirmed', async () => {
  await startSplit();
  tender('cash', '8.00');
  fireEvent.click(screen.getByTestId(/^tender-leg-.*-void$/));
  expect(tenderBalance()).toBe('€16.00');
  confirmVoid();
  expect(screen.getByTestId(/^tender-leg-.*-status$/).textContent).toBe('Cancelled');
  expect(tenderBalance()).toBe('€24.00');
}, 15000);

it('voids only the card leg and keeps the cash leg', async () => {
  await startSplit();
  tender('card', '10.00');
  const card = within(tenderLegRows()[0]);
  tender('cash', '5.00');
  fireEvent.click(card.getByTestId(/-void$/));
  confirmVoid();
  expect(card.getByTestId(/-status$/).textContent).toBe('Cancelled');
  const ledger = within(screen.getByTestId('tender-ledger'));
  const cash = tenderLegRows().find((row) => row.contains(ledger.getByText('Cash')))!;
  expect(within(cash).getByTestId(/-status$/).textContent).toBe('Captured');
  expect(tenderBalance()).toBe('€19.00');
  // The summary lists both: the card row Cancelled and struck, the cash row as before; Paid is the cash leg only.
  const summary = within(screen.getByTestId('tender-order-summary'));
  expect(tenderLegRows()).toHaveLength(2);
  expectStruck(card.getByText('Card terminal'), true);
  expectStruck(card.getByText('€10.00'), true);
  expectStruck(within(cash).getByText('Cash'), false);
  expectStruck(within(cash).getByText('€5.00'), false);
  expect(summary.getByText('Paid').parentElement!.textContent).toBe('Paid€5.00');
  expect(summary.getByTestId('tender-ledger-lead').textContent).toBe('Remaining€19.00');
}, 15000);

// The keypad tender pane's steps exceed the 5 s default on CI runners.
it('takes a card part and a cash remainder, shows change from cash only, and records both payments', async () => {
  await startSplit();
  tender('card', '10.00');
  expect([headline(), tenderBalance()]).toEqual(['RemainingSplit€10.00 of €24.00 paid', '€14.00']);
  expect(screen.queryByTestId('tender-change')).toBeNull();
  expect(tenderEntry()).toBe('€14.00');
  tender('cash', '20.00');
  const rows = tenderLegRows();
  expect(rows).toHaveLength(2);
  for (const row of rows) expect(screen.getAllByTestId(row.dataset.testid!)).toHaveLength(1);
  expect(screen.getByTestId('tender-ledger-totals').textContent).toContain('Paid€24.00');
  expect(screen.getByTestId('tender-ledger-lead').textContent).toMatch(/^Paid in full\b/);
  expect(tenderBalance()).toBe('€0.00');
  expect(screen.getByTestId('tender-change').textContent).toBe('Change €6.00');
  const command = await complete();
  expect(command.type).toBe('order.create');
  expect(command.payload.totalMinor).toBe(2400);
  expect(command.payload.payments).toEqual([
    expect.objectContaining({ method: 'external', amountMinor: 1000 }),
    expect.objectContaining({ method: 'cash', amountMinor: 1400, tenderedMinor: 2000, changeMinor: 600 }),
  ]);
  expect(screen.getByLabelText('Card terminal: €10.00')).toBeTruthy();
  expect(screen.getByLabelText('Cash: €14.00')).toBeTruthy();
  expect(screen.getByLabelText('Tendered: €20.00')).toBeTruthy();
  expect(screen.getByLabelText('Change: €6.00')).toBeTruthy();
  expect(screen.getByTestId('paid-change-figure').textContent).toBe('Change €6.00');
  expect(screen.getByTestId('paid-change-tendered').textContent).toBe('Paid €24.00 · tendered €20.00 in cash · 2 payments');
  expect(screen.getByTestId('paid-change-tick')).toBeTruthy();
  expect(screen.getByTestId('paid-change-tick').querySelector('svg')?.getAttribute('width')).toBe('36');
}, 15000);

// The keypad tender pane's steps exceed the 5 s default on CI runners.
it('leads a cash sale with change with v2\'s tick, change heading and paid · tendered line', async () => {
  await startSplit();
  tender('cash', '30.00');
  await complete();
  expect(screen.getByTestId('paid-change-figure').textContent).toBe('Change €6.00');
  expect(screen.getByTestId('paid-change-tendered').textContent).toBe('Paid €24.00 · tendered €30.00 in cash');
  // A line that wraps on a phone stays under the tick, as v2's.
  for (const id of ['paid-change-figure', 'paid-change-tendered']) expect(screen.getByTestId(id).dataset.class).toContain('text-center');
  expect(screen.getByTestId('paid-change-tick')).toBeTruthy();
  expect(screen.getByTestId('paid-change-due').textContent).not.toContain('Change Due');
}, 15000);

// The keypad tender pane's steps exceed the 5 s default on CI runners.
it('caps a card part at the balance due, with no change from card', async () => {
  await startSplit();
  // The pane caps a card leg before it is taken: over the balance, Take is refused with v2's hint, and nothing is recorded.
  tender('card', '30.00');
  expect(screen.getByTestId('tender-entry-hint').textContent).toBe("Only €24.00 is due — Card terminal can't give change");
  expect(screen.getByTestId('tender-take').getAttribute('aria-disabled')).toBe('true');
  expect(tenderLegRows()).toHaveLength(0);
  tender('card', '24.00');
  expect(screen.getByTestId('tender-paid').textContent).toBe('€24.00 of €24.00 paid');
  expect(tenderBalance()).toBe('€0.00');
  expect(screen.queryByTestId('tender-change')).toBeNull();
  const { payload } = await complete();
  expect(payload.payments).toEqual([expect.objectContaining({ method: 'external', amountMinor: 2400 })]);
  expect(payload.payments[0].changeMinor ?? 0).toBe(0);
  expect(screen.getByTestId('paid-change-figure').textContent).toBe('Paid €24.00');
  expect(screen.getByTestId('paid-change-tendered').textContent).toBe('Card terminal');
}, 15000);

it('shows the paid amount and Cash for an exact cash sale', async () => {
  await startSplit();
  tender('cash', '24.00');
  await complete();
  expect(screen.getByTestId('paid-change-figure').textContent).toBe('Paid €24.00');
  expect(screen.getByTestId('paid-change-tendered').textContent).toBe('Cash');
  expect(screen.getByTestId('paid-change-tick')).toBeTruthy();
}, 15000);

it('shows both methods and the payment count for a split sale without change', async () => {
  await startSplit();
  tender('card', '10.00');
  tender('cash', '14.00');
  await complete();
  expect(screen.getByTestId('paid-change-figure').textContent).toBe('Paid €24.00');
  expect(screen.getByTestId('paid-change-tendered').textContent).toBe('Card terminal + Cash · 2 payments');
}, 15000);

it('removing a tender restores the balance due', async () => {
  await startSplit();
  tender('card', '10.00');
  expect(tenderBalance()).toBe('€14.00');
  // Cancel payment voids the leg: it stays on the ledger, struck through, and counts nothing.
  fireEvent.click(screen.getByTestId(/^tender-leg-.*-void$/));
  confirmVoid();
  expect(screen.queryByTestId('tender-paid')).toBeNull();
  expect([headline(), tenderBalance()]).toEqual(['To paySplit', '€24.00']);
  expect(tenderEntry()).toBe('€24.00');
  expect(screen.queryByTestId(/^tender-leg-.*-void$/)).toBeNull();
  expect(screen.getByTestId(/^tender-leg-.*-status$/).textContent).toBe('Cancelled');
  expect(screen.getByTestId('tender-complete').getAttribute('aria-disabled')).toBe('true');
  expect(record).not.toHaveBeenCalled();
  // v2's summary keeps the cancelled payment, struck through, and counts nothing for it under Paid.
  const summary = within(screen.getByTestId('tender-order-summary'));
  const [row] = tenderLegRows();
  expect(tenderLegRows()).toHaveLength(1);
  const rowId = row.getAttribute('data-testid');
  expect(summary.getByTestId(`${rowId}-status`).textContent).toBe('Cancelled');
  expectStruck(within(row).getByText('Card terminal'), true);
  expectStruck(within(row).getByText('€10.00'), true);
  expect(summary.getByText('Paid').parentElement!.textContent).toBe('Paid€0.00');
  expect(summary.getByTestId('tender-ledger-remaining').textContent).toBe('€24.00');
  expect(within(summary.getByTestId('cart-footer')).getAllByText('Total')).toHaveLength(1);
});

// The keypad tender pane's steps exceed the 5 s default on CI runners.
it('takes a cash part and the rest on the card terminal, and records both payments against the order total', async () => {
  await startSplit();
  tender('cash', '5.00');
  expect([headline(), tenderBalance()]).toEqual(['RemainingSplit€5.00 of €24.00 paid', '€19.00']);
  // The Card terminal tile prefills the balance due, so Take settles the rest.
  pickMethod('external');
  expect(tenderEntry()).toBe('€19.00');
  take();
  expect(tenderBalance()).toBe('€0.00');
  expect(screen.queryByTestId('tender-change')).toBeNull();
  const { payload } = await complete();
  expect(payload.totalMinor).toBe(2400);
  expect(payload.payments).toEqual([
    expect.objectContaining({ method: 'cash', amountMinor: 500 }),
    expect.objectContaining({ method: 'external', amountMinor: 1900 }),
  ]);
}, 15000);

it('shows the screen-only paid summary beside the receipt on wide windows', async () => {
  await startSplit();
  tender('card', '10.00');
  tender('cash', '20.00');
  await complete();
  const summary = screen.getByTestId('paid-summary');
  expect(summary.parentElement?.closest('[data-print="hide"]')).toBeTruthy();
  expect(screen.getByTestId('paid-layout').contains(summary)).toBe(true);
  for (const text of ['Card terminal', '€10.00', 'Cash', '€14.00', 'Tendered €20.00 · change €6.00', 'Total', '€24.00', 'Paid in full']) {
    expect(summary.textContent).toContain(text);
  }
  expect(summary.textContent).toContain('Paid€24.00');
  expect(summary.textContent).not.toContain('€30.00');
  expect(screen.getByTestId('paid-change-due').textContent).toContain('€6.00');
  expect(screen.getByLabelText('Card terminal: €10.00')).toBeTruthy();
  expect(screen.getByLabelText('Total: €24.00')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'New sale' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Print receipt' })).toBeTruthy();
  // v2's footer bar is the left pane's, never the summary column's.
  const footer = screen.getByTestId('paid-footer');
  expect(summary.parentElement!.contains(footer)).toBe(false);
  expect(screen.getByTestId('paid-pane').contains(footer)).toBe(true);
}, 15000);

// v2's footer bar: one Print receipt and one New sale, with Email receipt, along the bottom and outside the receipt card.
it('puts Email receipt, Print receipt and New sale in the paid footer, not in the receipt', async () => {
  await startSplit();
  tender('cash', '30.00');
  await complete();
  const footer = screen.getByTestId('paid-footer');
  const card = screen.getByTestId('receipt-order').parentElement!;
  for (const name of ['Print receipt', 'New sale']) {
    const buttons = screen.getAllByRole('button', { name });
    expect(buttons).toHaveLength(1);
    expect(footer.contains(buttons[0])).toBe(true);
    expect(card.contains(buttons[0])).toBe(false);
  }
  expect(screen.queryByTestId('receipt-footer')).toBeNull();
  expect(footer.contains(screen.getByTestId('receipt-email-open'))).toBe(true);
  expect(card.contains(screen.getByTestId('receipt-email-open'))).toBe(false);
}, 15000);

it('starts a new sale from the ✕ at the top of the paid screen', async () => {
  await startSplit();
  tender('cash', '24.00');
  await complete();
  const close = screen.getByTestId('paid-close');
  expect(close.getAttribute('aria-label')).toBe('Close');
  expect(close.closest('[data-print="hide"]')).toBeTruthy();
  await act(async () => { fireEvent.click(close); });
  expect(screen.queryByTestId('paid-footer')).toBeNull();
  expect(screen.getByText('Tap a product to start a sale')).toBeTruthy();
}, 15000);

// The keypad tender pane's steps exceed the 5 s default on CI runners.
it('shows each payment of a sent split sale as Captured with no Recorded offline', async () => {
  await startSplit();
  tender('card', '10.00');
  tender('cash', '20.00');
  await complete();
  const summary = screen.getByTestId('paid-summary');
  const payments = record.mock.calls[0][0].payments;
  expect(payments).toHaveLength(2);
  for (const { id } of payments) {
    expect(within(summary).getByTestId(`summary-payment-${id}-status`).textContent).toBe('Captured');
  }
  expect(summary.textContent).not.toContain('Recorded offline');
}, 15000);

// The keypad tender pane's steps exceed the 5 s default on CI runners.
it('shows a sent cash payment as Captured', async () => {
  await startSplit();
  tender('cash', '24.00');
  await complete();
  const summary = screen.getByTestId('paid-summary');
  const [{ id }] = record.mock.calls[0][0].payments;
  expect(within(summary).getByTestId(`summary-payment-${id}-status`).textContent).toBe('Captured');
  expect(summary.textContent).not.toContain('Recorded offline');
}, 15000);

it('shows tender beside the order summary at 768 × 1024', async () => {
  setWindowWidth(768, 1024);
  await startSplit();
  const panels = screen.getByTestId('till-panels');
  expect(panels.style.flexDirection).toBe('row');
  expect(within(panels).getByTestId('tender-slot')).toBeTruthy();
  expect(within(panels).getByTestId('tender-order-summary')).toBeTruthy();
});

it('shows the paid summary beside the receipt at 800 px wide', async () => {
  setWindowWidth(800);
  await startSplit();
  tender('card', '24.00');
  await complete();
  expect(within(screen.getByTestId('paid-layout')).getByTestId('paid-summary')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'New sale' })).toBeTruthy();
  const footer = screen.getByTestId('paid-footer');
  expect(screen.getAllByRole('button', { name: 'Print receipt' })).toEqual([within(footer).getByTestId('paid-print')]);
  expect(screen.getAllByRole('button', { name: 'New sale' })).toEqual([within(footer).getByTestId('paid-new-sale')]);
  expect(screen.getByTestId('paid-close')).toBeTruthy();
}, 15000);

it('offers New sale without a paid summary on a landscape phone at 932 × 430', async () => {
  await startPhone();
  act(() => setWindowWidth(932, 430));
  tender('card', '24.00');
  await complete();
  expect(screen.queryByTestId('paid-layout')).toBeNull();
  expect(screen.queryByTestId('paid-summary')).toBeNull();
  expect(screen.getByRole('button', { name: 'New sale' })).toBeTruthy();
}, 15000);

// The paid screen's Print receipt: Standard prints the window, a thermal template prints its own page through the queue.
async function paidCash() {
  await startSplit();
  tender('cash', '30.00');
  await complete();
}
async function chooseTemplate(id: 'standard' | 'thermal-80mm' | 'thermal-58mm') {
  await act(async () => { fireEvent.click(screen.getByTestId('receipt-template-select')); });
  await act(async () => { fireEvent.click(screen.getByTestId(`receipt-template-option-${id}`)); });
}
const printButton = () => screen.getByTestId('paid-print');

it('a template chosen on the paid screen lasts for that sale, and the next opens on the saved one', async () => {
  const { baseUrl } = useSession().session!;
  saveReceiptTemplate(localStorage, baseUrl, 'thermal-80mm');
  vi.mocked(printSalePage).mockResolvedValue();
  await paidCash();
  await chooseTemplate('thermal-58mm');
  expect(screen.getByTestId('receipt-thermal-frame').getAttribute('srcdoc')).toContain('width: 32ch');
  expect(loadReceiptTemplate(localStorage, baseUrl)).toBe('thermal-80mm');
  // The record mock writes no pos_orders row, so without New sale TallyUI 6.43.0 would restore the completed sale; the app finds the order and removes the draft.
  await act(async () => { fireEvent.click(screen.getByTestId('paid-new-sale')); });
  cleanup();
  record.mockClear();
  await paidCash();
  const page = screen.getByTestId('receipt-thermal-frame').getAttribute('srcdoc');
  expect(page).toContain('width: 48ch');
  await act(async () => { fireEvent.click(printButton()); });
  expect(printSalePage).toHaveBeenCalledOnce();
  expect(printSalePage).toHaveBeenCalledWith(page);
}, 15000);

it('auto-prints a Standard sale through the window, once', async () => {
  savePrintingSettings(localStorage, useSession().session!.baseUrl, { autoPrintReceipt: true });
  const print = vi.spyOn(window, 'print').mockImplementation(() => {});
  await paidCash();
  expect(screen.getByTestId('paid-new-sale').textContent).toBe(PRINT_AND_NEW_SALE_LABEL);
  await waitFor(() => expect(print).toHaveBeenCalledTimes(1));
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 120)));
  expect(print).toHaveBeenCalledTimes(1);
  expect(printSalePage).not.toHaveBeenCalled();
}, 15000);

it.each([['thermal-80mm', 'thermal-58mm', '48ch'], ['thermal-58mm', 'thermal-80mm', '32ch']] as const)('auto-prints the next sale through the saved %s template, not the %s one picked for the last', async (saved, picked, width) => {
  const { baseUrl } = useSession().session!;
  savePrintingSettings(localStorage, baseUrl, { autoPrintReceipt: true });
  saveReceiptTemplate(localStorage, baseUrl, saved);
  const print = vi.spyOn(window, 'print').mockImplementation(() => {});
  vi.mocked(printSalePage).mockResolvedValue();
  await paidCash();
  await waitFor(() => expect(printSalePage).toHaveBeenCalledTimes(1));
  await chooseTemplate(picked);
  expect(screen.getByTestId('receipt-thermal-frame').getAttribute('srcdoc')).not.toContain(`width: ${width}`);
  vi.mocked(printSalePage).mockClear();
  const done = screen.getByTestId('paid-new-sale');
  expect(done.textContent).toBe(PRINT_AND_NEW_SALE_LABEL);
  // The button is off until the automatic print settles, which is after print() was called; a tap before that does nothing.
  await waitFor(() => expect(screen.getByTestId('paid-new-sale').getAttribute('aria-disabled')).not.toBe('true'));
  await act(async () => { fireEvent.click(done); });
  add();
  add();
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  tender('cash', '48.00');
  const secondPage = (await screen.findByTestId('receipt-thermal-frame')).getAttribute('srcdoc');
  expect(secondPage).toContain('Shirt');
  expect(secondPage).toContain(`width: ${width}`);
  await waitFor(() => expect(printSalePage).toHaveBeenCalledTimes(1));
  expect(printSalePage).toHaveBeenCalledWith(secondPage);
  expect(print).not.toHaveBeenCalled();
}, 15000);

it('holds Print during a thermal auto-print and clears its failure when the template changes', async () => {
  const { baseUrl } = useSession().session!;
  savePrintingSettings(localStorage, baseUrl, { autoPrintReceipt: true });
  saveReceiptTemplate(localStorage, baseUrl, 'thermal-80mm');
  let fail!: (error: Error) => void;
  vi.mocked(printSalePage).mockReturnValueOnce(new Promise<void>((_resolve, reject) => { fail = reject; }));
  await paidCash();
  expect(screen.getByTestId('paid-new-sale').textContent).toBe(PRINT_AND_NEW_SALE_LABEL);
  await waitFor(() => expect(printButton().getAttribute('aria-disabled')).toBe('true'));
  await act(async () => { fail(new Error('no dialog')); });
  expect(screen.getByTestId('paid-print-status').textContent).toBe("Couldn't print. Try again.");
  expect(printButton().getAttribute('aria-disabled')).not.toBe('true');
  await chooseTemplate('thermal-58mm');
  expect(screen.queryByTestId('paid-print-status')).toBeNull();
  await chooseTemplate('thermal-80mm');
  expect(screen.queryByTestId('paid-print-status')).toBeNull();
}, 15000);

it('prints the window once from Print receipt on the Standard template', async () => {
  const print = vi.spyOn(window, 'print').mockImplementation(() => {});
  await paidCash();
  print.mockClear();
  await act(async () => { fireEvent.click(printButton()); });
  expect(print).toHaveBeenCalledTimes(1);
  expect(printSalePage).not.toHaveBeenCalled();
}, 15000);

it('prints the 80mm page the frame shows through the print queue, not the window', async () => {
  const print = vi.spyOn(window, 'print').mockImplementation(() => {});
  vi.mocked(printSalePage).mockResolvedValue();
  await paidCash();
  await chooseTemplate('thermal-80mm');
  const srcdoc = screen.getByTestId('receipt-thermal-frame').getAttribute('srcdoc');
  expect(srcdoc).toContain('Shirt');
  print.mockClear();
  await act(async () => { fireEvent.click(printButton()); });
  expect(printSalePage).toHaveBeenCalledTimes(1);
  expect(printSalePage).toHaveBeenCalledWith(srcdoc);
  expect(print).not.toHaveBeenCalled();
}, 15000);

it("clears a failed thermal print's message when the template changes", async () => {
  vi.spyOn(window, 'print').mockImplementation(() => {});
  vi.mocked(printSalePage).mockRejectedValue(new Error('no dialog'));
  await paidCash();
  await chooseTemplate('thermal-80mm');
  await act(async () => { fireEvent.click(printButton()); });
  expect(screen.getByTestId('paid-print-status').textContent).toBe("Couldn't print. Try again.");
  await chooseTemplate('standard');
  expect(screen.queryByTestId('paid-print-status')).toBeNull();
}, 15000);

it('does not hold Print on the new template while a thermal print is still pending', async () => {
  vi.spyOn(window, 'print').mockImplementation(() => {});
  vi.mocked(printSalePage).mockReturnValue(new Promise<void>(() => {}));
  await paidCash();
  await chooseTemplate('thermal-80mm');
  await act(async () => { fireEvent.click(printButton()); });
  expect(printButton().getAttribute('aria-disabled')).toBe('true');
  await chooseTemplate('thermal-58mm');
  expect(printButton().getAttribute('aria-disabled')).not.toBe('true');
  await chooseTemplate('standard');
  expect(printButton().getAttribute('aria-disabled')).not.toBe('true');
}, 15000);

// as7, v2's Pay by item (split-payments #by-item): with Split on, the bill beside the pane picks this payment's units;
// TallyUI owns the steppers and every figure, so each leg is checked against what its Take button showed.
const summary = () => within(screen.getByTestId('tender-order-summary'));
const pickOne = (name: string) => fireEvent.click(summary().getByRole('button', { name: `One more ${name}` }));
const pickUnits = (name: string) => screen.getByTestId(summary().getByRole('button', { name: `One more ${name}` })
  .dataset.testid!.replace(/-plus$/, '-units')).textContent;
const steppers = () => screen.queryAllByTestId(/-pick-plus$/);
/** Takes the leg and returns the figure TallyUI's Take button showed for it. */
function takeShown() {
  const shown = screen.getByTestId('tender-take').textContent!.match(/€\d+\.\d{2}/)![0];
  take();
  return shown;
}
/** Adds a €10.00 Hat (€8.00 + 25%) to the catalogue beside the Shirt. */
function stockHat() {
  const replicated = vi.mocked(useReplicatedProducts).getMockImplementation()!(...([] as unknown as Parameters<typeof useReplicatedProducts>));
  vi.mocked(useReplicatedProducts).mockReturnValue({ ...replicated, products: [...replicated.products, { id: 'hat', title: 'Hat',
    status: 'published', variants: [{ id: 'red', title: 'Red', sku: 'RED', prices: [{ amount: 8, currency_code: 'eur' }] }] }] });
}
/** Shirt and the other items, checked out, then Split pressed. */
async function startPick(...others: ('Hat' | 'Shirt')[]) {
  stockHat();
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  await screen.findByTestId('product-tile-Shirt');
  add();
  for (const name of others) fireEvent.click(screen.getByTestId(`product-tile-${name}`));
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  expect(steppers()).toHaveLength(0);
  fireEvent.click(screen.getByTestId('tender-split-chip'));
}
async function takeHatByCard() {
  await startPick('Hat');
  expect(tenderBalance()).toBe('€34.00');
  pickMethod('external');
  pickOne('Hat');
  const shown = takeShown();
  expect(shown).toBe('€10.00');
  return shown;
}

it('takes a picked whole line by card at the figure its Take button showed (as7 row 1)', async () => {
  const shown = await takeHatByCard();
  expect(tenderLegRows().map((row) => within(row).getByText(/^€/).textContent)).toEqual([shown]);
  expect(tenderBalance()).toBe('€24.00');
}, 15000);

it('takes 1 of 2 picked units in cash above its money and shows the change (as7 row 2)', async () => {
  await startPick('Shirt');
  expect(pickUnits('Shirt')).toBe('0 of 2');
  pickOne('Shirt');
  expect(pickUnits('Shirt')).toBe('1 of 2');
  keyIn('30.00');
  // Before the take, TU 6.19's pane writes a picked cash leg's change in its entry hint (tender-change is the order's, after).
  expect(screen.getByTestId('tender-entry-hint').textContent).toBe('Change €6.00');
  const shown = takeShown();
  expect(shown).toBe('€24.00');
  expect(screen.getByTestId(`${tenderLegRows()[0].dataset.testid}-note`).textContent).toBe('1 Shirt');
  expect(tenderLegRows().map((row) => within(row).getByText(/^€/).textContent)).toEqual([shown]);
  expect(tenderBalance()).toBe('€24.00');
}, 15000);

it('lists the picked items in sale order under the payment', async () => {
  await startPick('Shirt', 'Hat');
  pickMethod('cash');
  pickOne('Hat');
  pickOne('Shirt');
  take();
  expect(screen.getByTestId(`${tenderLegRows()[0].dataset.testid}-note`).textContent).toBe('1 Shirt, 1 Hat');
}, 15000);

it('keeps Recorded offline alongside the picked items', async () => {
  const replicated = vi.mocked(useReplicatedProducts).getMockImplementation()!(...([] as unknown as Parameters<typeof useReplicatedProducts>));
  vi.mocked(useReplicatedProducts).mockReturnValue({ ...replicated, state: 'offline' });
  await startPick('Hat');
  pickMethod('cash');
  pickOne('Hat');
  await act(async () => { take(); });
  await confirmOfflineTake();
  await waitFor(() => expect(tenderLegRows()).toHaveLength(1));
  expect(screen.getByTestId(`${tenderLegRows()[0].dataset.testid}-note`).textContent).toBe('1 Hat · Recorded offline');
}, 15000);

it('completes a picked leg and the rest, recording both legs in order at the order total (as7 row 3)', async () => {
  await takeHatByCard();
  pickMethod('cash');
  const rest = takeShown();
  expect(rest).toBe('€24.00');
  const { payload } = await complete();
  expect(payload.totalMinor).toBe(3400);
  expect(payload.payments).toEqual([
    expect.objectContaining({ method: 'external', amountMinor: 1000 }),
    expect.objectContaining({ method: 'cash', amountMinor: 2400 }),
  ]);
  expect(payload.payments.reduce((sum, leg) => sum + leg.amountMinor, 0)).toBe(payload.totalMinor);
}, 15000);

it('voiding a picked leg returns its balance and its units to unpaid (as7 row 4)', async () => {
  await startPick('Shirt');
  pickMethod('external');
  pickOne('Shirt');
  expect(takeShown()).toBe('€24.00');
  expect(tenderBalance()).toBe('€24.00');
  // A take closes Split and clears the picks (TU 6.19 tenderReducer "tender-started"); Split again shows what is left.
  expect(steppers()).toHaveLength(0);
  fireEvent.click(screen.getByTestId('tender-split-chip'));
  expect(pickUnits('Shirt')).toBe('0 of 1');
  fireEvent.click(screen.getByTestId(/^tender-leg-.*-void$/));
  confirmVoid();
  expect(tenderBalance()).toBe('€48.00');
  expect(screen.getByTestId(`${tenderLegRows()[0].dataset.testid}-note`).textContent).toBe('1 Shirt');
  // The void changes the payments, so the pane's "tender-recorded" closes Split again while nothing is picked.
  expect(steppers()).toHaveLength(0);
  fireEvent.click(screen.getByTestId('tender-split-chip'));
  expect(pickUnits('Shirt')).toBe('0 of 2');
}, 15000);

it('shows no pick stepper on a phone, even with Split on (as7 row 5)', async () => {
  setWindowWidth(390);
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  await screen.findByTestId('product-tile-Shirt');
  add();
  add();
  fireEvent.click(screen.getByRole('tab', { name: /^Cart, / }));
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  fireEvent.click(screen.getByTestId('tender-split-chip'));
  expect(screen.getByTestId('tender-pane')).toBeTruthy();
  expect(steppers()).toHaveLength(0);
}, 15000);

it('without Split, the bill shows no stepper and a full card take completes as before (as7 row 6)', async () => {
  await startSplit();
  expect(steppers()).toHaveLength(0);
  tender('card', '24.00');
  expect(steppers()).toHaveLength(0);
  const { payload } = await complete();
  expect(payload.payments).toEqual([expect.objectContaining({ method: 'external', amountMinor: 2400 })]);
}, 15000);

// Phone Pay by item: TallyUI 6.21.0's pane offers Pick items while Split is open with no plan, and swaps its chips and
// keypad for the app's pickList (a Cart on useTender's picker). TallyUI owns every figure; each leg is checked against
// what its Take button showed and what the stored order carries.
const pickToggle = () => screen.queryByTestId('tender-pick-items');
const pickList = () => within(screen.getByTestId('tender-pick-list'));
const phonePickOne = (name: string) => fireEvent.click(pickList().getByRole('button', { name: `One more ${name}` }));
const phonePickUnits = (name: string) => screen.getByTestId(pickList().getByRole('button', { name: `One more ${name}` })
  .dataset.testid!.replace(/-plus$/, '-units')).textContent;
/** At phone width: a Shirt and, when named, a €10.00 Hat or a second Shirt, checked out from the Cart tab; Split not pressed. */
async function startPhone(second?: 'Hat' | 'Shirt') {
  setWindowWidth(390);
  if (second === 'Hat') stockHat();
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  await screen.findByTestId('product-tile-Shirt');
  add();
  if (second) fireEvent.click(screen.getByTestId(`product-tile-${second}`));
  fireEvent.click(screen.getByRole('tab', { name: /^Cart, / }));
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
}
/** Split, then Pick items. */
function openPickList() {
  fireEvent.click(screen.getByTestId('tender-split-chip'));
  fireEvent.click(screen.getByTestId('tender-pick-items'));
}
async function phoneHatByCard() {
  await startPhone('Hat');
  expect(tenderBalance()).toBe('€34.00');
  pickMethod('external');
  openPickList();
  phonePickOne('Hat');
  const shown = takeShown();
  expect(shown).toBe('€10.00');
  return shown;
}

it('phone: with Split open, Pick items swaps the chips and keypad for the pick list (phone row 1)', async () => {
  await startPhone('Shirt');
  pickMethod('cash');
  fireEvent.click(screen.getByTestId('tender-split-chip'));
  expect(pickToggle()!.textContent).toBe('Pick items');
  expect(screen.getByTestId('tender-quick')).toBeTruthy();
  expect(screen.getByTestId('tender-keypad')).toBeTruthy();
  fireEvent.click(pickToggle()!);
  expect(pickToggle()!.textContent).toBe('Back to keypad');
  expect(phonePickUnits('Shirt')).toBe('0 of 2');
  expect(steppers()).toHaveLength(1);
  expect(screen.queryByTestId('tender-quick')).toBeNull();
  expect(screen.queryByTestId('tender-keypad')).toBeNull();
}, 15000);

it("phone: writes the pick list title's time as a German device does", async () => {
  deviceLanguage('de-DE');
  await startPhone();
  pickMethod('cash');
  openPickList();
  expect(pickList().getByTestId('cart-checkout-title').textContent).toMatch(/ · Today · \d{2}:\d{2}$/);
}, 15000);

it('phone: takes a picked whole line by card at the figure its Take button showed (phone row 2)', async () => {
  const shown = await phoneHatByCard();
  expect(tenderLegRows().map((row) => within(row).getByText(/^€/).textContent)).toEqual([shown]);
  expect(tenderBalance()).toBe('€24.00');
}, 15000);

it('phone: takes 1 of 2 picked units in cash above its money and shows the change (phone row 3)', async () => {
  await startPhone('Shirt');
  pickMethod('cash');
  openPickList();
  phonePickOne('Shirt');
  expect(phonePickUnits('Shirt')).toBe('1 of 2');
  // The picks stay in the shared reducer when the pane goes back to its keypad, where the cashier types what was handed over.
  fireEvent.click(pickToggle()!);
  keyIn('30.00');
  expect(screen.getByTestId('tender-entry-hint').textContent).toBe('Change €6.00');
  const shown = takeShown();
  expect(shown).toBe('€24.00');
  expect(screen.getByTestId(`${tenderLegRows()[0].dataset.testid}-note`).textContent).toBe('1 Shirt');
  expect(tenderLegRows().map((row) => within(row).getByText(/^€/).textContent)).toEqual([shown]);
  expect(tenderBalance()).toBe('€24.00');
}, 15000);

it('phone: a picked leg and the rest complete the sale, both legs stored in order at the order total (phone row 4)', async () => {
  await phoneHatByCard();
  pickMethod('cash');
  const rest = takeShown();
  expect(rest).toBe('€24.00');
  const { payload } = await complete();
  expect(payload.totalMinor).toBe(3400);
  expect(payload.payments).toEqual([
    expect.objectContaining({ method: 'external', amountMinor: 1000 }),
    expect.objectContaining({ method: 'cash', amountMinor: 2400 }),
  ]);
  expect(payload.payments.reduce((sum, leg) => sum + leg.amountMinor, 0)).toBe(payload.totalMinor);
}, 15000);

it('phone: Back to keypad returns the chips and keypad, and a keypad amount takes as before (phone row 5)', async () => {
  await startPhone();
  pickMethod('cash');
  openPickList();
  expect(screen.queryByTestId('tender-keypad')).toBeNull();
  fireEvent.click(pickToggle()!);
  expect(pickToggle()!.textContent).toBe('Pick items');
  expect(screen.getByTestId('tender-quick')).toBeTruthy();
  expect(screen.queryByTestId('tender-pick-list')).toBeNull();
  pickMethod('external');
  keyIn('10.00');
  expect(takeShown()).toBe('€10.00');
  expect(tenderLegRows().map((row) => within(row).getByText(/^€/).textContent)).toEqual(['€10.00']);
  expect(tenderBalance()).toBe('€14.00');
}, 15000);

it.each(['before Split', 'an even plan', 'percent entry'] as const)('phone: no Pick items with %s (phone row 6)', async (when) => {
  await startPhone('Shirt');
  expect(pickToggle()).toBeNull();
  if (when === 'before Split') return;
  fireEvent.click(screen.getByTestId('tender-split-chip'));
  expect(pickToggle()).toBeTruthy();
  fireEvent.click(screen.getByTestId(when === 'an even plan' ? 'tender-split-even-2' : 'tender-percent'));
  expect(pickToggle()).toBeNull();
  expect(screen.getByTestId('tender-keypad')).toBeTruthy();
}, 15000);

it.each([768, 1280])('at %ipx there is no Pick items toggle, and the bill beside the pane keeps the steppers (phone row 7)', async (width) => {
  setWindowWidth(width);
  await startPick('Hat');
  expect(pickToggle()).toBeNull();
  expect(screen.queryByTestId('tender-pick-list')).toBeNull();
  pickMethod('external');
  pickOne('Hat');
  expect(pickUnits('Hat')).toBe('1 of 1');
  expect(takeShown()).toBe('€10.00');
  expect(tenderBalance()).toBe('€24.00');
}, 15000);
