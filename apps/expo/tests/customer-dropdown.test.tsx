// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ConnectorUnauthorizedError, CustomerServiceError, type Customer, type TallyConnector } from '@tallyui/core';
import { INFORMATIONAL_EXTRAS_ORDER_CREATE_VERSION, type useSale } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CUSTOMER_SAVE_UNANSWERED } from '../components/customer-editor';
import ProductsScreen from '../components/sale-screen';
import { saveDefaultCustomerIsCashier } from '../lib/cashier-customer';
import { loadCustomerAddresses } from '../lib/customer-billing';
import { readFetch } from '../lib/limited-fetch';
import { loadDefaultCustomer, saveDefaultCustomer } from '../lib/default-customer';
import { openOrderStore } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { sessionFixture } from './session-fixture';
import { fetchStoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { pickMethod, take } from './tender-pane';
import { setWindowWidth } from './window-width';

const { searchCustomers, searchCustomersPage, paging, createCustomer, getCustomer, updateCustomer, observed } = vi.hoisted(() => ({
  searchCustomers: vi.fn<NonNullable<TallyConnector['searchCustomers']>>(),
  searchCustomersPage: vi.fn<NonNullable<TallyConnector['searchCustomersPage']>>(),
  paging: { enabled: false },
  createCustomer: vi.fn<NonNullable<TallyConnector['createCustomer']>>(),
  getCustomer: vi.fn<NonNullable<TallyConnector['getCustomer']>>(),
  updateCustomer: vi.fn<NonNullable<TallyConnector['updateCustomer']>>(),
  observed: { sale: null as ReturnType<typeof useSale> | null },
}));
vi.mock('../lib/pos-connector', async (original) => {
  const mock = await (await import('./pos-connector-mock')).mockPosConnector(original);
  return { ...mock, createPosConnector: () => ({ ...mock.createPosConnector(), searchCustomers, createCustomer, getCustomer, updateCustomer,
    searchCustomersPage: paging.enabled ? searchCustomersPage : undefined }) };
});
vi.mock('../lib/customer-billing', async (original) => ({
  ...await original<typeof import('../lib/customer-billing')>(), loadCustomerAddresses: vi.fn(),
}));
// Observe the real hook's state, including any extra customer fields passed to it.
vi.mock('@tallyui/pos', async (original) => {
  const actual = await original<typeof import('@tallyui/pos')>();
  return { ...actual, useSale: (...args: Parameters<typeof actual.useSale>) => {
    const sale = actual.useSale(...args); observed.sale = sale; return sale;
  } };
});
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, Stack: { Screen: () => null } }));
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
let baseUrl: string, pullState: 'synced' | 'offline';
const saved = { id: 'grace', name: 'Grace Hopper', billing: { city: 'Dublin' } };
const fresh = { billing: { city: 'Cork' }, shipping: { city: 'Galway' } };
const customer = { id: 'cus_1', name: 'Ada Lovelace', email: 'ada@example.com', phone: '+44123456789' };
const summary = { id: customer.id, name: customer.name, email: customer.email };
const billing = { firstName: 'Ada', address1: 'Vestergade 5', city: 'København', postcode: '1456', country: 'DK' };
const stored: Customer = { id: 'cus_1', name: 'Ada Lovelace', firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com' };
const unauthorized = vi.fn();
const button = (name: string) => screen.getByRole('button', { name });
beforeEach(async () => {
  setWindowWidth(1280);
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } });
  const session = { baseUrl: `https://customers-${crypto.randomUUID()}.test`, email: 'admin@store.test', token: 'jwt',
    capabilities: { orderCreate: 4, taxRounding: { granularity: 'per_order' as const, mode: 'half_away_from_zero' as const } } };
  baseUrl = session.baseUrl;
  pullState = 'synced';
  vi.mocked(useSession).mockReturnValue(sessionFixture(session, { reportUnauthorized: unauthorized }));
  capabilities.mockResolvedValue(session.capabilities);
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  vi.mocked(fetchStoreSettings).mockResolvedValue({ storeName: 'Test shop', currency: 'EUR',
    location: { id: 'loc', name: 'Main', countryCode: 'dk' } });
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
    variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] }],
    get state() { return pullState; }, error: null, lastSyncedAt: null, stockOverlay: undefined, lastStockCheckAt: null,
    reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
  store = await openOrderStore(session.baseUrl);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, record: vi.fn(), state: { pending: 0, sending: false },
    recent: [], savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn() });
  searchCustomers.mockResolvedValue([customer]);
  createCustomer.mockResolvedValue(customer);
  getCustomer.mockResolvedValue(stored);
  vi.mocked(loadCustomerAddresses).mockResolvedValue({});
});
afterEach(async () => {
  paging.enabled = false;
  cleanup(); await store.close(); vi.unstubAllGlobals(); vi.resetAllMocks(); observed.sale = null;
});
async function start() {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(<><ProductsScreen /><PortalHost /></>); });
  await screen.findByTestId('product-tile-Shirt');
  return view;
}
function open(name = 'Guest') {
  fireEvent.click(button(`Customer: ${name}`));
  expect(screen.getByTestId('customer-dropdown')).toBeTruthy();
}
async function mount() {
  const view = await start(); open(); return view;
}
async function pick() {
  fireEvent.change(screen.getByTestId('customer-dropdown-search'), { target: { value: customer.email } });
  fireEvent.click(await screen.findByLabelText(`${customer.name}, ${customer.email}`));
}

it('refreshes the saved default addresses once on the open sale and in the cache', async () => {
  saveDefaultCustomer(localStorage, baseUrl, { ...saved, email: 'grace@example.com' });
  vi.mocked(loadCustomerAddresses).mockResolvedValue(fresh);
  await start();
  expect(observed.sale!.order.customer).toStrictEqual({ ...saved, ...fresh });
  expect(loadDefaultCustomer(localStorage, baseUrl)).toStrictEqual({ ...saved, ...fresh, email: 'grace@example.com' });
  expect(loadCustomerAddresses).toHaveBeenCalledTimes(1);
  expect(loadCustomerAddresses).toHaveBeenCalledWith(expect.objectContaining({ baseUrl }), saved.id);
});

it('a refresh with no billing clears the cached billing from the open sale', async () => {
  saveDefaultCustomer(localStorage, baseUrl, saved);
  vi.mocked(loadCustomerAddresses).mockResolvedValue({});
  await start();
  expect(loadCustomerAddresses).toHaveBeenCalledTimes(1);
  expect(observed.sale!.order.customer).toStrictEqual({ id: saved.id, name: saved.name });
});

it('starts offline on the cached billing without an address read', async () => {
  saveDefaultCustomer(localStorage, baseUrl, saved);
  pullState = 'offline';
  await start();
  expect(observed.sale!.order.customer).toStrictEqual(saved);
  expect(loadCustomerAddresses).not.toHaveBeenCalled();
});

it('keeps the cached billing and accepts a line when the refresh rejects', async () => {
  saveDefaultCustomer(localStorage, baseUrl, saved);
  vi.mocked(loadCustomerAddresses).mockRejectedValue(new Error('store unavailable'));
  await start();
  expect(loadCustomerAddresses).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  expect(observed.sale!.order.lineItems).toHaveLength(1);
  expect(observed.sale!.order.customer).toStrictEqual(saved);
  expect(loadDefaultCustomer(localStorage, baseUrl)).toStrictEqual(saved);
  expect(unauthorized).not.toHaveBeenCalled();
});

it('starts on cached billing and accepts a line while the refresh is pending', async () => {
  saveDefaultCustomer(localStorage, baseUrl, saved);
  vi.mocked(loadCustomerAddresses).mockReturnValue(new Promise(() => {}));
  await start();
  expect(loadCustomerAddresses).toHaveBeenCalledTimes(1);
  expect(button(`Customer: ${saved.name}`)).toBeTruthy();
  expect(observed.sale!.order.customer).toStrictEqual(saved);
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  expect(observed.sale!.order.lineItems).toHaveLength(1);
});

it('updates only the cache if the cashier picked someone else before the refresh landed', async () => {
  saveDefaultCustomer(localStorage, baseUrl, saved);
  let resolve!: (addresses: typeof fresh) => void;
  vi.mocked(loadCustomerAddresses).mockReturnValue(new Promise((done) => { resolve = done; }));
  const picked = { ...summary, billing, shipping: { city: 'Aarhus' } };
  searchCustomers.mockResolvedValue([{ ...customer, ...picked }]);
  await start(); open(saved.name); await pick();
  await act(async () => { resolve(fresh); });
  expect(observed.sale!.order.customer).toStrictEqual(picked);
  expect(loadDefaultCustomer(localStorage, baseUrl)).toStrictEqual({ ...saved, ...fresh });
});

it('does not refresh the default addresses when the cashier is the default', async () => {
  saveDefaultCustomer(localStorage, baseUrl, saved);
  saveDefaultCustomerIsCashier(localStorage, baseUrl, true);
  searchCustomers.mockResolvedValue([{ ...customer, email: 'admin@store.test' }]);
  await start();
  expect(button(`Customer: ${customer.name}`)).toBeTruthy();
  expect(searchCustomers).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fetch: readFetch }), 'admin@store.test');
  expect(loadCustomerAddresses).not.toHaveBeenCalled();
});

it('lists customers on open without typing when the connector can page', async () => {
  paging.enabled = true;
  searchCustomersPage.mockResolvedValue({ customers: [customer] });
  await mount();
  expect(await screen.findByLabelText(`${customer.name}, ${customer.email}`)).toBeTruthy();
  expect(searchCustomersPage).toHaveBeenCalledWith(expect.objectContaining({ headers: { Authorization: 'Bearer jwt' } }), '', { limit: 50, page: 1 });
});

it.each(['', 'ada'])('says after 30 seconds that a store that never answers was not reached (words: "%s")', async (words) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  try {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    paging.enabled = true;
    searchCustomersPage.mockImplementation((context) => context.fetch!('https://store.test/admin/customers')
      .then(() => ({ customers: [] }), () => { throw new CustomerServiceError('network', 'late'); }));
    await mount();
    if (words) fireEvent.change(screen.getByTestId('customer-dropdown-search'), { target: { value: words } });
    await act(async () => { await vi.advanceTimersByTimeAsync(29_000); });
    expect(screen.queryByText("Couldn't reach the store. Try again.")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    expect(screen.getByText("Couldn't reach the store. Try again.")).toBeTruthy();
    expect(searchCustomersPage).toHaveBeenLastCalledWith(expect.anything(), words, expect.anything());
  } finally { vi.useRealTimers(); }
});

it('pages a browse at the end of the list and stops after a short page', async () => {
  paging.enabled = true;
  const rows = Array.from({ length: 53 }, (_, index) => ({ id: `cus_${index}`, name: `Customer ${index}`, email: `${index}@example.com` }));
  searchCustomersPage.mockResolvedValueOnce({ customers: rows.slice(0, 50) }).mockResolvedValue({ customers: rows.slice(50) });
  await mount();
  await screen.findByLabelText('Customer 49, 49@example.com');
  const list = screen.getByTestId('customer-dropdown-list');
  Object.defineProperties(list, { scrollHeight: { value: 1000 }, offsetHeight: { value: 200 } });
  fireEvent.scroll(list, { target: { scrollTop: 800 } });
  for (const row of rows.slice(50)) expect(await screen.findByLabelText(`${row.name}, ${row.email}`)).toBeTruthy();
  expect(searchCustomersPage).toHaveBeenNthCalledWith(2, expect.objectContaining({ headers: { Authorization: 'Bearer jwt' } }), '', { limit: 50, page: 2 });
  await act(async () => {
    fireEvent.scroll(list, { target: { scrollTop: 800 } });
    await new Promise(resolve => setTimeout(resolve, 120));
  });
  expect(searchCustomersPage).toHaveBeenCalledTimes(2);
});

it('uses paged search instead of searchCustomers for a typed query', async () => {
  paging.enabled = true;
  searchCustomersPage.mockImplementation(async (_context, query) => ({ customers: query ? [customer] : [] }));
  await mount();
  fireEvent.change(screen.getByTestId('customer-dropdown-search'), { target: { value: 'Ada' } });
  expect(await screen.findByLabelText(`${customer.name}, ${customer.email}`)).toBeTruthy();
  expect(searchCustomersPage).toHaveBeenCalledWith(expect.objectContaining({ headers: { Authorization: 'Bearer jwt' } }), 'Ada', { limit: 50, page: 1 });
  expect(searchCustomers).not.toHaveBeenCalled();
});

it('lists only Guest on open without a customer call when the connector cannot page', async () => {
  await mount();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(screen.getAllByRole('option')).toEqual([screen.getByTestId('customer-dropdown-option-guest')]);
  expect(searchCustomers).not.toHaveBeenCalled();
  expect(searchCustomersPage).not.toHaveBeenCalled();
});

it('searching and picking a customer sets it on the sale and the chip shows their name', async () => {
  await mount(); await pick();
  expect(searchCustomers).toHaveBeenCalledWith(expect.objectContaining({ headers: { Authorization: 'Bearer jwt' } }), customer.email);
  expect(observed.sale!.order.customer).toEqual(summary);
  expect(button('Customer: Ada Lovelace')).toBeTruthy();
  expect(screen.getByTestId('customer-chip').getAttribute('aria-label')).toBe('Customer: Ada Lovelace');
  expect(screen.queryByTestId('customer-dropdown')).toBeNull();
});

it.each([
  ['billing', { billing: { firstName: 'Grace', lastName: 'Hopper' } }, 'Customer: Grace Hopper'],
  ['shipping', { billing: { city: 'Dublin' }, shipping: { firstName: 'Alan', lastName: 'Turing' } }, 'Customer: Alan Turing'],
  ['account', { billing: { city: 'Dublin' }, shipping: { city: 'Cork' } }, 'Customer: Ada Lovelace'],
])('the chip shows the %s name without changing the picked customer name', async (_, addresses, label) => {
  searchCustomers.mockResolvedValue([{ ...customer, ...addresses }]);
  await mount(); await pick();
  expect(screen.getByTestId('customer-chip').getAttribute('aria-label')).toBe(label);
  expect(observed.sale!.order.customer?.name).toBe('Ada Lovelace');
});

it("the sale's own billing name wins over the picked customer's", async () => {
  searchCustomers.mockResolvedValue([{ ...customer, billing: { firstName: 'Grace', lastName: 'Hopper' } }]);
  await mount(); await pick();
  act(() => observed.sale!.setAddresses({ firstName: 'Mary', lastName: 'Shelley' }, undefined));
  expect(screen.getByTestId('customer-chip').getAttribute('aria-label')).toBe('Customer: Mary Shelley');
});

it('the Guest row returns the sale to Guest', async () => {
  await mount(); await pick();
  open('Ada Lovelace');
  fireEvent.click(screen.getByTestId('customer-dropdown-option-guest'));
  expect(observed.sale!.order.customer).toBeNull();
  expect(button('Customer: Guest')).toBeTruthy();
  expect(screen.queryByTestId('customer-dropdown')).toBeNull();
});

it('a 401 from search goes to sign in again; a 403 does not', async () => {
  await mount();
  for (const status of [403, 401] as const) {
    unauthorized.mockClear();
    searchCustomers.mockRejectedValue(new ConnectorUnauthorizedError('Denied', status));
    fireEvent.change(screen.getByTestId('customer-dropdown-search'), { target: { value: String(status) } });
    await screen.findByText(status === 401 ? 'Sign in again to continue.' : "Your account isn't allowed to do this on this store. Ask the store owner.");
    expect(unauthorized).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
  }
  expect(vi.mocked(useSession).mock.results.at(-1)!.value.signOut).not.toHaveBeenCalled();
});

it('offline, the dropdown cannot search', async () => {
  const view = await mount();
  const replicated = vi.mocked(useReplicatedProducts).mock.results.at(-1)!.value;
  vi.mocked(useReplicatedProducts).mockReturnValue({ ...replicated, state: 'offline' });
  view.rerender(<><ProductsScreen /><PortalHost /></>);
  expect(screen.getByText('Connect to search customers.')).toBeTruthy();
  expect((screen.getByTestId('customer-dropdown-search') as HTMLInputElement).readOnly).toBe(true);
  fireEvent.change(screen.getByTestId('customer-dropdown-search'), { target: { value: customer.email } });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
  expect(searchCustomers).not.toHaveBeenCalled();
  expect(observed.sale!.order.customer).toBeNull();
});

it('a hand-picked customer is sent with its email when the sale completes', async () => {
  await mount(); await pick();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  pickMethod('external'); await act(async () => { take(); });
  const record = vi.mocked(useOutboxContext().record);
  expect(record).toHaveBeenCalledTimes(1);
  expect(record.mock.calls[0][0].customer?.email).toBe('ada@example.com');
});

it('records both picked customer addresses without changing the sale totals or tax', async () => {
  const shipping = { address1: 'Havnegade 2', city: 'Aarhus', postcode: '8000', country: 'DK' };
  searchCustomers.mockResolvedValue([{ ...customer, billing, shipping }]);
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  const { subtotalMinor, taxMinor, totalMinor } = observed.sale!.order;
  open(); await pick();
  expect(observed.sale!.order.customer).toEqual({ ...summary, billing, shipping });
  expect(observed.sale!.order).toMatchObject({ subtotalMinor, taxMinor, totalMinor });
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  pickMethod('external'); await act(async () => { take(); });
  const record = vi.mocked(useOutboxContext().record);
  expect(record).toHaveBeenCalledTimes(1);
  expect(record.mock.calls[0][0].customer?.billing).toEqual(billing);
  expect(record.mock.calls[0][0].customer?.shipping).toEqual(shipping);
});

it.each(['address edit', 'new customer'])('keeps the saved %s when the Grace refresh settles', async (form) => {
  saveDefaultCustomer(localStorage, baseUrl, saved);
  let release!: () => void;
  vi.mocked(loadCustomerAddresses).mockImplementationOnce(() => new Promise((resolve) => {
    release = () => resolve(fresh);
  }));
  await start();
  expect(observed.sale!.order.customer).toStrictEqual(saved);
  let finishSave!: (result: Customer) => void;
  const saving = new Promise<Customer>((resolve) => { finishSave = resolve; });
  const edited = { ...saved, firstName: 'Amazing', name: 'Amazing Hopper' };
  if (form === 'address edit') {
    getCustomer.mockResolvedValue({ ...saved, firstName: 'Grace', lastName: 'Hopper', email: 'grace@example.com' });
    updateCustomer.mockReturnValueOnce(saving);
    fireEvent.click(button('Edit Customer Address'));
    fireEvent.change(await screen.findByPlaceholderText('First name'), { target: { value: edited.firstName } });
  } else {
    createCustomer.mockReturnValueOnce(saving);
    fireEvent.click(screen.getByTestId('cart-add-menu'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add new customer' }));
    fireEvent.change(screen.getByPlaceholderText('email@example.com'), { target: { value: customer.email } });
    fireEvent.change(screen.getByPlaceholderText('First name'), { target: { value: 'Ada' } });
  }
  fireEvent.click(screen.getByTestId('customer-save'));
  expect(form === 'address edit' ? updateCustomer : createCustomer).toHaveBeenCalledOnce();
  await act(async () => {
    finishSave(form === 'address edit' ? edited : customer);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    release();
  });
  expect(observed.sale!.order.customer).toStrictEqual(form === 'address edit' ? { ...saved, name: edited.name } : summary);
});

it('puts the billing address returned by the address dialog save on the sale', async () => {
  const updatedBilling = { ...billing, city: 'Odense' };
  vi.mocked(loadCustomerAddresses).mockResolvedValue({ billing });
  updateCustomer.mockResolvedValue({ ...stored, billing: updatedBilling });
  await mount(); await pick();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  fireEvent.click(button('Edit Customer Address'));
  fireEvent.change(await screen.findByLabelText('City', { exact: true }), { target: { value: updatedBilling.city } });
  await act(async () => { fireEvent.click(screen.getByTestId('customer-save')); });
  expect(observed.sale!.order.customer?.billing).toEqual(updatedBilling);
});

it('puts the billing address returned after creating a customer on the sale', async () => {
  updateCustomer.mockResolvedValue({ ...stored, billing });
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  fireEvent.click(screen.getByTestId('cart-add-menu'));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Add new customer' }));
  fireEvent.change(screen.getByPlaceholderText('email@example.com'), { target: { value: customer.email } });
  fireEvent.change(screen.getByPlaceholderText('First name'), { target: { value: billing.firstName } });
  fireEvent.click(screen.getByTestId('customer-add-billing'));
  fireEvent.change(screen.getByLabelText('Address line 1', { exact: true }), { target: { value: billing.address1 } });
  fireEvent.change(screen.getByLabelText('City', { exact: true }), { target: { value: billing.city } });
  fireEvent.change(screen.getByLabelText('Postal code', { exact: true }), { target: { value: billing.postcode } });
  fireEvent.click(screen.getByTestId('customer-billing-country'));
  fireEvent.change(screen.getByTestId('customer-billing-country-search'), { target: { value: billing.country } });
  fireEvent.click(screen.getByTestId('customer-billing-country-DK'));
  await act(async () => { fireEvent.click(screen.getByTestId('customer-save')); });
  expect(observed.sale!.order.customer?.billing).toEqual(billing);
});

// The pin's colour is a class, which jsdom does not resolve: read it from the wrapper React rendered around the icon.
function pinClass() {
  type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
  const icon = screen.getByTestId('customer-dropdown-address').firstElementChild!;
  let fiber = (icon as unknown as Record<string, Fiber>)[Object.keys(icon).find((name) => name.startsWith('__reactFiber$'))!].return;
  while (fiber && (typeof fiber.type === 'string' || !fiber.memoizedProps?.className)) fiber = fiber.return;
  return fiber?.memoizedProps?.className;
}

it.each([
  ['only a name, phone and country', { firstName: 'Ada', phone: '+45 1', country: 'DK' }, 'text-muted-foreground'],
  ['a blank street', { address1: ' ', country: 'DK' }, 'text-muted-foreground'],
  ['a street', { address1: 'Vestergade 5' }, 'text-foreground'],
  ['a city', { city: 'Odense' }, 'text-foreground'],
  ['a postcode', { postcode: '5000' }, 'text-foreground'],
])('the address pin with %s', async (_, address, expected) => {
  vi.mocked(loadCustomerAddresses).mockResolvedValue({ billing: address });
  saveDefaultCustomer(localStorage, baseUrl, { ...saved, billing: address });
  await start();
  expect(observed.sale!.order.customer?.billing).toEqual(address);
  expect(pinClass()).toBe(expected);
});

it('the address pin is offered in the cart, not while a tender is open', async () => {
  await mount(); await pick();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  expect(button('Edit Customer Address')).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  expect(screen.queryByRole('button', { name: 'Edit Customer Address' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Customer: Ada Lovelace' })).toBeNull();
  await act(async () => { observed.sale!.cancelTender(); });
  expect(button('Edit Customer Address')).toBeTruthy();
  expect(screen.queryByTestId('customer-address-dialog')).toBeNull();
});

async function openAddress() {
  await mount(); await pick();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  fireEvent.click(button('Edit Customer Address'));
  await screen.findByTestId('customer-save');
}
const savedToast = () => screen.queryByTestId('customer-saved-toast')?.textContent ?? null;
const grace: Customer = { ...stored, firstName: 'Grace', name: 'Grace Lovelace' };
const saveAddress = () => act(async () => { fireEvent.click(screen.getByTestId('customer-save')); });

it('an address save says "<name> saved" with the name the store answered', async () => {
  updateCustomer.mockResolvedValue(grace);
  await openAddress();
  fireEvent.change(screen.getByPlaceholderText('First name'), { target: { value: 'grace' } });
  await saveAddress();
  expect(savedToast()).toBe('Grace Lovelace saved');
  expect(screen.queryByTestId('customer-address-dialog')).toBeNull();
});

it('a refused address save keeps the sheet open and says nothing was saved', async () => {
  updateCustomer.mockRejectedValue(new CustomerServiceError('network', 'down'));
  await openAddress();
  fireEvent.change(screen.getByPlaceholderText('First name'), { target: { value: 'Grace' } });
  await saveAddress();
  expect(updateCustomer).toHaveBeenCalledOnce();
  expect(screen.getByTestId('customer-address-dialog')).toBeTruthy();
  expect(savedToast()).toBeNull();
});

it.each(['new customer', 'address edit'])('says after 30 seconds that an unanswered %s may already be saved', async (form) => {
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  const unanswered = (context: Parameters<typeof createCustomer>[0]) => (context.fetch ?? fetch)('https://store.test/admin/customers', { method: 'POST' })
    .then((): Customer => stored, (error: Error) => { throw new CustomerServiceError('network', error.message); });
  createCustomer.mockImplementation(unanswered);
  updateCustomer.mockImplementation(unanswered);
  if (form === 'address edit') {
    await openAddress();
    for (const read of [getCustomer, vi.mocked(loadCustomerAddresses)]) {
      expect(read).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fetch: readFetch }), customer.id);
    }
  } else {
    await start();
    fireEvent.click(screen.getByTestId('cart-add-menu'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add new customer' }));
    fireEvent.change(screen.getByPlaceholderText('email@example.com'), { target: { value: customer.email } });
  }
  fireEvent.change(screen.getByPlaceholderText('First name'), { target: { value: 'Grace' } });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  try {
    await saveAddress();
    await act(async () => { await vi.advanceTimersByTimeAsync(29_000); });
    expect(screen.getByTestId('customer-save').textContent).toBe('Saving…');
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    expect(screen.getByText(CUSTOMER_SAVE_UNANSWERED).getAttribute('role')).toBe('alert');
    expect(form === 'address edit' ? updateCustomer : createCustomer).toHaveBeenCalledOnce();
    expect(savedToast()).toBeNull();
  } finally { vi.useRealTimers(); }
});

it('writes the address of a new customer with the time limit too', async () => {
  updateCustomer.mockResolvedValue({ ...stored, billing: { city: 'Odense' } });
  await start();
  fireEvent.click(screen.getByTestId('cart-add-menu'));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Add new customer' }));
  fireEvent.change(screen.getByPlaceholderText('email@example.com'), { target: { value: customer.email } });
  fireEvent.click(screen.getByTestId('customer-add-billing'));
  fireEvent.change(screen.getByLabelText('City', { exact: true }), { target: { value: 'Odense' } });
  await saveAddress();
  expect(updateCustomer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fetch: readFetch }), customer.id, expect.anything());
});

it.each(['nothing', 'only a tax id'])('saving the address sheet with %s changed shows no saved message', async (changed) => {
  const signedIn = vi.mocked(useSession)();
  vi.mocked(useSession).mockReturnValue({ ...signedIn, session: { ...signedIn.session!,
    capabilities: { ...signedIn.session!.capabilities, orderCreate: INFORMATIONAL_EXTRAS_ORDER_CREATE_VERSION } } });
  await openAddress();
  if (changed === 'only a tax id') {
    fireEvent.click(screen.getByTestId('customer-form-tax-ids-add'));
    fireEvent.click(screen.getByTestId('customer-form-tax-ids-0-type'));
    fireEvent.click(await screen.findByTestId('customer-form-tax-ids-0-type-eu_vat'));
    const field = screen.getByTestId('customer-form-tax-ids-0-value');
    fireEvent.change(field, { target: { value: 'FR40303265045' } });
    fireEvent.blur(field);
    expect(observed.sale!.order.customer?.taxIds).toEqual([{ type: 'eu_vat', value: 'FR40303265045' }]);
  }
  await saveAddress();
  expect(updateCustomer).not.toHaveBeenCalled();
  expect(screen.queryByTestId('customer-address-dialog')).toBeNull();
  expect(savedToast()).toBeNull();
});

it('an address save from before a tender says nothing when it answers with the sheet open again', async () => {
  await openAddress();
  fireEvent.change(screen.getByPlaceholderText('First name'), { target: { value: 'Grace' } });
  let resolveUpdate!: (customer: Customer) => void;
  updateCustomer.mockReturnValue(new Promise((resolve) => { resolveUpdate = resolve; }));
  await saveAddress();
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  await act(async () => { observed.sale!.cancelTender(); });
  fireEvent.click(button('Edit Customer Address'));
  await screen.findByTestId('customer-save');
  await act(async () => { resolveUpdate(grace); });
  expect(observed.sale!.order.customer?.name).toBe('Grace Lovelace'); // as before: the record did change
  expect(savedToast()).toBeNull();
});

it('an address save in flight when a tender starts does not change the sale customer', async () => {
  await mount(); await pick();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  fireEvent.click(button('Edit Customer Address'));
  await screen.findByTestId('customer-save');
  fireEvent.change(screen.getByPlaceholderText('First name'), { target: { value: 'Grace' } });
  let resolveUpdate!: (customer: Customer) => void;
  updateCustomer.mockReturnValue(new Promise((resolve) => { resolveUpdate = resolve; }));
  await act(async () => { fireEvent.click(screen.getByTestId('customer-save')); });
  expect(updateCustomer).toHaveBeenCalledTimes(1);
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  await act(async () => { resolveUpdate({ ...stored, firstName: 'Grace', name: 'Grace Lovelace' }); });
  expect(observed.sale!.order.customer).toEqual(summary);
  expect(observed.sale!.stage.kind).toBe('tender');
  expect(screen.queryByTestId('customer-address-dialog')).toBeNull();
  expect(savedToast()).toBeNull();
  await act(async () => { observed.sale!.cancelTender(); });
  expect(button('Edit Customer Address')).toBeTruthy();
  expect(screen.queryByTestId('customer-address-dialog')).toBeNull();
  expect(savedToast()).toBeNull();
});

it('the address sheet opens over the products, away from the cart', async () => {
  await mount(); await pick();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  const side = () => screen.getByTestId('customer-address-dialog').getAttribute('data-side');
  fireEvent.click(button('Edit Customer Address'));
  expect(side()).toBe('left');
  fireEvent.click(screen.getByTestId('customer-address-close'));
  expect(screen.queryByTestId('customer-address-dialog')).toBeNull();
  fireEvent.click(screen.getByTestId('cart-settings-button'));
  fireEvent.click(screen.getByTestId('cart-settings-side-left'));
  fireEvent.click(screen.getByTestId('cart-settings-close'));
  fireEvent.click(button('Edit Customer Address'));
  expect(side()).toBe('right');
});

it('the dropdown is not open after a tender starts, and a cancelled tender does not reopen it', async () => {
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  open();
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  expect(observed.sale!.stage.kind).toBe('tender');
  expect(screen.queryByTestId('customer-dropdown')).toBeNull();
  await act(async () => { observed.sale!.cancelTender(); });
  expect(screen.queryByTestId('customer-dropdown')).toBeNull();
  expect(button('Customer: Guest')).toBeTruthy();
});

it('the Add new customer dialog closes when a tender starts and a late save leaves the sale customer alone', async () => {
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  fireEvent.click(screen.getByTestId('cart-add-menu'));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Add new customer' }));
  fireEvent.change(screen.getByPlaceholderText('email@example.com'), { target: { value: customer.email } });
  fireEvent.change(screen.getByPlaceholderText('First name'), { target: { value: 'Ada' } });
  let resolveCreate!: (created: Customer) => void;
  createCustomer.mockReturnValue(new Promise((resolve) => { resolveCreate = resolve; }));
  await act(async () => { fireEvent.click(screen.getByTestId('customer-save')); });
  expect(createCustomer).toHaveBeenCalledTimes(1);
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  expect(observed.sale!.stage.kind).toBe('tender');
  expect(screen.queryByTestId('new-customer-dialog')).toBeNull();
  await act(async () => { resolveCreate(customer); });
  expect(observed.sale!.order.customer).toBeNull();
  await act(async () => { observed.sale!.cancelTender(); });
  expect(screen.queryByTestId('new-customer-dialog')).toBeNull();
  expect(button('Customer: Guest')).toBeTruthy();
});
