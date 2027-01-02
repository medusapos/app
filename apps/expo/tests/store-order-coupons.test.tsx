// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerCapabilities, StoreOrder } from '@tallyui/core';
import { PortalHost } from '@tallyui/primitives';
import { StoreOrderDetailSheet } from '../components/store-order-detail-sheet';
import type { Session } from '../lib/session';

const { sessionState } = vi.hoisted(() => ({ sessionState: { session: null as Session | null } }));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/session-context', () => ({ useSession: () => sessionState }));
vi.mock('../lib/outbox-context', async (original) => ({
  ...await original<typeof import('../lib/outbox-context')>(), useOutboxOrders: vi.fn(() => null),
}));

const fetchMock = vi.fn();
beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const order = (coupons: StoreOrder['coupons'] = []): StoreOrder => ({
  id: 'order_1', reference: '1001', status: 'completed', placedAt: '2026-12-11T09:00:00.000Z', currency: 'EUR',
  pricesIncludeTax: false, customer: null, fees: [], taxLines: [], taxMinor: 0, refunds: [],
  lines: [{ id: 'shirt', name: 'Blue shirt', quantity: 1, subtotalMinor: 1200, subtotalTaxMinor: 0, totalMinor: 1100, taxMinor: 0 }],
  discountMinor: 100, discountTaxMinor: 0, coupons, shipping: [], totalMinor: 1100, payments: [{ method: 'cash', amountMinor: 1100 }],
});

function renderSheet(pluginContract: number, storeOrder: StoreOrder, fulfilment?: string) {
  sessionState.session = { baseUrl: 'https://store.test', email: 'a@store.test', token: 't',
    capabilities: { orderCreate: 1, pluginContract } as ServerCapabilities };
  render(<><StoreOrderDetailSheet order={storeOrder} fulfilment={fulfilment} onClose={vi.fn()} formatDate={(iso) => iso} /><PortalHost /></>);
  return within(screen.getByTestId('store-order-detail-sheet'));
}

describe("a store order's Discount chip reads the order's coupons (TallyUI#1674)", () => {
  it('shows upper-cased codes in order without fetching', () => {
    const sheet = renderSheet(22, order([
      { code: 'save1', discountMinor: 50, discountTaxMinor: 0 },
      { code: 'Spring', discountMinor: 50, discountTaxMinor: 0 },
    ]));
    expect(sheet.getByText('SAVE1, SPRING')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows Discount without a chip or a request for empty coupons on contract 22', () => {
    const sheet = renderSheet(22, order([]));
    expect(sheet.getByText('Discount')).toBeTruthy();
    expect(sheet.queryByText(/save1/i)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows a single coupon on contract 2', () => {
    const sheet = renderSheet(2, order([{ code: 'OWN10', discountMinor: 100, discountTaxMinor: 0 }]));
    expect(sheet.getByText('OWN10')).toBeTruthy();
  });
});

describe('the Shipping row says how far a web order is', () => {
  const shipped = (name: string, extra: Partial<StoreOrder> = {}): StoreOrder =>
    ({ ...order(), shipping: [{ name, totalMinor: 500, taxMinor: 0 }], totalMinor: 1600, ...extra });
  it.each([
    ['after the method', shipped('Courier'), 'delivered', 'Shipping· Courier · Delivered€5.00'],
    ['alone without a method name', shipped(''), 'not_fulfilled', 'Shipping· Not fulfilled€5.00'],
    ['not before it is read', shipped('Courier'), undefined, 'Shipping· Courier€5.00'],
    ['not on a till sale', shipped('Courier', { clientOrderId: 'sale1' }), 'not_fulfilled', 'Shipping· Courier€5.00'],
    ['not on a canceled order', shipped('Courier', { status: 'canceled' }), 'not_fulfilled', 'Shipping· Courier€5.00'],
  ])('%s', (_name, storeOrder, status, text) => {
    expect(renderSheet(22, storeOrder, status).getByTestId('order-detail-shipping').textContent).toBe(text);
  });
});
