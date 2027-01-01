// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { formatMoney } from '@tallyui/core';
import { createOrderBuilder, META_INVALID, type useSale } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
import { CartNoteSheet } from '../components/cart-note';
import { openOrderStore } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { sessionFixture } from './session-fixture';
import { fetchStoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { setWindowWidth } from './window-width';

const { observed } = vi.hoisted(() => ({ observed: { sale: null as ReturnType<typeof useSale> | null } }));
vi.mock('../lib/pos-connector', async (original) => (await import('./pos-connector-mock')).mockPosConnector(original));
// Observe the real hook's state, so a test can read the sale's note.
vi.mock('@tallyui/pos', async (original) => {
  const actual = await original<typeof import('@tallyui/pos')>();
  return { ...actual, useSale: (...args: Parameters<typeof actual.useSale>) => {
    const sale = actual.useSale(...args); observed.sale = sale; return sale;
  } };
});
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, router: { setParams: vi.fn() }, Stack: { Screen: () => null } }));
vi.mock('expo-linking', () => ({ openURL: vi.fn().mockResolvedValue(true) }));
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
beforeEach(async () => {
  setWindowWidth(1280);
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } });
  const session = { baseUrl: `https://note-${crypto.randomUUID()}.test`, email: 'admin@store.test', token: 'jwt',
    capabilities: { orderCreate: 7, taxRounding: { granularity: 'per_order' as const, mode: 'half_away_from_zero' as const } } };
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
  capabilities.mockResolvedValue(session.capabilities);
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  vi.mocked(fetchStoreSettings).mockResolvedValue({ storeName: 'Test shop', currency: 'EUR',
    location: { id: 'loc', name: 'Main', countryCode: 'dk' } });
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
    variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] }],
    state: 'synced', error: null, lastSyncedAt: null, stockOverlay: undefined, lastStockCheckAt: null,
    reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
  store = await openOrderStore(session.baseUrl);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, record: vi.fn(), state: { pending: 0, sending: false },
    recent: [], savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn() });
});
afterEach(async () => {
  cleanup(); await store.close(); vi.unstubAllGlobals(); vi.resetAllMocks(); observed.sale = null;
});

const field = () => screen.getByTestId('cart-note-field') as HTMLTextAreaElement;
const side = () => screen.getByTestId('cart-note-sheet').getAttribute('data-side');
async function mount({ shirt = true } = {}) {
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  await screen.findByTestId('product-tile-Shirt');
  if (shirt) fireEvent.click(screen.getByTestId('product-tile-Shirt'));
}
/** v2's ⋮ beside Checkout, then its Order details item, opens the note sheet. */
function openOrderDetails() {
  const footer = within(screen.getByTestId('cart-footer'));
  fireEvent.click(footer.getByRole('button', { name: 'More actions' }));
  fireEvent.click(within(footer.getByTestId('cart-foot-menu')).getByRole('menuitem', { name: 'Order details' }));
}
/** Order details opens the sheet; the note is typed and Close closes it. */
function addNote(note: string) {
  openOrderDetails();
  expect(screen.getByTestId('cart-note-sheet')).toBeTruthy();
  fireEvent.change(field(), { target: { value: note } });
  fireEvent.click(screen.getByTestId('cart-note-close'));
}
const rowText = () => screen.getByTestId('cart-note-row').textContent;

async function openCustomFields(orderCreate = 12, phone = false) {
  const context = vi.mocked(useSession).getMockImplementation()!();
  const session = { ...context.session!, capabilities: { ...context.session!.capabilities, orderCreate } };
  vi.mocked(useSession).mockReturnValue({ ...context, session });
  capabilities.mockResolvedValue(session.capabilities);
  await mount();
  if (phone) fireEvent.click(screen.getByRole('tab', { name: /^Cart, / }));
  openOrderDetails();
}

function typeField(key: string, value: string) {
  fireEvent.click(screen.getByTestId('order-custom-field-add'));
  fireEvent.change(screen.getByTestId('order-custom-field-new-key'), { target: { value: key } });
  fireEvent.change(screen.getByTestId('order-custom-field-new-value'), { target: { value } });
}

function addField(key: string, value: string) {
  typeField(key, value);
  fireEvent.click(screen.getByTestId('order-custom-field-new-save'));
}

it.each(['key', 'value'])('Enter in the new field %s adds the field', async (box) => {
  await openCustomFields();
  typeField('table_number', '12');
  fireEvent.keyDown(screen.getByTestId(`order-custom-field-new-${box}`), { key: 'Enter' });
  expect(observed.sale!.order.meta).toEqual([{ key: 'table_number', value: '12' }]);
  expect(screen.queryByTestId('order-custom-field-new')).toBeNull();
  expect(screen.getByTestId('cart-note-sheet')).toBeTruthy();
});

it('Enter keeps an unnamed draft and Close discards it', async () => {
  await openCustomFields();
  typeField('  ', '12');
  fireEvent.keyDown(screen.getByLabelText('New field key'), { key: 'Enter' });
  expect((screen.getByLabelText('New field key') as HTMLInputElement).value).toBe('  ');
  expect((screen.getByLabelText('New field value') as HTMLInputElement).value).toBe('12');
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByTestId('cart-note-close'));
  expect(screen.queryByTestId('cart-note-sheet')).toBeNull();
  expect(observed.sale!.order.meta ?? []).toEqual([]);
});

it.each([
  ['✕', () => fireEvent.click(screen.getByTestId('cart-note-x'))],
  ['Close', () => fireEvent.click(screen.getByTestId('cart-note-close'))],
  ['Escape', () => fireEvent.keyDown(screen.getByLabelText('New field value'), { key: 'Escape' })],
  ['the overlay', () => fireEvent.click(screen.getByTestId('cart-note-sheet').previousElementSibling!.firstElementChild!)],
] as const)('closing with %s adds a named draft to the sale', async (_, close) => {
  await openCustomFields();
  typeField(' table_number ', '12');
  close();
  expect(screen.queryByTestId('cart-note-sheet')).toBeNull();
  expect(observed.sale!.order.meta).toEqual([{ key: 'table_number', value: '12' }]);
});

it.each([
  ['table_number', 'cart-order-tab-json', 'This sale already has a custom field named "table_number".'],
  ['_secret', 'cart-order-tab-json', META_INVALID],
  ['_secret', 'cart-note-print', META_INVALID],
])('closing with refused key %s from %s reveals the draft and reason', async (key, view, reason) => {
  await openCustomFields();
  addField('table_number', '12');
  typeField(key, '14');
  fireEvent.click(screen.getByTestId(view));
  expect(screen.queryByLabelText('New field key')).toBeNull();
  fireEvent.click(screen.getByTestId('cart-note-close'));
  expect(screen.getByTestId('cart-order-tab-form').getAttribute('aria-selected')).toBe('true');
  expect((screen.getByLabelText('New field key') as HTMLInputElement).value).toBe(key);
  expect((screen.getByLabelText('New field value') as HTMLInputElement).value).toBe('14');
  expect(within(screen.getByTestId('order-custom-fields')).getByRole('alert').textContent).toBe(reason);
  expect(observed.sale!.order.meta).toEqual([{ key: 'table_number', value: '12' }]);
});

it.each([['editable', 1], ['read-only', 0], ['missing', 0]] as const)(
  'closing with a draft when custom fields are %s calls onSet %i times', (mode, count) => {
    const order = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } }).getSnapshot();
    const onSet = vi.fn(() => true);
    const onOpenChange = vi.fn();
    const sheet = (fields: typeof mode) => <><CartNoteSheet open onOpenChange={onOpenChange} value="" onChangeText={vi.fn()} cartSide="right" phone order={order}
      store={{ name: 'Test shop' }} cashier="Ann" registerId="register-1"
      customFields={fields === 'missing' ? undefined : { entries: [], readOnly: fields === 'read-only', onSet }} /><PortalHost /></>;
    const { rerender } = render(sheet('editable'));
    typeField('table_number', '12');
    rerender(sheet(mode));
    fireEvent.click(screen.getByTestId('cart-note-close'));
    expect(onSet).toHaveBeenCalledTimes(count);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  },
);

it('custom fields: shown only when the store takes order.create 12', async () => {
  await openCustomFields(11);
  expect(within(screen.getByTestId('cart-note-sheet')).queryByTestId('order-custom-fields')).toBeNull();
  cleanup();
  await openCustomFields(12);
  expect(within(screen.getByTestId('order-custom-fields')).getByRole('button', { name: 'Add custom field' })).toBeTruthy();
});

it("custom fields: add, edit and remove set the sale's meta", async () => {
  await openCustomFields();
  addField('table_number', '12');
  const row = screen.getByTestId('order-custom-field-row-0');
  expect(row.getAttribute('data-layout')).toBe('columns');
  expect(screen.getByTestId('order-custom-field-key-0').parentElement).toBe(row);
  expect(screen.getByTestId('order-custom-field-value-0').parentElement?.parentElement).toBe(row);
  expect(screen.getByTestId('order-custom-field-remove-0').parentElement).toBe(row);
  expect(screen.getByTestId('order-custom-field-key-0').textContent).toBe('table_number');
  expect(observed.sale!.order.meta).toEqual([{ key: 'table_number', value: '12' }]);
  fireEvent.change(screen.getByTestId('order-custom-field-value-0'), { target: { value: '14' } });
  expect(observed.sale!.order.meta).toEqual([{ key: 'table_number', value: '14' }]);
  fireEvent.click(screen.getByTestId('order-custom-field-remove-0'));
  expect(observed.sale!.order.meta ?? []).toEqual([]);
  expect(screen.queryByTestId('order-custom-field-key-0')).toBeNull();
});

it('on a phone, Remove follows the custom field key and value on its own line', async () => {
  setWindowWidth(390, 844);
  await openCustomFields(12, true);
  addField('table_number', '12');
  const row = screen.getByTestId('order-custom-field-row-0');
  const pair = screen.getByTestId('order-custom-field-key-0').parentElement!;
  const value = screen.getByTestId('order-custom-field-value-0');
  const remove = screen.getByTestId('order-custom-field-remove-0');
  expect(row.getAttribute('data-layout')).toBe('stacked');
  expect(row.firstElementChild).toBe(pair);
  expect(value.parentElement?.parentElement).toBe(pair);
  expect(pair.nextElementSibling).toBe(remove);
  fireEvent.change(value, { target: { value: '14' } });
  expect(observed.sale!.order.meta).toEqual([{ key: 'table_number', value: '14' }]);
  fireEvent.click(remove);
  expect(observed.sale!.order.meta ?? []).toEqual([]);
  expect(screen.queryByTestId('order-custom-field-row-0')).toBeNull();
});

it('on a phone, a read-only custom field has no Remove button', () => {
  setWindowWidth(390, 844);
  const order = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } }).getSnapshot();
  render(<><CartNoteSheet open onOpenChange={vi.fn()} value="" onChangeText={vi.fn()} cartSide="right" phone order={order}
    store={{ name: 'Test shop' }} cashier="Ann" registerId="register-1"
    customFields={{ entries: [{ key: 'table_number', value: '12' }, { key: '_internal', value: 'x' }], readOnly: true, onSet: vi.fn() }} /><PortalHost /></>);
  expect(screen.getByTestId('order-custom-field-key-0').textContent).toBe('table_number');
  expect(screen.queryByTestId('order-custom-field-remove-0')).toBeNull();
  // A key that starts with "_" is not for the cashier.
  expect(screen.queryByTestId('order-custom-field-row-1')).toBeNull();
});

it('custom fields: a duplicate key is refused in the draft', async () => {
  await openCustomFields();
  addField('table_number', '12');
  addField('table_number', '14');
  expect(screen.getByTestId('order-custom-field-new-error').textContent).toBe('This sale already has a custom field named "table_number".');
  expect(observed.sale!.order.meta).toEqual([{ key: 'table_number', value: '12' }]);
});

it("custom fields: a refused key shows TallyUI's reason", async () => {
  await openCustomFields();
  addField('_secret', '12');
  expect(screen.getByTestId('order-custom-fields-error').textContent).toBe(META_INVALID);
  fireEvent.click(screen.getByTestId('order-custom-field-new-cancel'));
  expect(screen.queryByTestId('order-custom-fields-error')).toBeNull();
  expect(observed.sale!.order.meta ?? []).toEqual([]);
});

it('the cart has no "Add order note" link; the ⋮ beside Checkout holds Order details, then Void', async () => {
  await mount();
  expect(screen.queryByText('Add order note')).toBeNull();
  expect(screen.queryByTestId('cart-note-add')).toBeNull();
  const footer = within(screen.getByTestId('cart-footer'));
  fireEvent.click(footer.getByRole('button', { name: 'More actions' }));
  expect(within(footer.getByTestId('cart-foot-menu')).getAllByRole('menuitem').map((item) => item.textContent))
    .toEqual(['Order details', 'Void']);
});

it('Order details in the ⋮ menu opens the note sheet, and Close shows the note as its own row', async () => {
  await mount();
  expect(screen.queryByTestId('cart-note-row')).toBeNull();
  openOrderDetails();
  expect(screen.getByTestId('cart-note-sheet')).toBeTruthy();
  fireEvent.change(field(), { target: { value: 'Gift wrap, please' } });
  fireEvent.click(screen.getByTestId('cart-note-close'));
  expect(screen.queryByTestId('cart-note-sheet')).toBeNull();
  expect(screen.getByTestId('cart-note-row')).toBeTruthy();
  expect(rowText()).toBe('Gift wrap, please');
  expect(observed.sale!.order.note).toBe('Gift wrap, please'); // the note order.create sends
});

it('shows exactly one note row, in the cart footer before Checkout', async () => {
  await mount(); addNote('Gift wrap, please');
  expect(screen.getAllByTestId('cart-note-row')).toHaveLength(1);
  const footer = within(screen.getByTestId('cart-footer'));
  const row = footer.getByTestId('cart-note-row');
  const checkout = footer.getByTestId('cart-checkout');
  expect(checkout.closest('[data-testid="cart-footer"] > *')?.contains(row)).toBe(true);
  expect(row.compareDocumentPosition(checkout) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("the sheet is v2's Order details: title, ✕, Form | JSON tabs, the note field and a one-row footer with Void first, over the products", async () => {
  await mount();
  openOrderDetails();
  expect(within(screen.getByTestId('cart-note-sheet')).getByText('Order details')).toBeTruthy();
  expect(screen.getByTestId('cart-note-x')).toBeTruthy();
  expect(screen.getByTestId('cart-note-field')).toBeTruthy();
  expect(within(screen.getByTestId('cart-note-footer')).getByTestId('cart-note-close')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
  expect(side()).toBe('left');
  // v2's Form | JSON tabs, and its one-row footer: Void first, then Close and Print.
  expect(screen.getByTestId('cart-order-tab-form')).toBeTruthy();
  expect(screen.getByTestId('cart-order-tab-json')).toBeTruthy();
  const footer = screen.getByTestId('cart-note-footer');
  expect(within(footer).getAllByRole('button').map((button) => button.textContent)).toEqual(['Void', 'Close', 'Print']);
  expect(footer.getAttribute('data-layout')).toBe('row');
  // An empty cart has no ⋮, but its note row opens the sheet, and there is nothing to void.
  fireEvent.change(field(), { target: { value: 'Gift wrap, please' } });
  fireEvent.click(screen.getByTestId('cart-note-close'));
  fireEvent.click(screen.getByRole('button', { name: 'Edit quantity of Shirt' }));
  fireEvent.click(screen.getByTestId('quantity-popover-remove'));
  fireEvent.click(screen.getByTestId('cart-note-row'));
  expect(screen.getByTestId('cart-note-close')).toBeTruthy();
  expect(screen.queryByTestId('cart-note-void')).toBeNull();
});

it('on a phone, the footer and note field stay stacked', async () => {
  setWindowWidth(360, 780);
  await mount();
  fireEvent.click(screen.getByRole('tab', { name: /^Cart, / }));
  openOrderDetails();
  const footer = screen.getByTestId('cart-note-footer');
  expect(footer.getAttribute('data-layout')).toBe('stacked');
  expect(within(footer).getAllByRole('button').map((button) => button.textContent)).toEqual(['Print', 'Close', 'Void']);
  expect(screen.getByTestId('order-form-note-row').getAttribute('data-layout')).toBe('stacked');
  fireEvent.click(screen.getByTestId('cart-note-print'));
  expect(screen.queryByTestId('cart-note-void')).toBeNull();
  expect(within(footer).getByTestId('cart-note-close')).toBeTruthy();
  fireEvent.click(within(screen.getByTestId('cart-note-receipt-view')).getByRole('button', { name: 'Back' }));
  expect(screen.getByTestId('cart-note-void')).toBeTruthy();
});

it('on a tablet, the form has label columns, a compact Custom field button and a footer row', async () => {
  setWindowWidth(800, 1000);
  await openCustomFields();
  const note = screen.getByTestId('order-form-note-row');
  expect(note.getAttribute('data-layout')).toBe('columns');
  expect(within(note).getByText('Note')).toBeTruthy();
  expect(within(note).getByTestId('cart-note-field')).toBeTruthy();
  const fields = screen.getByTestId('order-form-custom-fields-row');
  expect(fields.getAttribute('data-layout')).toBe('columns');
  const add = within(fields).getByTestId('order-custom-field-add');
  expect(add.textContent).toBe('Custom field');
  expect(within(fields).getByRole('button', { name: 'Add custom field' })).toBe(add);
  expect(screen.getByTestId('cart-note-footer').getAttribute('data-layout')).toBe('row');
});

it('the JSON tab shows the open sale as JSON, read-only', async () => {
  await mount();
  openOrderDetails();
  fireEvent.change(field(), { target: { value: 'table 12' } });
  fireEvent.click(screen.getByTestId('cart-order-tab-json'));
  expect(within(screen.getByTestId('cart-note-sheet')).getByRole('heading', { name: 'Order details' })).toBeTruthy();
  expect(screen.queryByTestId('cart-receipt-not-paid')).toBeNull();
  expect(screen.getByTestId('cart-order-json-toggle-root')).toBeTruthy();
  fireEvent.click(screen.getByTestId('cart-order-json-mode'));
  const sale = JSON.parse(screen.getByTestId('cart-order-json-raw').textContent!);
  expect(sale.note).toBe('table 12');
  expect(sale.lineItems).toHaveLength(1);
  expect(screen.queryByTestId('cart-note-field')).toBeNull();
});

it("Print shows the sale's draft receipt, and Back returns to Form with the note", async () => {
  vi.stubGlobal('print', vi.fn());
  vi.mocked(useRegister).mockReturnValue({ ...openRegisterFixture(), registerName: 'Front till' });
  await mount();
  openOrderDetails();
  fireEvent.change(field(), { target: { value: 'table 12' } });
  fireEvent.click(screen.getByTestId('cart-note-print'));
  const receipt = screen.getByTestId('cart-note-receipt-view');
  const sheet = within(screen.getByTestId('cart-note-sheet'));
  expect(sheet.getByRole('heading', { name: 'Receipt' })).toBeTruthy();
  expect(sheet.queryByTestId('cart-note-void')).toBeNull();
  expect(within(sheet.getByTestId('cart-note-footer')).getByTestId('cart-note-close')).toBeTruthy();
  const warning = sheet.getByTestId('cart-receipt-not-paid');
  expect(warning.textContent).toBe(`Not paid · ${formatMoney({ amount: 1500, currency: 'EUR' })} due`);
  expect(receipt.contains(warning)).toBe(false);
  expect(receipt.textContent).toContain('(draft)');
  expect(receipt.textContent).toContain('Shirt');
  expect(within(receipt).getByTestId('receipt-register').textContent).toBe('Register: Front till');
  expect(sheet.queryByTestId('cart-note-print')).toBeNull();
  fireEvent.click(within(receipt).getByRole('button', { name: 'Back' }));
  expect(sheet.getByRole('heading', { name: 'Order details' })).toBeTruthy();
  expect(sheet.getByTestId('cart-note-void')).toBeTruthy();
  expect(sheet.queryByTestId('cart-receipt-not-paid')).toBeNull();
  expect(screen.queryByTestId('cart-note-receipt-view')).toBeNull();
  expect(field()).toBeTruthy();
  expect(field().value).toBe('table 12');
  fireEvent.click(screen.getByTestId('cart-note-print'));
  fireEvent.click(screen.getByTestId('cart-note-close'));
  openOrderDetails();
  expect(screen.queryByTestId('cart-note-receipt-view')).toBeNull();
  expect(screen.getByTestId('cart-order-tab-form').getAttribute('aria-selected')).toBe('true');
  expect(field()).toBeTruthy();
});

it('Print from JSON offers printer and zoom controls and keeps the amount due on Thermal 58 mm', async () => {
  vi.stubGlobal('print', vi.fn());
  await mount();
  openOrderDetails();
  fireEvent.click(screen.getByTestId('cart-order-tab-json'));
  fireEvent.click(screen.getByTestId('cart-note-print'));
  const receipt = within(screen.getByTestId('cart-note-receipt-view'));
  const due = `Not paid · ${formatMoney({ amount: 1500, currency: 'EUR' })} due`;
  expect(screen.getByTestId('cart-receipt-not-paid').textContent).toBe(due);
  expect(receipt.getByTestId('receipt-printer-select')).toBeTruthy();
  expect(receipt.getByTestId('receipt-zoom-control')).toBeTruthy();
  fireEvent.click(receipt.getByTestId('receipt-template-select'));
  fireEvent.click(await screen.findByTestId('receipt-template-option-thermal-58mm'));
  expect(receipt.getByTestId('receipt-thermal-frame').getAttribute('srcdoc')).toContain('width: 32ch');
  expect(receipt.getByTestId('receipt-thermal-frame').getAttribute('srcdoc')).toContain('(draft)');
  expect(screen.getByTestId('cart-receipt-not-paid').textContent).toBe(due);
  fireEvent.click(receipt.getByRole('button', { name: 'Back' }));
  expect(screen.getByTestId('cart-order-tab-form').getAttribute('aria-selected')).toBe('true');
});

it.each([450, 1200])('shows only the remaining balance on a receipt with %i cents paid', (amountMinor) => {
  vi.stubGlobal('print', vi.fn());
  const builder = createOrderBuilder({ currency: 'USD', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount: 1200, currency: 'USD' } });
  builder.addPayment({ method: 'cash', amountMinor });
  render(<><CartNoteSheet open onOpenChange={vi.fn()} value="" onChangeText={vi.fn()} cartSide="right" phone order={builder.getSnapshot()}
    store={{ name: 'Test shop' }} cashier="Ann" registerId="register-1" /><PortalHost /></>);
  fireEvent.click(screen.getByTestId('cart-note-print'));
  const sheet = within(screen.getByTestId('cart-note-sheet'));
  expect(sheet.getByRole('heading', { name: 'Receipt' })).toBeTruthy();
  const warning = sheet.queryByTestId('cart-receipt-not-paid');
  if (amountMinor === 1200) expect(warning).toBeNull();
  else expect(warning?.textContent).toBe(`Not paid · ${formatMoney({ amount: 750, currency: 'USD' })} due`);
});

it("the draft receipt reads the store's name for the tax rate", async () => {
  vi.stubGlobal('print', vi.fn());
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1', tax_country: 'dk' },
    allTaxRates: [{ id: 'txr_std', name: 'Danish VAT', rate: '25', location: { country: 'dk' } }] });
  await mount();
  openOrderDetails();
  fireEvent.click(screen.getByTestId('cart-note-print'));
  expect(within(screen.getByTestId('cart-note-receipt-view')).getByLabelText('Danish VAT 25%: €3.00')).toBeTruthy();
});

it('omits the register line from the draft receipt when the till is unbound', async () => {
  vi.stubGlobal('print', vi.fn());
  vi.mocked(useRegister).mockReturnValue({ ...openRegisterFixture(), boundRegisterId: null, registerName: null });
  await mount();
  openOrderDetails();
  fireEvent.click(screen.getByTestId('cart-note-print'));
  expect(within(screen.getByTestId('cart-note-receipt-view')).queryByTestId('receipt-register')).toBeNull();
});

it('Void in the sheet closes it and asks first', async () => {
  await openCustomFields();
  typeField('table_number', '12');
  fireEvent.click(screen.getByTestId('cart-note-void'));
  expect(screen.queryByTestId('cart-note-sheet')).toBeNull();
  expect(screen.getByTestId('cart-void-dialog')).toBeTruthy();
  expect(observed.sale!.order.meta ?? []).toEqual([]);
  fireEvent.click(screen.getByTestId('cart-void-confirm'));
  expect(observed.sale!.order.lineItems).toHaveLength(0);
});

it('✕ closes the sheet and keeps the note', async () => {
  await mount();
  openOrderDetails();
  fireEvent.change(field(), { target: { value: 'Gift wrap, please' } });
  fireEvent.click(screen.getByTestId('cart-note-x'));
  expect(screen.queryByTestId('cart-note-sheet')).toBeNull();
  expect(rowText()).toBe('Gift wrap, please');
});

it('pressing the row opens the sheet holding the note, to edit it', async () => {
  await mount(); addNote('Gift wrap, please');
  fireEvent.click(screen.getByTestId('cart-note-row'));
  expect(screen.getByTestId('cart-note-sheet')).toBeTruthy();
  expect(field().value).toBe('Gift wrap, please');
  fireEvent.change(field(), { target: { value: 'Ring the bell' } });
  fireEvent.click(screen.getByTestId('cart-note-close'));
  expect(screen.queryByTestId('cart-note-sheet')).toBeNull();
  expect(rowText()).toBe('Ring the bell');
});

it('emptying the field and Close removes the footer row, and no link comes back', async () => {
  await mount(); addNote('Gift wrap, please');
  fireEvent.click(within(screen.getByTestId('cart-footer')).getByTestId('cart-note-row'));
  fireEvent.change(field(), { target: { value: '' } });
  fireEvent.click(screen.getByTestId('cart-note-close'));
  expect(screen.queryByTestId('cart-note-sheet')).toBeNull();
  expect(screen.queryByTestId('cart-note-row')).toBeNull();
  expect(screen.queryByText('Add order note')).toBeNull();
  expect(observed.sale!.order.note ?? '').toBe('');
});

it('an empty cart shows one editable note row without a footer', async () => {
  await mount(); addNote('Gift wrap, please');
  // At quantity one the down stepper is Remove.
  fireEvent.click(screen.getByRole('button', { name: 'Edit quantity of Shirt' }));
  fireEvent.click(screen.getByTestId('quantity-popover-remove'));
  expect(screen.getByTestId('cart-empty')).toBeTruthy();
  expect(observed.sale!.order.lineItems).toHaveLength(0);
  expect(screen.queryByTestId('cart-footer')).toBeNull();
  expect(screen.getAllByTestId('cart-note-row')).toHaveLength(1);
  expect(rowText()).toBe('Gift wrap, please');
  expect(screen.queryByText('Add order note')).toBeNull();
  fireEvent.click(screen.getByTestId('cart-note-row'));
  expect(screen.getByTestId('cart-note-sheet')).toBeTruthy();
  expect(field().value).toBe('Gift wrap, please');
});

it.each([['fee', 'addFee'], ['shipping', 'addShipping']] as const)(
  'a %s-only cart shows exactly one note row, inside the footer', async (charge, addCharge) => {
    await mount(); addNote('Gift wrap, please');
    act(() => {
      expect(observed.sale![addCharge]({ name: charge, amountMinor: 100 })).toMatchObject({ id: expect.any(String) });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Edit quantity of Shirt' }));
    fireEvent.click(screen.getByTestId('quantity-popover-remove'));
    expect(observed.sale!.order.lineItems).toHaveLength(0);
    expect(screen.getAllByTestId('cart-note-row')).toHaveLength(1);
    expect(within(screen.getByTestId('cart-footer')).getByTestId('cart-note-row')).toBeTruthy();
  },
);

it('starting a tender closes the sheet, and a cancelled tender does not reopen it', async () => {
  await openCustomFields();
  fireEvent.change(field(), { target: { value: 'Gift wrap, please' } });
  fireEvent.click(screen.getByTestId('cart-note-close'));
  fireEvent.click(screen.getByTestId('cart-note-row'));
  typeField('table_number', '12');
  expect(screen.getByTestId('cart-note-sheet')).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  expect(screen.queryByTestId('cart-note-sheet')).toBeNull();
  expect(screen.getByTestId('tender-pane')).toBeTruthy();
  expect(observed.sale!.order.meta ?? []).toEqual([]);
  await act(async () => { observed.sale!.cancelTender(); });
  expect(screen.queryByTestId('tender-pane')).toBeNull();
  expect(screen.queryByTestId('cart-note-sheet')).toBeNull();
  expect(rowText()).toBe('Gift wrap, please');
});

it("on a phone, the Cart tab's ⋮ adds the note, and the note row opens the sheet", async () => {
  setWindowWidth(360, 780);
  await mount();
  fireEvent.click(screen.getByRole('tab', { name: /^Cart, / }));
  addNote('Gift wrap, please');
  expect(rowText()).toBe('Gift wrap, please');
  fireEvent.click(screen.getByTestId('cart-note-row'));
  expect(screen.getByTestId('cart-note-sheet')).toBeTruthy();
  expect(field().value).toBe('Gift wrap, please');
  expect(side()).toBe('right');
});
