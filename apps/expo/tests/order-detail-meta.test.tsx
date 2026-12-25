// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { orderReference } from '@tallyui/components';
import type { StoreOrder } from '@tallyui/core';
import { couponPricingBasis, createOrderBuilder, finalizeOrder, type PosOrder } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { OrderDetailSheet } from '../components/order-detail-sheet';
import { StoreOrderDetailSheet } from '../components/store-order-detail-sheet';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { saveCachedSettings, type StoreSettings } from '../lib/store-settings';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/outbox-context', async (original) => ({
  ...await original<typeof import('../lib/outbox-context')>(), useOutboxOrders: vi.fn(() => null),
}));
vi.mock('../lib/receipt-templates', async (original) => ({
  ...await original<typeof import('../lib/receipt-templates')>(), printSalePage: vi.fn(),
}));

const settings: StoreSettings = {
  storeName: 'Default Store', currency: 'EUR',
  location: { id: 'loc_1', name: 'European Warehouse', addressLine: 'Street 1, Copenhagen', countryCode: 'dk' },
};
const formatDate = (iso: string) => iso.slice(0, 10);

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  saveSession(localStorage, { baseUrl: 'https://store.test', email: 'admin@store.test', token: 'token' });
  saveCachedSettings(localStorage, 'https://store.test', settings);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function saleBuilder() {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
  return builder;
}

function paidSale(builder = saleBuilder()) {
  builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
  return finalizeOrder(builder.getSnapshot(), { capabilities: { orderCreate: 6 } });
}

function renderTill(order: PosOrder, cashierNames?: Readonly<Record<string, string>>) {
  render(<SessionProvider><OrderDetailSheet order={order} onClose={vi.fn()} formatDate={formatDate} onRetry={vi.fn()}
    onFlush={vi.fn()} cashierNames={cashierNames} /><PortalHost /></SessionProvider>);
}

it.each(['view', 'json'])('shows the till order number once as the dialog title above %s', async tab => {
  const order = paidSale(), name = `Order ${orderReference(order)}`;
  renderTill(order);
  fireEvent.click(await screen.findByTestId(`order-detail-tab-${tab}`));
  const title = within(screen.getByRole('dialog', { name })).getByText(name, { ignore: '[data-testid="order-detail-json"] *' });
  expect(title.closest('[role="tabpanel"]')).toBeNull();
  let fiber = Reflect.get(title, Object.keys(title).find(key => key.startsWith('__reactFiber$'))!).return;
  while (!fiber.memoizedProps?.className) fiber = fiber.return;
  expect(fiber.memoizedProps.className).not.toContain('sr-only');
});

it('shows the till date, store and cashier together without a separate cashier line', async () => {
  const order = { ...paidSale(), cashierRef: 'ann@store.test' };
  renderTill(order, { 'ann@store.test': 'Ann Archer' });
  expect((await screen.findByTestId('order-detail-meta')).textContent).toBe(
    [formatDate(order.createdAt), settings.storeName, 'Ann Archer'].join(' · ') + ' · ');
  expect(screen.queryByTestId('order-detail-cashier')).toBeNull();
});

it('shows only the date and store for a till sale without a cashier', async () => {
  const order = paidSale();
  renderTill(order);
  expect((await screen.findByTestId('order-detail-meta')).textContent).toBe(
    [formatDate(order.createdAt), settings.storeName].join(' · ') + ' · ');
});

it('shows the till coupon codes upper case on the discount row, as the cart does', async () => {
  const builder = saleBuilder();
  builder.applyOrderDiscount({ type: 'percentage', value: 10 });
  const snapshot = builder.getSnapshot();
  const lineId = snapshot.lineItems[0].id;
  builder.setCoupons(['CODE1', 'CODE2'], { kind: 'store-priced', basis: couponPricingBasis(snapshot),
    priced: new Map(['code1', 'code2'].map((code) => [code, { couponId: code, lines: [{ lineId, amountMinor: 100 }] }])) });
  renderTill(paidSale(builder));
  expect((await screen.findByTestId('order-detail-discount')).textContent).toContain('CODE1, CODE2');
});

it('strikes no price on a line without a discount in a till sale that mixes tax modes', async () => {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 200_000 } });
  const [shirt] = ([['Shirt', 4, 1623], ['Hat', 3, 393], ['Bag', 4, 1588]] as const).map(([name, quantity, amount]) =>
    builder.addLine({ productId: name, name, quantity, unitPrice: { amount, currency: 'EUR', taxInclusive: true } }));
  builder.applyLineDiscount(shirt, { type: 'percentage', value: 10 });
  renderTill(paidSale(builder));
  expect((await screen.findByTestId('order-detail-line-original-price-0')).textContent).toBe('€13.53');
  expect(screen.queryByTestId('order-detail-line-original-price-2')).toBeNull();
});

it('names the shipping method on the till shipping row', async () => {
  const builder = saleBuilder();
  builder.addShipping({ name: 'Standard Shipping', amountMinor: 500 });
  renderTill(paidSale(builder));
  expect((await screen.findByTestId('order-detail-shipping')).textContent).toContain('· Standard Shipping');
});

function storeOrder(): StoreOrder {
  return {
    id: 'order_1', reference: '1001', status: 'completed', placedAt: '2026-11-30T09:00:00.000Z', currency: 'EUR',
    pricesIncludeTax: false, customer: null, fees: [], taxLines: [], taxMinor: 0, refunds: [],
    lines: [{ id: 'shirt', name: 'Blue shirt', quantity: 1, subtotalMinor: 1200, subtotalTaxMinor: 0, totalMinor: 1000, taxMinor: 0 }],
    discountMinor: 200, discountTaxMinor: 0, coupons: [{ code: 'SAVE2', discountMinor: 200, discountTaxMinor: 0 }],
    shipping: [{ name: 'Courier', totalMinor: 500, taxMinor: 0 }], totalMinor: 1500,
    payments: [{ method: 'cash', amountMinor: 1500 }],
  };
}

function renderStore(order: StoreOrder, cashier?: string) {
  render(<SessionProvider><StoreOrderDetailSheet order={order} cashier={cashier} onClose={vi.fn()} formatDate={formatDate} /><PortalHost /></SessionProvider>);
}

it('shows the store order date and store, coupon code and shipping method', async () => {
  const order = storeOrder();
  renderStore(order);
  expect((await screen.findByTestId('order-detail-meta')).textContent).toBe(
    [formatDate(order.placedAt), settings.storeName].join(' · '));
  expect(screen.getByTestId('order-detail-discount').textContent).toContain('SAVE2');
  expect(screen.getByTestId('order-detail-shipping').textContent).toContain('· Courier');
});

it.each([['Ann Archer', ['Ann Archer']], ['—', []], [undefined, []]] as const)('a store order with cashier %s ends the meta line with it',
  async (cashier, tail) => {
    const order = storeOrder();
    renderStore(order, cashier);
    expect((await screen.findByTestId('order-detail-meta')).textContent).toBe(
      [formatDate(order.placedAt), settings.storeName, ...tail].join(' · '));
  });

it('omits empty shipping method names from the store shipping row', async () => {
  const order: StoreOrder = {
    id: 'order_1', reference: '1001', status: 'completed', placedAt: '2026-11-30T09:00:00.000Z', currency: 'EUR',
    pricesIncludeTax: false, customer: null, fees: [], taxLines: [], taxMinor: 0, refunds: [],
    lines: [], discountMinor: 0, discountTaxMinor: 0, coupons: [],
    shipping: [{ name: '', totalMinor: 0, taxMinor: 0 }, { name: 'Courier', totalMinor: 500, taxMinor: 0 }],
    totalMinor: 500, payments: [{ method: 'cash', amountMinor: 500 }],
  };
  render(<SessionProvider><StoreOrderDetailSheet order={order} onClose={vi.fn()} formatDate={formatDate} /><PortalHost /></SessionProvider>);
  const shipping = (await screen.findByTestId('order-detail-shipping')).textContent;
  expect(shipping).toContain('· Courier');
  expect(shipping).not.toContain(', ');
  expect(shipping).not.toContain('· ,');
});

it('till sale: the store name is the emphasised part and the POS badge ends the line', async () => {
  renderTill(paidSale());
  const row = await screen.findByTestId('order-detail-meta-row');
  expect(screen.getByTestId('order-detail-meta-emphasis').textContent).toBe('Default Store');
  const badge = screen.getByTestId('order-detail-pos');
  expect(row.lastElementChild).toBe(badge);
  expect(badge.getAttribute('aria-label')).toBe('Made at the POS');
  fireEvent.click(badge);
  expect(screen.getByTestId('order-detail-pos-text').textContent).toBe('POS Store');
});

it('store order made at a till carries the POS badge', async () => {
  renderStore({ ...storeOrder(), clientOrderId: 'till-sale-1' });
  expect(await screen.findByTestId('order-detail-pos')).toBeTruthy();
  expect(screen.getByTestId('order-detail-meta-emphasis').textContent).toBe('Default Store');
});

it('web store order has no POS badge', async () => {
  renderStore(storeOrder());
  expect((await screen.findByTestId('order-detail-meta-emphasis')).textContent).toBe('Default Store');
  expect(screen.queryByTestId('order-detail-pos')).toBeNull();
  expect(screen.queryByTestId('order-detail-meta-row')).toBeNull();
});

it('a missing store name drops the emphasised part', async () => {
  saveCachedSettings(localStorage, 'https://store.test', { ...settings, storeName: '' });
  const order = { ...paidSale(), cashierRef: 'ann@store.test' };
  renderTill(order, { 'ann@store.test': 'Ann Archer' });
  expect((await screen.findByTestId('order-detail-meta')).textContent).toBe(`${formatDate(order.createdAt)} · Ann Archer · `);
  expect(screen.queryByTestId('order-detail-meta-emphasis')).toBeNull();
  expect(screen.getByTestId('order-detail-pos')).toBeTruthy();
});

it('a missing store name drops the emphasised part on a store order', async () => {
  saveCachedSettings(localStorage, 'https://store.test', { ...settings, storeName: '' });
  const order = { ...storeOrder(), clientOrderId: 'till-sale-1' };
  renderStore(order);
  expect((await screen.findByTestId('order-detail-meta')).textContent).toBe(`${formatDate(order.placedAt)} · `);
  expect(screen.queryByTestId('order-detail-meta-emphasis')).toBeNull();
  expect(screen.getByTestId('order-detail-pos')).toBeTruthy();
});
