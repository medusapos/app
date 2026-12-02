// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { StoreOrder } from '@tallyui/core';
import { couponPricingBasis, createOrderBuilder, finalizeOrder, type PosOrder } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { OrderDetailSheet } from '../components/order-detail-sheet';
import { StoreOrderDetailSheet } from '../components/store-order-detail-sheet';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { saveCachedSettings, type StoreSettings } from '../lib/store-settings';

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

it('shows the till date, store and cashier together without a separate cashier line', async () => {
  const order = { ...paidSale(), cashierRef: 'ann@store.test' };
  renderTill(order, { 'ann@store.test': 'Ann Archer' });
  expect((await screen.findByTestId('order-detail-meta')).textContent).toBe(
    [formatDate(order.createdAt), settings.storeName, 'Ann Archer'].join(' · '));
  expect(screen.queryByTestId('order-detail-cashier')).toBeNull();
});

it('shows only the date and store for a till sale without a cashier', async () => {
  const order = paidSale();
  renderTill(order);
  expect((await screen.findByTestId('order-detail-meta')).textContent).toBe(
    [formatDate(order.createdAt), settings.storeName].join(' · '));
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

it('names the shipping method on the till shipping row', async () => {
  const builder = saleBuilder();
  builder.addShipping({ name: 'Standard Shipping', amountMinor: 500 });
  renderTill(paidSale(builder));
  expect((await screen.findByTestId('order-detail-shipping')).textContent).toContain('· Standard Shipping');
});

it('shows the store order date and store, coupon code and shipping method', async () => {
  const order: StoreOrder = {
    id: 'order_1', reference: '1001', status: 'completed', placedAt: '2026-11-30T09:00:00.000Z', currency: 'EUR',
    pricesIncludeTax: false, customer: null, fees: [], taxLines: [], taxMinor: 0, refunds: [],
    lines: [{ id: 'shirt', name: 'Blue shirt', quantity: 1, subtotalMinor: 1200, subtotalTaxMinor: 0, totalMinor: 1000, taxMinor: 0 }],
    discountMinor: 200, discountTaxMinor: 0, coupons: [{ code: 'SAVE2', discountMinor: 200, discountTaxMinor: 0 }],
    shipping: [{ name: 'Courier', totalMinor: 500, taxMinor: 0 }], totalMinor: 1500,
    payments: [{ method: 'cash', amountMinor: 1500 }],
  };
  render(<SessionProvider><StoreOrderDetailSheet order={order} onClose={vi.fn()} formatDate={formatDate} /><PortalHost /></SessionProvider>);
  expect((await screen.findByTestId('order-detail-meta')).textContent).toBe(
    [formatDate(order.placedAt), settings.storeName].join(' · '));
  expect(screen.getByTestId('order-detail-discount').textContent).toContain('SAVE2');
  expect(screen.getByTestId('order-detail-shipping').textContent).toContain('· Courier');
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
