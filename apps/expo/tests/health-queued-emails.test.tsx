// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { medusaProductTraits } from '@tallyui/connector-medusa';
import { QueuedEmailsPanel } from '../components/health-queued-emails';
import { publishCatalogue, withdrawCatalogue, type CatalogueSnapshot } from '../lib/catalogue-snapshot';
import { receiptEmailQueueKey, type QueuedReceiptEmail } from '../lib/receipt-email-queue';

const { emailReceipt, findOne, online } = vi.hoisted(() => ({
  emailReceipt: vi.fn(async () => {}), findOne: vi.fn(), online: vi.fn(),
}));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: () => ({
  recent: [{ id: 'local-sale', serverRefs: { displayId: '1042' } }], orders: { findOne },
}) }));
vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: online }));
vi.mock('../lib/pos-connector', async original => ({ ...await original<typeof import('../lib/pos-connector')>(),
  createPosConnector: () => ({ id: 'medusa', emailReceipt }),
}));

const session = { baseUrl: 'https://store.test', email: 'admin@store.test', token: 'token' };
const pending: QueuedReceiptEmail = { saleId: 'local-sale', email: 'ada@example.com', status: 'pending', attempts: 2, queuedAt: 1000, nextAttemptAt: 0 };
const failed: QueuedReceiptEmail = { ...pending, saleId: 'sale-12345678', status: 'failed', queuedAt: 500, lastError: 'Invalid address' };
const id = (part: string, row: QueuedReceiptEmail) => `db-queued-email-${part}-${row.saleId}-${row.queuedAt}`;
function mount(...rows: QueuedReceiptEmail[]) {
  localStorage.setItem(receiptEmailQueueKey(session.baseUrl), JSON.stringify(rows));
  render(<QueuedEmailsPanel session={session} onUnauthorized={vi.fn()} />);
}
beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value), removeItem: (key: string) => data.delete(key) });
  vi.spyOn(Date, 'now').mockReturnValue(181_000);
  online.mockReturnValue(false);
});
afterEach(() => { cleanup(); withdrawCatalogue('health'); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks(); });

it('renders no panel for an empty queue', () => {
  mount();
  expect(screen.queryByTestId('db-queued-emails')).toBeNull();
});

it('shows the waiting notice, store order number, elapsed time and tries', () => {
  mount(pending);
  const notice = within(screen.getByRole('status'));
  expect(notice.getByText('1 receipt email waiting to go out')).toBeTruthy();
  expect(notice.getByText('These are waiting for another send attempt. They may be retried automatically while this device can reach your store, but delivery is not guaranteed.')).toBeTruthy();
  const row = within(screen.getByTestId(id('row', pending)));
  expect(row.getByText('ada@example.com · #1042')).toBeTruthy();
  expect(row.getByTestId(id('pending', pending)).textContent).toBe('waiting');
  expect(row.getByText('queued 3 min · 2 tries')).toBeTruthy();
  expect(row.queryByTestId(id('retry', pending))).toBeNull();
  expect(row.getByTestId(id('remove', pending)).textContent).toBe('Remove');
});

it('shows the failed alert, reason, fallback order number and retry action, oldest first', () => {
  mount(pending, failed);
  const notice = within(screen.getByRole('alert'));
  expect(notice.getByText('2 receipt emails waiting to go out')).toBeTruthy();
  expect(notice.getByText('1 of these could not be sent and has stopped trying. Review the reason below, then remove it or send it again.')).toBeTruthy();
  const rows = screen.getAllByTestId(/^db-queued-email-row-/);
  expect(rows[0]).toBe(screen.getByTestId(id('row', failed)));
  const row = within(rows[0]);
  expect(row.getByText('ada@example.com · order 12345678')).toBeTruthy();
  expect(row.getByText('Invalid address')).toBeTruthy();
  expect(row.getByTestId(id('failed', failed)).textContent).toBe('failed');
  expect(row.getByTestId(id('retry', failed)).textContent).toBe('Send again');
});

it('holds a pending email while the store is offline and sends it once when the pull recovers', async () => {
  online.mockReturnValue(true);
  const snapshot: CatalogueSnapshot = { owner: 'health', baseUrl: session.baseUrl, pullState: 'offline',
    status: 'ready', products: [], traits: medusaProductTraits, currency: 'EUR' };
  publishCatalogue(snapshot);
  findOne.mockReturnValue({ exec: async () => ({ id: pending.saleId, serverRefs: { orderId: 'server-17' } }) });
  mount(pending);
  await act(async () => {});
  expect(emailReceipt).not.toHaveBeenCalled();
  expect(screen.getByTestId(id('pending', pending))).toBeTruthy();
  await act(async () => { publishCatalogue({ ...snapshot, pullState: 'synced' }); });
  expect(emailReceipt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ baseUrl: session.baseUrl }), 'server-17', pending.email, { clientEmailId: undefined });
  expect(screen.queryByTestId('db-queued-emails')).toBeNull();
});

it('sends a pending email while another store is offline', async () => {
  online.mockReturnValue(true);
  publishCatalogue({ owner: 'health', baseUrl: 'https://other.test', pullState: 'offline',
    status: 'ready', products: [], traits: medusaProductTraits, currency: 'EUR' });
  findOne.mockReturnValue({ exec: async () => ({ id: pending.saleId, serverRefs: { orderId: 'server-17' } }) });
  mount(pending);
  await act(async () => {});
  expect(emailReceipt).toHaveBeenCalledTimes(1);
});

it('sends a failed row again using its server order id', async () => {
  online.mockReturnValue(true);
  findOne.mockReturnValue({ exec: async () => ({ id: failed.saleId, serverRefs: { orderId: 'server-17' } }) });
  mount(failed);
  await act(async () => {});
  expect(emailReceipt).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId(id('retry', failed)));
  expect(screen.getByTestId(id('pending', failed)).textContent).toBe('waiting');
  await act(async () => {});
  expect(findOne).toHaveBeenCalledWith(failed.saleId);
  expect(emailReceipt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ baseUrl: session.baseUrl }), 'server-17', failed.email, { clientEmailId: undefined });
});

it('sends a failed row again with the id it was first sent with', async () => {
  online.mockReturnValue(true);
  mount({ ...failed, orderId: 'server-17', clientEmailId: 'press-1' });
  fireEvent.click(screen.getByTestId(id('retry', failed)));
  await act(async () => {});
  expect(emailReceipt).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'server-17', failed.email, { clientEmailId: 'press-1' });
});

it('keeps the removal toast visible after the last row is gone', () => {
  mount(pending);
  fireEvent.click(screen.getByTestId(id('remove', pending)));
  expect(screen.queryByTestId('db-queued-emails')).toBeNull();
  expect(screen.getByTestId('db-queued-emails-toast').textContent).toBe('Removed from the queue.');
});
