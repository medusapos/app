// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PortalHost } from '@tallyui/primitives';
import { formatMoney } from '@tallyui/core';
import { createOrderBuilder, finalizeOrder, UPDATE_UNSENDABLE, type PosOrder, type PosOrderSyncStatus } from '@tallyui/pos';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { saveCachedSettings, type StoreSettings } from '../lib/store-settings';
import { OrderDetailSheet } from '../components/order-detail-sheet';
import { LINES_REFUSAL_TEXT, SALE_BEFORE_2020_TEXT, TERMINAL_REFUSAL_TEXT } from '../lib/order-detail';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));

const settings: StoreSettings = {
  storeName: 'Default Store', currency: 'EUR',
  location: { id: 'loc_1', name: 'European Warehouse', addressLine: 'Street 1, Copenhagen', countryCode: 'dk' },
};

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
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('order detail Sync (row 10.3)', () => {
  function sale(syncStatus: PosOrderSyncStatus, code?: string): PosOrder {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
    builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
    builder.addPayment({ method: 'cash', amountMinor: 1200 });
    const order: PosOrder = { ...finalizeOrder(builder.getSnapshot()), syncStatus };
    return code ? { ...order, error: { code, message: 'Refused' } } : order;
  }
  const formatDate = (iso: string) => iso.slice(0, 10);
  function sheet(order: PosOrder | null, onRetry = vi.fn(async () => 1), onFlush = vi.fn(async () => {}), onRefresh?: (order: PosOrder) => Promise<boolean>) {
    return <SessionProvider><OrderDetailSheet order={order} onClose={vi.fn()} formatDate={formatDate} onRetry={onRetry}
      onFlush={onFlush} onRefresh={onRefresh} /><PortalHost /></SessionProvider>;
  }
  const disabled = (element: HTMLElement) => element.getAttribute('aria-disabled') === 'true';

  describe('order detail sync notices', () => {
    it('shows the customer note and payment reference exactly', async () => {
      const order = sale('applied');
      order.note = 'Gift wrap';
      order.payments[0].reference = 'ch_123';
      render(sheet(order));
      expect((await screen.findByTestId('order-detail-note-text')).textContent).toBe('Gift wrap');
      expect(screen.getByTestId(`order-detail-payment-reference-${order.payments[0].id}`).textContent).toBe('ch_123');
    });

    it('shows the refund due with its formatted amount', async () => {
      render(sheet({ ...sale('applied'), refundDueMinor: 300 }));
      const refundDue = await screen.findByTestId('order-detail-refund-due');
      expect(refundDue.textContent).toContain('Refund due');
      expect(refundDue.textContent).toContain(formatMoney({ amount: 300, currency: 'EUR' }));
    });

    it('omits note, refund due and payment references for a plain applied sale', async () => {
      render(sheet(sale('applied')));
      expect(await screen.findByTestId('order-detail')).toBeTruthy();
      expect(screen.queryByTestId('order-detail-note')).toBeNull();
      expect(screen.queryByTestId('order-detail-refund-due')).toBeNull();
      expect(screen.queryAllByTestId(/^order-detail-payment-reference-/)).toHaveLength(0);
    });

    it('shows the closure notice for an applied sale counted in a closed register', async () => {
      render(sheet({ ...sale('applied'), countedInClosureOf: 'reg_1' }));
      expect((await screen.findByTestId('order-detail-notices')).textContent)
        .toBe("Recorded after the register closed. Its payment is in that register's closure.");
    });

    it('has no notice text for an applied sale without notice fields', async () => {
      render(sheet(sale('applied')));
      expect((await screen.findByTestId('order-detail-notices')).textContent).toBe('');
    });

    it('the update-unsendable notice names the sheet\'s Sync button, not Retry', async () => {
      render(sheet(sale('pending', UPDATE_UNSENDABLE)));
      expect((await screen.findByTestId('order-detail-notices')).textContent)
        .toBe("The store can't accept this change yet. Ask the owner to update the POS plugin, then press Sync.");
    });
  });

  it('a pending sale pins Sync, Close and Receipt outside the scroll view, and pressing Sync flushes', async () => {
    const onRetry = vi.fn(async () => 1);
    const onFlush = vi.fn(async () => {});
    render(sheet(sale('pending'), onRetry, onFlush));
    const actions = within(await screen.findByTestId('order-detail-actions'));
    const sync = actions.getByTestId('order-detail-sync');
    expect(sync.textContent).toBe('Sync');
    expect(actions.getAllByRole('button')).toEqual([sync, actions.getByTestId('order-detail-close'), actions.getByTestId('order-detail-receipt')]);
    expect(within(screen.getByTestId('order-detail')).queryAllByTestId(/^order-detail-(sync|close|receipt)$/)).toHaveLength(0);
    await act(async () => { fireEvent.click(sync); });
    expect(onFlush).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('a rejected sale the outbox resends shows Sync, and pressing it requeues that sale', async () => {
    const onRetry = vi.fn(async () => 1);
    const onFlush = vi.fn(async () => {});
    const order = sale('rejected', 'store_configuration');
    render(sheet(order, onRetry, onFlush));
    await act(async () => { fireEvent.click(await screen.findByTestId('order-detail-sync')); });
    expect(screen.queryByTestId('order-detail-terminal-refusal')).toBeNull();
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledWith([order.id]);
    expect(onFlush).not.toHaveBeenCalled();
  });

  it('an admin-rejected sale shows no Sync, and keeps Close and Receipt', async () => {
    render(sheet({ ...sale('rejected'), error: {
      code: 'platform_error', message: 'Refused', data: { platformCode: 'TALLY_ADMIN_REJECTED' },
    } }));
    const actions = within(await screen.findByTestId('order-detail-actions'));
    expect(screen.queryByTestId('order-detail-sync')).toBeNull();
    expect(actions.getByTestId('order-detail-close')).toBeTruthy();
    expect(actions.getByTestId('order-detail-receipt')).toBeTruthy();
  });

  // TallyUI 6.24.0 refuses to requeue these sales; the app gives the reason.
  it.each(['tender_mismatch', 'overpaid', 'underpaid'])('a sale refused %s shows no Sync and the plain reason line', async (code) => {
    render(sheet(sale('rejected', code)));
    const actions = within(await screen.findByTestId('order-detail-actions'));
    expect(screen.queryByTestId('order-detail-sync')).toBeNull();
    expect(actions.getByTestId('order-detail-close')).toBeTruthy();
    expect(actions.getByTestId('order-detail-receipt')).toBeTruthy();
    expect(screen.getByTestId('order-detail-terminal-refusal').textContent).toBe(TERMINAL_REFUSAL_TEXT);
    expect(screen.getByTestId('order-detail-terminal-refusal').getAttribute('role')).toBe('alert');
  });

  it('a sale refused invalid_quantity shows no Sync and explains the refused lines', async () => {
    render(sheet(sale('rejected', 'invalid_quantity')));
    expect((await screen.findByTestId('order-detail-terminal-refusal')).textContent).toBe(LINES_REFUSAL_TEXT);
    expect(screen.queryByTestId('order-detail-sync')).toBeNull();
  });

  it('a sale refused for its time shows the reason and keeps Sync', async () => {
    render(sheet({ ...sale('rejected'), createdAt: '2019-06-01T10:00:00.000Z', error: {
      code: 'invalid_payload', message: 'createdAt must be a time from 2020-01-01T00:00:00Z to 2026-12-31T09:00:00Z',
    } }));
    const line = await screen.findByTestId('order-detail-terminal-refusal');
    expect(line.textContent).toBe(SALE_BEFORE_2020_TEXT);
    expect(screen.getByTestId('order-detail-sync')).toBeTruthy();
  });

  it('an applied sale shows no Sync, and keeps Close and Receipt', async () => {
    render(sheet(sale('applied')));
    const actions = within(await screen.findByTestId('order-detail-actions'));
    expect(actions.getByTestId('order-detail-close')).toBeTruthy();
    expect(actions.getByTestId('order-detail-receipt')).toBeTruthy();
    expect(screen.queryByTestId('order-detail-sync')).toBeNull();
  });

  describe('with a refresh handler', () => {
    const stored = (syncStatus: PosOrderSyncStatus = 'applied'): PosOrder => ({ ...sale(syncStatus), serverRefs: { orderId: 'order_1', totalMinor: 1200 } });
    let answer!: (refreshed: boolean) => void;
    const onRefresh = vi.fn((_order: PosOrder) => new Promise<boolean>(resolve => { answer = resolve; }));
    afterEach(() => { vi.useRealTimers(); onRefresh.mockClear(); });

    it('Sync reads an applied sale, waits for the answer and shows a failure for six seconds', async () => {
      const [onRetry, onFlush, order] = [vi.fn(async () => 1), vi.fn(async () => {}), stored()];
      render(sheet(order, onRetry, onFlush, onRefresh));
      const sync = await screen.findByTestId('order-detail-sync');
      vi.useFakeTimers();
      fireEvent.click(sync);
      expect(onRefresh).toHaveBeenCalledExactlyOnceWith(order);
      expect(disabled(sync)).toBe(true);
      await act(async () => answer(false));
      expect(disabled(sync)).toBe(false);
      act(() => { vi.advanceTimersByTime(5_999); });
      expect(screen.getByTestId('order-sync-failed').textContent)
        .toBe("Couldn't refresh this order.The copy on this device is unchanged. Check your connection and try again.");
      act(() => { vi.advanceTimersByTime(1); });
      expect(screen.queryByTestId('order-sync-failed')).toBeNull();
      for (const send of [onRetry, onFlush]) expect(send).not.toHaveBeenCalled();
    });

    it.each([['another sale is open', stored()], ['the sheet is closed', null]])('drops an answer that arrives when %s', async (_name, next) => {
      const order = stored();
      const { rerender } = render(sheet(order, undefined, undefined, onRefresh));
      fireEvent.click(await screen.findByTestId('order-detail-sync'));
      rerender(sheet(next, undefined, undefined, onRefresh));
      await act(async () => answer(false));
      rerender(sheet(next ?? order, undefined, undefined, onRefresh));
      expect(screen.queryByTestId('order-sync-failed')).toBeNull();
      expect(disabled(screen.getByTestId('order-detail-sync'))).toBe(false);
    });

    it('a pending sale still sends and does not refresh', async () => {
      const onFlush = vi.fn(async () => {});
      render(sheet(stored('pending'), undefined, onFlush, onRefresh));
      await act(async () => { fireEvent.click(await screen.findByTestId('order-detail-sync')); });
      expect([onFlush, onRefresh].map(fn => fn.mock.calls.length)).toEqual([1, 0]);
    });

    it('a refused sale, which the store never saved, still shows no Sync', async () => {
      render(sheet(sale('rejected', 'tender_mismatch'), undefined, undefined, onRefresh));
      expect(await screen.findByTestId('order-detail-actions')).toBeTruthy();
      expect(screen.queryByTestId('order-detail-sync')).toBeNull();
    });
  });

  it('Sync is disabled while the send is in flight, and enabled again after it', async () => {
    let resolve!: () => void;
    const onFlush = vi.fn(() => new Promise<void>((done) => { resolve = done; }));
    render(sheet(sale('pending'), undefined, onFlush));
    const actions = within(await screen.findByTestId('order-detail-actions'));
    const sync = actions.getByTestId('order-detail-sync');
    expect(disabled(sync)).toBe(false);
    await act(async () => { fireEvent.click(sync); });
    expect(disabled(screen.getByTestId('order-detail-sync'))).toBe(true);
    await act(async () => { resolve(); });
    expect(disabled(screen.getByTestId('order-detail-sync'))).toBe(false);
  });

  it('the open sheet drops Sync once the sale is applied', async () => {
    const order = sale('pending');
    const { rerender } = render(sheet(order));
    expect(await screen.findByTestId('order-detail-sync')).toBeTruthy();
    rerender(sheet({ ...order, syncStatus: 'applied' }));
    expect(screen.queryByTestId('order-detail-sync')).toBeNull();
    expect(screen.getByTestId('order-detail-close')).toBeTruthy();
  });
});
