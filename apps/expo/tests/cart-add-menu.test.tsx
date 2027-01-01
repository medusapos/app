// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Platform } from 'react-native';
import { PortalHost } from '@tallyui/primitives';
import { cartLine } from './tender-pane';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
import { formatDayYear } from '../lib/format-date';
import { DEFAULT_CART_SETTINGS, saveCartSettings } from '../lib/cart-settings';
import { openOrderStore } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { sessionFixture } from './session-fixture';
import { fetchStoreSettings } from '../lib/store-settings';
import { COUPON_LIST_PLUGIN_CONTRACT } from '../lib/plugin-contract';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { runShortcut } from '../lib/shortcuts';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { setWindowWidth } from './window-width';

const { createCustomer, connectorOptions } = vi.hoisted(() => ({ createCustomer: vi.fn(), connectorOptions: { createCustomer: true } }));
vi.mock('../lib/pos-connector', async (original) => {
  const mocked = await (await import('./pos-connector-mock')).mockPosConnector(original);
  return { ...mocked, createPosConnector: () => {
    const { createCustomer: _real, ...connector } = mocked.createPosConnector();
    return connectorOptions.createCustomer ? { ...connector, createCustomer } : connector;
  } };
});
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, router: { setParams: vi.fn() }, Stack: { Screen: () => null } }));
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
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
beforeEach(async () => {
  setWindowWidth(1280);
  connectorOptions.createCustomer = true;
  createCustomer.mockReset().mockResolvedValue({ id: 'nia', name: 'Nia', firstName: 'Nia', email: 'new@example.com' });
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  const session = { baseUrl: `https://cart-add-${crypto.randomUUID()}.test`, email: 'admin@store.test', token: 'jwt',
    capabilities: { orderCreate: 5, taxRounding: { granularity: 'per_order' as const, mode: 'half_away_from_zero' as const },
      lineTax: { none: false, classes: false } } };
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
  capabilities.mockResolvedValue(session.capabilities);
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: true, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  vi.mocked(fetchStoreSettings).mockResolvedValue({ storeName: 'Test shop', currency: 'EUR',
    location: { id: 'loc', name: 'Main', countryCode: 'dk' } });
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
    variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 19.2, currency_code: 'eur' }] }] }],
    state: 'synced', error: null, lastSyncedAt: null, stockOverlay: undefined, lastStockCheckAt: null,
    reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
  store = await openOrderStore(session.baseUrl);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, record: vi.fn(async () => {}), state: { pending: 0, sending: false },
    recent: [], savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn(async () => true) });
});
afterEach(async () => {
  cleanup();
  await store.close();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
async function start() {
  await act(async () => { render(<><ProductsScreen /><PortalHost /></>); });
  await screen.findByTestId('product-tile-Shirt');
}
function openMenu(name?: string) {
  fireEvent.click(screen.getByTestId('cart-add-menu'));
  if (name) fireEvent.click(screen.getByRole('menuitem', { name }));
}
const FIVE_ROWS = ['Add new customer', 'Add Miscellaneous Product', 'Add Fee', 'Add Discount', 'Add Shipping'];
// The className the nearest component above a DOM node was given (react-native-web leaves it off the DOM).
type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
function classes(node: Element): string[] {
  let fiber = (node as unknown as Record<string, Fiber>)[Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!].return;
  while (fiber && typeof fiber.type !== 'string' && !fiber.memoizedProps?.className) fiber = fiber.return;
  return fiber && typeof fiber.type !== 'string' ? fiber.memoizedProps!.className!.split(/\s+/) : [];
}
it('lists the five actions in order and hides the inline controls', async () => {
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  expect(screen.queryByRole('button', { name: /^(Add charge|Order discount)$/ })).toBeNull();
  const trigger = screen.getByRole('button', { name: 'Add to cart' });
  expect(trigger.textContent).toBe('');
  expect(trigger.querySelector('svg')).toBeTruthy();
  openMenu();
  expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(FIVE_ROWS);
});
it('lists all five rows on an empty cart, Add Discount enabled', async () => {
  await start();
  openMenu();
  expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(FIVE_ROWS);
  expect(screen.getByRole('menuitem', { name: 'Add Discount' }).getAttribute('aria-disabled')).not.toBe('true');
});
it('each + menu row leads with its own icon', async () => {
  await start();
  openMenu();
  const rows = screen.getAllByRole('menuitem');
  expect(rows.map((item) => item.textContent)).toEqual(FIVE_ROWS);
  const icons = rows.map((row) => {
    const svgs = row.querySelectorAll('svg');
    expect(svgs).toHaveLength(1);
    expect(svgs[0].getAttribute('aria-hidden')).toBe('true');
    const first = row.firstElementChild!;
    expect(first === svgs[0] || first.contains(svgs[0])).toBe(true);
    expect(first.textContent).toBe('');
    return svgs[0].innerHTML;
  });
  expect(new Set(icons).size).toBe(FIVE_ROWS.length);
});
it('gives each + menu row v2\'s height and a muted icon', async () => {
  await start();
  openMenu();
  for (const row of screen.getAllByRole('menuitem')) {
    expect(classes(row)).toContain('min-h-11');
    expect(classes(row.firstElementChild!)).toContain('text-muted-foreground');
    expect(classes(row.firstElementChild!)).not.toContain('text-foreground');
  }
});
it('a greyed row keeps its icon', async () => {
  connectorOptions.createCustomer = false;
  await start();
  openMenu();
  const item = screen.getByRole('menuitem', { name: 'Add new customer' });
  expect(item.getAttribute('aria-disabled')).toBe('true');
  expect(item.querySelector('svg')).toBeTruthy();
  expect(classes(item)).toEqual(expect.arrayContaining(['min-h-11', 'opacity-50']));
});
it('marks the trigger open only while its menu is open', async () => {
  await start();
  const trigger = screen.getByTestId('cart-add-menu');
  expect(trigger.getAttribute('data-open')).toBe('false');
  openMenu();
  expect(trigger.getAttribute('data-open')).toBe('true');
  fireEvent.click(screen.getByRole('menuitem', { name: 'Add Fee' }));
  expect(screen.getByTestId('cart-add-menu').getAttribute('data-open')).toBe('false');
});
it('Add new customer creates the customer and makes it the sale\'s customer', async () => {
  await start();
  openMenu('Add new customer');
  const dialog = screen.getByTestId('new-customer-dialog');
  expect(within(dialog).getByRole('heading', { name: 'Add Customer' })).toBeTruthy();
  fireEvent.change(screen.getByPlaceholderText('email@example.com'), { target: { value: 'new@example.com' } });
  fireEvent.change(screen.getByPlaceholderText('First name'), { target: { value: 'Nia' } });
  await act(async () => { fireEvent.click(screen.getByTestId('customer-save')); });
  expect(createCustomer).toHaveBeenCalledExactlyOnceWith(expect.anything(), { email: 'new@example.com', firstName: 'Nia' });
  expect(screen.getByTestId('customer-chip').getAttribute('aria-label')).toBe('Customer: Nia');
  expect(screen.queryByTestId('new-customer-dialog')).toBeNull();
  expect(screen.getByTestId('customer-saved-toast').textContent).toBe('Nia saved');
});
it('the "Nia saved" message hides when a tender starts', async () => {
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  openMenu('Add new customer');
  fireEvent.change(screen.getByPlaceholderText('email@example.com'), { target: { value: 'new@example.com' } });
  fireEvent.change(screen.getByPlaceholderText('First name'), { target: { value: 'Nia' } });
  await act(async () => { fireEvent.click(screen.getByTestId('customer-save')); });
  expect(screen.getByTestId('customer-saved-toast').textContent).toBe('Nia saved');
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  expect(screen.getByTestId('tender-slot')).toBeTruthy();
  expect(screen.queryByTestId('customer-saved-toast')).toBeNull();
});
it('greys Add new customer when the connector cannot create customers', async () => {
  connectorOptions.createCustomer = false;
  await start();
  openMenu();
  const item = screen.getByRole('menuitem', { name: 'Add new customer' });
  expect(item.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(item);
  expect(screen.queryByTestId('new-customer-dialog')).toBeNull();
});
it.each([
  ['Add Fee', 'Add Fee', 'Fee Name', 'Gift wrap'],
  ['Add Miscellaneous Product', 'Add Miscellaneous Product', 'Name', 'Engraving'],
])('%s applies and closes the dialog', async (item, title, nameLabel, name) => {
  await start();
  openMenu(item);
  const dialog = within(screen.getByTestId('cart-add-dialog'));
  expect(dialog.getByRole('heading', { name: title })).toBeTruthy();
  const form = dialog.getByTestId('charge-form');
  fireEvent.change(within(form).getByLabelText(nameLabel), { target: { value: name } });
  fireEvent.change(within(form).getByLabelText(item === 'Add Miscellaneous Product' ? 'Price' : 'Amount'), { target: { value: '2.00' } });
  click('Add to Cart');
  expect((item === 'Add Fee' ? screen.getByTestId('cart-fee-0') : cartLine(name)).textContent).toContain(name);
  expect(screen.queryByTestId('cart-add-dialog')).toBeNull();
});
it('Add Shipping opens a dialog with its title and Shipping Method Title field', async () => {
  await start();
  openMenu('Add Shipping');
  const dialog = within(screen.getByTestId('cart-add-dialog'));
  expect(dialog.getByRole('heading', { name: 'Add Shipping' })).toBeTruthy();
  expect(dialog.getByLabelText('Shipping Method Title')).toBeTruthy();
});
it('records the optional miscellaneous product SKU on the completed sale', async () => {
  const { pickMethod, take } = await import('./tender-pane');
  await start();
  openMenu('Add Miscellaneous Product');
  const form = within(screen.getByTestId('charge-form'));
  fireEvent.change(form.getByLabelText('Name'), { target: { value: 'Engraving' } });
  fireEvent.change(form.getByLabelText('Price'), { target: { value: '2.00' } });
  expect(form.queryByTestId('charge-form-sku-input')).toBeNull();
  fireEvent.click(form.getByTestId('charge-form-add-sku'));
  fireEvent.change(form.getByTestId('charge-form-sku-input'), { target: { value: 'ENG-1' } });
  click('Add to Cart');
  expect(cartLine('Engraving').textContent).toContain('Engraving');
  expect(screen.queryByTestId('cart-add-dialog')).toBeNull();
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  pickMethod('external');
  await act(async () => { take(); });
  const record = vi.mocked(useOutboxContext).mock.results[0].value.record;
  const order = vi.mocked(record).mock.calls[0][0];
  expect(order.lines).toContainEqual(expect.objectContaining({ name: 'Engraving', sku: 'ENG-1' }));
}, 15000);
it('refuses a 65-character SKU inline and accepts it when shortened to 64', async () => {
  await start();
  openMenu('Add Miscellaneous Product');
  const form = within(screen.getByTestId('charge-form'));
  fireEvent.change(form.getByLabelText('Name'), { target: { value: 'Engraving' } });
  fireEvent.change(form.getByLabelText('Price'), { target: { value: '2.00' } });
  fireEvent.click(form.getByTestId('charge-form-add-sku'));
  const input = form.getByTestId('charge-form-sku-input');
  fireEvent.change(input, { target: { value: 'X'.repeat(65) } });
  click('Add to Cart');
  expect(within(screen.getByTestId('cart-add-dialog')).getByText('Use at most 64 characters for the SKU.')).toBeTruthy();
  expect(screen.queryByText('Engraving')).toBeNull();
  fireEvent.change(input, { target: { value: 'X'.repeat(64) } });
  click('Add to Cart');
  expect(cartLine('Engraving').textContent).toContain('Engraving');
  expect(screen.queryByTestId('cart-add-dialog')).toBeNull();
});
it.each(['Add Fee', 'Add Shipping'])('%s does not offer a SKU', async (item) => {
  await start();
  openMenu(item);
  expect(within(screen.getByTestId('charge-form')).queryByTestId('charge-form-add-sku')).toBeNull();
});
const discountSheet = () => screen.queryByTestId('cart-add-discount-sheet');
function addDiscount(type: 'Percent' | 'Amount', value: string) {
  const sheet = within(discountSheet()!);
  fireEvent.click(sheet.getByRole('button', { name: type }));
  fireEvent.change(sheet.getByLabelText('Discount value'), { target: { value } });
  fireEvent.click(sheet.getByRole('button', { name: 'Add Discount' }));
}
for (const [item, testId] of [['Add Fee', 'cart-add-dialog'], ['Add Discount', 'cart-add-discount-sheet']]) {
  it.each([
    ['right', 1280, 'left'],
    ['left', 1280, 'right'],
    ['right', 390, 'right'],
    ['left', 390, 'right'],
  ] as const)(`${item} with the cart on the %s at %i px opens on the %s`, async (cartSide, width, edge) => {
    if (cartSide === 'left') {
      const { session } = vi.mocked(useSession).getMockImplementation()!();
      saveCartSettings(localStorage, session!.baseUrl, { ...DEFAULT_CART_SETTINGS, cartSide });
    }
    setWindowWidth(width);
    await start();
    if (width === 390) fireEvent.click(screen.getByTestId('phone-tab-cart'));
    openMenu(item);
    const sheet = screen.getByTestId(testId);
    expect(sheet.getAttribute('data-side')).toBe(edge);
    expect(classes(sheet).includes('right-auto')).toBe(edge === 'left');
  });
}
it('Add Discount opens v2\'s left sheet: its title and ✕, the value field then the switch, Cancel and Add Discount', async () => {
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  openMenu('Add Discount');
  expect(screen.queryByTestId('cart-add-dialog')).toBeNull();
  // A side sheet slides in on translateX; TallyUI's centred dialog fades and scales instead.
  expect(discountSheet()!.getAttribute('style')).toMatch(/translateX/);
  const sheet = within(discountSheet()!);
  expect(sheet.getByRole('heading', { name: 'Add Discount' })).toBeTruthy();
  expect(sheet.queryByRole('group', { name: 'Add Discount' })).toBeNull();
  const field = sheet.getByLabelText('Discount value');
  expect(field.compareDocumentPosition(sheet.getByTestId('discount-percent-switch')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(sheet.getAllByRole('button').map((button) => button.textContent || button.getAttribute('aria-label')))
    .toEqual(['€', '%', 'Cancel', 'Add Discount', 'Close']);
  // No Coupon tab: the store serves no coupon list yet.
  expect(sheet.queryByText('Coupon')).toBeNull();
  fireEvent.click(sheet.getByRole('button', { name: 'Close' }));
  expect(discountSheet()).toBeNull();
});
// v2's Alt+D lands in the discount entry. The + menu's open leaves focus alone, so a touch tablet keeps its keyboard down.
it('discount.open (Alt+D) focuses the sheet\'s amount input on the web; the menu\'s Add Discount does not', async () => {
  expect(Platform.OS).toBe('web');
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  const amount = () => within(discountSheet()!).getByTestId('discount-amount-input');
  await act(async () => { expect(runShortcut('discount.open')).toBe(true); });
  await waitFor(() => expect(document.activeElement).toBe(amount()));
  fireEvent.click(within(discountSheet()!).getByRole('button', { name: 'Close' }));
  expect(discountSheet()).toBeNull();
  openMenu('Add Discount');
  // Allow async focus to settle before checking that the menu left the amount alone.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
  expect(document.activeElement).not.toBe(amount());
});
it('Alt+D keeps the discount amount focused after the coupon list arrives', async () => {
  const context = vi.mocked(useSession).getMockImplementation()!();
  const session = { ...context.session!, capabilities: { ...context.session!.capabilities, orderCreate: 6, coupons: true,
    pluginContract: COUPON_LIST_PLUGIN_CONTRACT } };
  vi.mocked(useSession).mockReturnValue({ ...context, session });
  capabilities.mockResolvedValue(session.capabilities);
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  let deliver!: (response: Response) => void;
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { deliver = resolve; })));
  await act(async () => { expect(runShortcut('discount.open')).toBe(true); });
  const amount = () => within(discountSheet()!).getByTestId('discount-amount-input');
  expect(document.activeElement).toBe(amount());
  await act(async () => { deliver(Response.json({ limit: 1, truncated: false, coupons: [
    { code: 'SAVE10', type: 'percentage', value: 10, currency: null, endsAt: null, label: null },
  ] })); });
  expect(document.activeElement).toBe(amount());
  fireEvent.click(screen.getByTestId('add-discount-kind-coupon'));
  fireEvent.click(screen.getByTestId('add-coupon-combobox'));
  expect(screen.getByTestId('add-coupon-option-SAVE10')).toBeTruthy();
});
it('shows Percentage discount only for percentage coupons without a campaign name', async () => {
  const context = vi.mocked(useSession).getMockImplementation()!();
  const session = { ...context.session!, capabilities: { ...context.session!.capabilities, orderCreate: 6, coupons: true,
    pluginContract: COUPON_LIST_PLUGIN_CONTRACT } };
  vi.mocked(useSession).mockReturnValue({ ...context, session });
  capabilities.mockResolvedValue(session.capabilities);
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  let deliver!: (response: Response) => void;
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { deliver = resolve; })));
  await act(async () => { expect(runShortcut('discount.open')).toBe(true); });
  await act(async () => { deliver(Response.json({ limit: 4, truncated: false, coupons: [
    { code: 'SAVE10', type: 'percentage', value: 10, currency: null, endsAt: null, label: null },
    { code: 'SAVE20', type: 'percentage', value: 20, currency: null, endsAt: '2030-12-31T23:59:59Z', label: null },
    { code: 'SAVE30', type: 'percentage', value: 30, currency: null, endsAt: null, label: 'Winter' },
    { code: 'FIVE', type: 'fixed', value: 500, currency: 'eur', endsAt: null, label: null },
  ] })); });
  fireEvent.click(screen.getByTestId('add-discount-kind-coupon'));
  fireEvent.click(screen.getByTestId('add-coupon-combobox'));
  expect(screen.getByTestId('add-coupon-option-SAVE10').textContent).toContain('Percentage discount');
  expect(screen.getByTestId('add-coupon-option-SAVE10').textContent).not.toContain('Ends');
  expect(screen.getByTestId('add-coupon-option-SAVE20').textContent).toContain(`Percentage discount · Ends ${formatDayYear('2030-12-31T23:59:59Z')}`);
  expect(screen.getByTestId('add-coupon-option-SAVE30').textContent).toContain('Winter');
  expect(screen.getByTestId('add-coupon-option-SAVE30').textContent).not.toContain('Percentage discount');
  expect(screen.getByTestId('add-coupon-option-FIVE').textContent).not.toContain('Percentage discount');
});
// TU's Dialog does not close on an Escape typed in its fields; the menu's own capture listener does (web).
it('Escape typed in the Alt+D sheet\'s focused amount input closes the sheet', async () => {
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  await act(async () => { expect(runShortcut('discount.open')).toBe(true); });
  const amount = within(discountSheet()!).getByTestId('discount-amount-input');
  await waitFor(() => expect(document.activeElement).toBe(amount));
  fireEvent.keyDown(amount, { key: 'Escape' });
  expect(discountSheet()).toBeNull();
});
it.each(['Fee Name', 'Amount'])('Escape typed in the Add Fee dialog\'s %s input closes it', async (label) => {
  await start();
  openMenu('Add Fee');
  fireEvent.keyDown(within(screen.getByTestId('cart-add-dialog')).getByLabelText(label), { key: 'Escape' });
  expect(screen.queryByTestId('cart-add-dialog')).toBeNull();
});
it('Escape typed in the catalogue search, outside the dialogs, closes an open dialog (TallyUI 6.51.0)', async () => {
  await start();
  openMenu('Add Fee');
  fireEvent.keyDown(screen.getByRole('searchbox', { hidden: true }), { key: 'Escape' });
  expect(screen.queryByTestId('cart-add-dialog')).toBeNull();
});
it('applies a 10% order discount and closes the sheet', async () => {
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  openMenu('Add Discount');
  addDiscount('Percent', '10');
  // v2's "Discount (10%) ✕" row in the totals, not a chip under the lines.
  expect(screen.getByTestId('order-discount-row-0').textContent).toMatch(/^Discount \(10%\)−/);
  expect(screen.queryByRole('button', { name: /^Remove discount Order discount/ })).toBeNull();
  expect(discountSheet()).toBeNull();
});
// The sheet's layout="dialog" opens on Amount (v2's $-first sheet); the old inline form opened on Percent. A typed "5" is €5.
it('the sheet opens on Amount: 5 with no switch press is a −€5.00 order discount', async () => {
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  expect(screen.getByTestId('cart-checkout').textContent).toBe('Checkout €19.20');
  openMenu('Add Discount');
  const sheet = within(discountSheet()!);
  expect(sheet.getByRole('button', { name: 'Amount' }).getAttribute('aria-pressed')).toBe('true');
  expect(sheet.getByRole('button', { name: 'Percent' }).getAttribute('aria-pressed')).not.toBe('true');
  fireEvent.change(sheet.getByLabelText('Discount value'), { target: { value: '5' } });
  fireEvent.click(sheet.getByRole('button', { name: 'Add Discount' }));
  expect(screen.getByTestId('order-discount-row-0').textContent).toBe('Order discount−€5.00');
  expect(screen.getByTestId('cart-checkout').textContent).toBe('Checkout €14.20');
});
it('keeps the sheet open with the refusal inline for an amount above the order, and Cancel applies nothing', async () => {
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  openMenu('Add Discount');
  addDiscount('Amount', '50');
  expect(within(discountSheet()!).getByRole('alert').textContent).toBe('The discount is more than the order');
  fireEvent.click(within(discountSheet()!).getByRole('button', { name: 'Cancel' }));
  expect(discountSheet()).toBeNull();
  expect(screen.queryByTestId('order-discount-row-0')).toBeNull();
  expect(screen.getByTestId('cart-checkout').textContent).toBe('Checkout €19.20');
});
it('below order.create 5 offers only Add new customer and a discount, on an empty cart too', async () => {
  const context = vi.mocked(useSession).getMockImplementation()!();
  const session = { ...context.session!, capabilities: { ...context.session!.capabilities, orderCreate: 4 } };
  vi.mocked(useSession).mockReturnValue({ ...context, session });
  capabilities.mockResolvedValue(session.capabilities);
  await start();
  openMenu();
  expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Add new customer', 'Add Discount']);
});
it('has no Add Coupon menu item when the till offers coupons', async () => {
  const context = vi.mocked(useSession).getMockImplementation()!();
  const session = { ...context.session!, capabilities: { ...context.session!.capabilities, orderCreate: 6, coupons: true } };
  vi.mocked(useSession).mockReturnValue({ ...context, session });
  capabilities.mockResolvedValue(session.capabilities);
  await start();
  openMenu();
  expect(screen.queryByRole('menuitem', { name: 'Add Coupon' })).toBeNull();
});
it('a press outside the menu closes it; the overlay sits under the menu, out of the tab order', async () => {
  await start();
  openMenu();
  const overlay = screen.getByTestId('cart-add-menu-overlay');
  expect(overlay.compareDocumentPosition(screen.getByRole('menu')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(overlay.getAttribute('aria-hidden')).toBe('true');
  expect(overlay.getAttribute('tabindex')).toBe('-1');
  fireEvent.click(overlay);
  expect(screen.queryByRole('menu')).toBeNull();
  expect(screen.queryByTestId('cart-add-menu-overlay')).toBeNull();
  expect(screen.getByTestId('cart-add-menu').getAttribute('data-open')).toBe('false');
  expect(screen.queryByTestId('cart-add-dialog')).toBeNull();
});
