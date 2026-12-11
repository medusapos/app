// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerCapabilities, StoreOrder } from '@tallyui/core';
import { PortalHost } from '@tallyui/primitives';
import { StoreOrderDetailSheet } from '../components/store-order-detail-sheet';
import type { Session } from '../lib/session';

const { sessionState } = vi.hoisted(() => ({ sessionState: { session: null as Session | null } }));
vi.mock('../lib/session-context', () => ({ useSession: () => sessionState }));
vi.mock('../lib/outbox-context', async (original) => ({
  ...await original<typeof import('../lib/outbox-context')>(), useOutboxOrders: vi.fn(() => null),
}));

const fetchMock = vi.fn();
beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// A web order read through the connector, which reads no coupons (TallyUI#1674).
const order = (coupons: StoreOrder['coupons'] = []): StoreOrder => ({
  id: 'order_1', reference: '1001', status: 'completed', placedAt: '2026-12-11T09:00:00.000Z', currency: 'EUR',
  pricesIncludeTax: false, customer: null, fees: [], taxLines: [], taxMinor: 0, refunds: [],
  lines: [{ id: 'shirt', name: 'Blue shirt', quantity: 1, subtotalMinor: 1200, subtotalTaxMinor: 0, totalMinor: 1100, taxMinor: 0 }],
  discountMinor: 100, discountTaxMinor: 0, coupons, shipping: [], totalMinor: 1100, payments: [{ method: 'cash', amountMinor: 1100 }],
});
const page = { orders: [{ id: 'order_1', coupons: [{ code: 'save1', discountMinor: 100, discountTaxMinor: 0 }] }] };

function renderSheet(pluginContract: number, storeOrder: StoreOrder) {
  sessionState.session = { baseUrl: 'https://store.test', email: 'a@store.test', token: 't',
    capabilities: { orderCreate: 1, pluginContract } as ServerCapabilities };
  render(<><StoreOrderDetailSheet order={storeOrder} onClose={vi.fn()} formatDate={(iso) => iso} /><PortalHost /></>);
  return within(screen.getByTestId('store-order-detail-sheet'));
}

describe("a store order's Discount chip (A8 stopgap, TallyUI#1674)", () => {
  it("contract 3+ reads the order's codes from /tally/v1/orders once and shows them upper-cased", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => page });
    const sheet = renderSheet(22, order());
    expect(await sheet.findByText('SAVE1')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.pathname).toBe('/tally/v1/orders');
    expect(Object.fromEntries(url.searchParams)).toEqual({ ids: 'order_1', page: '1', perPage: '1', allChannels: 'true' });
  });

  it('contract 2 makes no request and shows no chip', async () => {
    const sheet = renderSheet(2, order());
    await sheet.findByText('Discount');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sheet.queryByText(/save1/i)).toBeNull();
  });

  it("an order's own coupons are shown with no request", async () => {
    const sheet = renderSheet(22, order([{ code: 'OWN10', discountMinor: 100, discountTaxMinor: 0 }]));
    expect(await sheet.findByText('OWN10')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a failed read shows no chip', async () => {
    fetchMock.mockRejectedValue(new TypeError('offline'));
    const sheet = renderSheet(22, order());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await sheet.findByText('Discount');
    expect(sheet.queryByText(/save1/i)).toBeNull();
  });
});
