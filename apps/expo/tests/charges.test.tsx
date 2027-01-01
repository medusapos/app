// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { type PosOrder } from '@tallyui/pos';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
import { openOrderStore } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { sessionFixture } from './session-fixture';
import { fetchStoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { pickMethod, take, tenderBalance } from './tender-pane';
import { setWindowWidth } from './window-width';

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
const record = vi.fn(async (_order: PosOrder) => {});
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
function openMenu(name?: string) {
  fireEvent.click(screen.getByTestId('cart-add-menu'));
  if (name) fireEvent.click(screen.getByRole('menuitem', { name }));
}
beforeEach(async () => {
  setWindowWidth(1280);
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  const session = { baseUrl: `https://charges-${crypto.randomUUID()}.test`, email: 'admin@store.test', token: 'jwt',
    capabilities: { orderCreate: 5, taxRounding: { granularity: 'per_order' as const, mode: 'half_away_from_zero' as const },
      lineTax: { none: false, classes: false } } };
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
  capabilities.mockResolvedValue(session.capabilities);
  // Inclusive prices make a €2.00 charge increase the payable total by €2.00.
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
  record.mockReset().mockResolvedValue(undefined);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, record, state: { pending: 0, sending: false },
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
async function totalMinor() {
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  // TallyUI 4.0.0's tender pane heads an unpaid sale "To pay", its balance the large entry figure.
  expect(screen.getByTestId('tender-headline').textContent).toBe('To paySplit');
  const amount = Math.round(Number(tenderBalance()!.match(/(\d+\.\d{2})\D*$/)![1]) * 100);
  click('Back');
  return amount;
}

it('offers Add Fee when the store accepts order.create 5', async () => {
  await start();
  openMenu();
  expect(screen.getByRole('menuitem', { name: 'Add Fee' })).toBeTruthy();
});

it('hides Add Fee from a store below order.create 5', async () => {
  const context = vi.mocked(useSession).getMockImplementation()!();
  const session = { ...context.session!, capabilities: { ...context.session!.capabilities, orderCreate: 4 } };
  vi.mocked(useSession).mockReturnValue({ ...context, session });
  capabilities.mockResolvedValue(session.capabilities);
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  openMenu();
  expect(screen.queryByRole('menuitem', { name: 'Add Fee' })).toBeNull();
});

it('a fee added at the till shows in the cart and raises the total', async () => {
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  const before = await totalMinor();
  openMenu('Add Fee');
  const form = within(screen.getByTestId('charge-form'));
  fireEvent.change(form.getByLabelText('Fee Name'), { target: { value: 'Gift wrap' } });
  fireEvent.change(form.getByLabelText('Amount'), { target: { value: '2.00' } });
  fireEvent.click(form.getByRole('button', { name: 'Add to Cart' }));
  expect(screen.getByTestId('cart-fee-0').textContent).toContain('Gift wrap');
  expect(await totalMinor()).toBe(before + 200);
  // TallyUI 4.0.0's CartLineStrip (v2's line strip): pressing the fee's total opens its Edit and Remove.
  click(/^Gift wrap, .*actions$/);
  click('Remove Gift wrap');
  expect(screen.queryByTestId('cart-fee-0')).toBeNull();
  expect(await totalMinor()).toBe(before);
}, 15000);

it('a 10% fee on an inclusive store adds 10% of the cart', async () => {
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  const before = await totalMinor();
  openMenu('Add Fee');
  const form = within(screen.getByTestId('charge-form'));
  fireEvent.click(form.getByTestId('charge-form-unit-percent'));
  fireEvent.change(form.getByLabelText('Fee Name'), { target: { value: 'Service' } });
  fireEvent.change(form.getByLabelText('Amount'), { target: { value: '10' } });
  fireEvent.click(form.getByRole('button', { name: 'Add to Cart' }));
  expect(screen.getByTestId('cart-fee-0').textContent).toContain('Service');
  expect(screen.getByTestId('cart-fee-0').textContent).toContain('1.92');
  expect(await totalMinor()).toBe(before + 192);
}, 15000);

it('a 10% fee on an exclusive store is 10% of the net cart, taxed', async () => {
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  expect(await totalMinor()).toBe(2400);
  openMenu('Add Fee');
  const form = within(screen.getByTestId('charge-form'));
  fireEvent.click(form.getByTestId('charge-form-unit-percent'));
  fireEvent.change(form.getByLabelText('Fee Name'), { target: { value: 'Service' } });
  fireEvent.change(form.getByLabelText('Amount'), { target: { value: '10' } });
  fireEvent.click(form.getByRole('button', { name: 'Add to Cart' }));
  expect(await totalMinor()).toBe(2640);
}, 15000);

it('a percent fee follows the cart when a line changes', async () => {
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  openMenu('Add Fee');
  const form = within(screen.getByTestId('charge-form'));
  fireEvent.click(form.getByTestId('charge-form-unit-percent'));
  fireEvent.change(form.getByLabelText('Fee Name'), { target: { value: 'Service' } });
  fireEvent.change(form.getByLabelText('Amount'), { target: { value: '10' } });
  fireEvent.click(form.getByRole('button', { name: 'Add to Cart' }));
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  expect(screen.getByTestId('cart-fee-0').textContent).toContain('3.84');
  expect(await totalMinor()).toBe(2 * 1920 + 384);
}, 15000);

it('only Add Fee offers %, and no charge offers Amount includes tax', async () => {
  await start();
  for (const kind of ['Add Fee', 'Add Shipping', 'Add Miscellaneous Product']) {
    openMenu(kind);
    const form = within(screen.getByTestId('charge-form'));
    expect(form.queryByTestId('charge-form-unit-percent') !== null).toBe(kind === 'Add Fee');
    expect(screen.queryByText(/includes tax/i)).toBeNull();
    fireEvent.keyDown(form.getByLabelText(kind === 'Add Miscellaneous Product' ? 'Price' : 'Amount'), { key: 'Escape' });
  }
});

it("an exclusive store's fee added with Amount Includes Tax on adds its amount as entered", async () => {
  const context = vi.mocked(useSession).getMockImplementation()!();
  const session = { ...context.session!, capabilities: { ...context.session!.capabilities!, chargeTaxMode: true } };
  vi.mocked(useSession).mockReturnValue({ ...context, session });
  capabilities.mockResolvedValue(session.capabilities);
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  expect(await totalMinor()).toBe(2400);
  for (const [amount, total] of [['1.25', 2525], ['1.00', 2650]] as const) {
    openMenu('Add Fee');
    const form = within(screen.getByTestId('charge-form'));
    fireEvent.change(form.getByLabelText('Amount'), { target: { value: amount } });
    const includesTax = form.getByRole('switch', { name: 'Amount Includes Tax' });
    expect(includesTax.getAttribute('aria-checked')).toBe('false');
    if (amount === '1.25') {
      fireEvent.click(includesTax);
      expect(includesTax.getAttribute('aria-checked')).toBe('true');
    }
    fireEvent.click(form.getByRole('button', { name: 'Add to Cart' }));
    expect(await totalMinor()).toBe(total);
  }
}, 15000);

it("an inclusive store's shipping added with Amount Includes Tax off is taxed on top", async () => {
  const context = vi.mocked(useSession).getMockImplementation()!();
  const session = { ...context.session!, capabilities: { ...context.session!.capabilities!, chargeTaxMode: true } };
  vi.mocked(useSession).mockReturnValue({ ...context, session });
  capabilities.mockResolvedValue(session.capabilities);
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  expect(await totalMinor()).toBe(1920);
  openMenu('Add Shipping');
  const form = within(screen.getByTestId('charge-form'));
  fireEvent.change(form.getByLabelText('Amount'), { target: { value: '2.00' } });
  const includesTax = form.getByRole('switch', { name: 'Amount Includes Tax' });
  expect(includesTax.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(includesTax);
  expect(includesTax.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(form.getByRole('button', { name: 'Add to Cart' }));
  expect(await totalMinor()).toBe(2170);
}, 15000);

it('with chargeTaxMode, Add Fee and Add Shipping show Amount Includes Tax and Miscellaneous Product does not', async () => {
  const context = vi.mocked(useSession).getMockImplementation()!();
  const session = { ...context.session!, capabilities: { ...context.session!.capabilities!, chargeTaxMode: true } };
  vi.mocked(useSession).mockReturnValue({ ...context, session });
  capabilities.mockResolvedValue(session.capabilities);
  await start();
  for (const kind of ['Add Fee', 'Add Shipping', 'Add Miscellaneous Product']) {
    openMenu(kind);
    const form = within(screen.getByTestId('charge-form'));
    expect(form.queryByRole('switch', { name: 'Amount Includes Tax' }) !== null).toBe(kind !== 'Add Miscellaneous Product');
    fireEvent.keyDown(form.getByLabelText(kind === 'Add Miscellaneous Product' ? 'Price' : 'Amount'), { key: 'Escape' });
  }
});

it("without chargeTaxMode a fee's Edit offers no Amount Includes Tax", async () => {
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  openMenu('Add Fee');
  const form = within(screen.getByTestId('charge-form'));
  fireEvent.change(form.getByLabelText('Fee Name'), { target: { value: 'Gift wrap' } });
  fireEvent.change(form.getByLabelText('Amount'), { target: { value: '2.00' } });
  fireEvent.click(form.getByRole('button', { name: 'Add to Cart' }));
  click(/^Gift wrap, .*actions$/);
  click('Edit Gift wrap');
  expect(within(screen.getByTestId('charge-form')).queryByRole('switch', { name: 'Amount Includes Tax' })).toBeNull();
});

it("an inclusive store's fee added with Amount Includes Tax off is taxed on top", async () => {
  const context = vi.mocked(useSession).getMockImplementation()!();
  const session = { ...context.session!, capabilities: { ...context.session!.capabilities!, chargeTaxMode: true } };
  vi.mocked(useSession).mockReturnValue({ ...context, session });
  capabilities.mockResolvedValue(session.capabilities);
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  expect(await totalMinor()).toBe(1920);
  openMenu('Add Fee');
  const form = within(screen.getByTestId('charge-form'));
  fireEvent.change(form.getByLabelText('Amount'), { target: { value: '2.00' } });
  const includesTax = form.getByRole('switch', { name: 'Amount Includes Tax' });
  expect(includesTax.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(includesTax);
  expect(includesTax.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(form.getByRole('button', { name: 'Add to Cart' }));
  expect(await totalMinor()).toBe(2170);
}, 15000);

it("an exclusive store's shipping follows Amount Includes Tax in both states", async () => {
  const context = vi.mocked(useSession).getMockImplementation()!();
  const session = { ...context.session!, capabilities: { ...context.session!.capabilities!, chargeTaxMode: true } };
  vi.mocked(useSession).mockReturnValue({ ...context, session });
  capabilities.mockResolvedValue(session.capabilities);
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  expect(await totalMinor()).toBe(2400);
  for (const [amount, total] of [['1.25', 2525], ['1.00', 2650]] as const) {
    openMenu('Add Shipping');
    const form = within(screen.getByTestId('charge-form'));
    fireEvent.change(form.getByLabelText('Amount'), { target: { value: amount } });
    const includesTax = form.getByRole('switch', { name: 'Amount Includes Tax' });
    expect(includesTax.getAttribute('aria-checked')).toBe('false');
    if (amount === '1.25') {
      fireEvent.click(includesTax);
      expect(includesTax.getAttribute('aria-checked')).toBe('true');
    }
    fireEvent.click(form.getByRole('button', { name: 'Add to Cart' }));
    expect(await totalMinor()).toBe(total);
  }
}, 15000);

it("without chargeTaxMode an exclusive store's fee has no switch and is booked in the order's mode", async () => {
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  await start();
  fireEvent.click(screen.getByTestId('product-tile-Shirt'));
  expect(await totalMinor()).toBe(2400);
  openMenu('Add Fee');
  const form = within(screen.getByTestId('charge-form'));
  expect(screen.queryByText(/includes tax/i)).toBeNull();
  expect(form.queryByRole('switch', { name: 'Amount Includes Tax' })).toBeNull();
  fireEvent.change(form.getByLabelText('Fee Name'), { target: { value: 'Gift wrap' } });
  fireEvent.change(form.getByLabelText('Amount'), { target: { value: '1.00' } });
  fireEvent.click(form.getByRole('button', { name: 'Add to Cart' }));
  expect(await totalMinor()).toBe(2525);
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  pickMethod('external');
  await act(async () => { take(); });
  const order = record.mock.calls[0][0];
  expect(order.fees).toHaveLength(1);
  const fee = order.fees![0];
  expect(fee).not.toHaveProperty('entered');
  expect(fee).not.toHaveProperty('amountIncludesTax');
  expect(order.pricesIncludeTax).toBe(false);
}, 15000);
