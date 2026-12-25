// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OrderEdit, StoreOrder } from '@tallyui/core';
import { createOrderBuilder, finalizeOrder } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { OrderDetailSheet } from '../components/order-detail-sheet';
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/session-context', () => ({ useSession: () => ({ session: null }) }));
vi.mock('../lib/outbox-context', () => ({ useOutboxOrders: () => null }));
vi.mock('../lib/register-context', () => ({ useRegisterList: () => [] }));
afterEach(cleanup);

const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
builder.addLine({ productId: 'gift', variantId: 'gift', name: 'Gift', unitPrice: { amount: 0, currency: 'EUR' } });
const sale = { ...finalizeOrder(builder.getSnapshot()), syncStatus: 'applied' as const, cashierRef: 'Brenda' };
const copy = { id: 'order_1', reference: '1001', clientOrderId: sale.id, status: 'completed', placedAt: sale.createdAt, currency: 'EUR',
  lines: [], fees: [], shipping: [], coupons: [], taxLines: [], refunds: [], totalMinor: 0, payments: [] } as unknown as StoreOrder;
const tab = 'order-detail-tab-edit', form = 'order-detail-edit-form', id = (part: string) => screen.getByTestId(`${form}-${part}`);
const snapshot = { billingAddress: { city: 'Paris' }, shippingAddress: { city: 'Lyon' }, readOnly: {} };
function options(answer: Awaited<ReturnType<OrderEdit['update']>> = { status: 'saved', snapshot }, online = true) {
  const orderEdit = { fields: ['billingAddress', 'shippingAddress'] as const, read: vi.fn(async () => snapshot), update: vi.fn(async () => answer) };
  return { connector: { orderEdit, getOrders: vi.fn(async () => [copy]) }, context: { connectorId: 'medusa', baseUrl: 'https://store.test', headers: {} },
    lock: { online, storageDegraded: false, rows: [] }, editable: { billing: true, shipping: false }, onSaved: vi.fn(), onClose: vi.fn() };
}
const sheet = (edit?: ReturnType<typeof options>, order = {}, storeOrder: StoreOrder | null = copy, props = {}) => <><OrderDetailSheet order={{ ...sale, ...order }}
  storeOrder={storeOrder} edit={edit} onClose={edit?.onClose ?? vi.fn()} formatDate={iso => iso} onRetry={vi.fn()} onFlush={vi.fn()} {...props} /><PortalHost /></>;
async function openEdit(edit = options()) {
  const view = render(sheet(edit));
  fireEvent.click(await screen.findByTestId(tab));
  await screen.findByTestId(form);
  fireEvent.change(id('billing-fields-city'), { target: { value: 'Nice' } });
  fireEvent.click(id('billing-save'));
  return view;
}

it.each([['edit', undefined, 'applied', copy], ['a sent sale', options(), 'pending', copy], ['an accepted sale', options(), 'rejected', copy],
  ['the store copy', options(), 'applied', null]] as const)('has no Edit without %s', async (_name, edit, syncStatus, storeOrder) => {
  render(sheet(edit, { syncStatus }, storeOrder));
  await screen.findByTestId('order-detail-tab-view');
  expect(screen.queryByTestId(tab)).toBeNull();
});
it('reads and saves by the store id, keeps shipping read-only and reports the save once; Close closes once', async () => {
  const edit = options(), { read, update } = edit.connector.orderEdit;
  await openEdit(edit);
  await waitFor(() => expect(edit.onSaved).toHaveBeenCalledTimes(1));
  expect(read).toHaveBeenCalledWith(edit.context, 'order_1');
  expect(update).toHaveBeenCalledExactlyOnceWith(edit.context, 'order_1', { field: 'billingAddress', from: { city: 'Paris' }, to: { city: 'Nice' } });
  expect(screen.getByTestId('order-detail-edit-cashier').textContent).toBe('CashierBrendaSet at the sale');
  expect(id('shipping-reason').textContent).toContain("A till sale keeps the store's address");
  fireEvent.click(screen.getByTestId('order-detail-edit-close'));
  expect(edit.onClose).toHaveBeenCalledTimes(1);
});
it('saves the note by the store id and reports the save once', async () => {
  const edit = options({ status: 'saved', snapshot: { ...snapshot, customerNote: 'Knock' } as never }), { orderEdit } = edit.connector;
  Object.assign(orderEdit, { fields: [...orderEdit.fields, 'customerNote'], read: vi.fn(async () => ({ ...snapshot, customerNote: 'Ring' })) });
  render(sheet(edit));
  fireEvent.click(await screen.findByTestId(tab));
  fireEvent.change(await screen.findByTestId(`${form}-note-input`), { target: { value: 'Knock' } });
  fireEvent.click(id('note-save'));
  await waitFor(() => expect(edit.onSaved).toHaveBeenCalledTimes(1));
  expect(orderEdit.update).toHaveBeenCalledExactlyOnceWith(edit.context, 'order_1', { field: 'customerNote', from: 'Ring', to: 'Knock' });
});
it.each([['the own note until the store answers', {}, 'Own note'], ["the store's note over the own one", { note: 'Knock' }, 'Knock'],
  ['none when the store has none', { note: null }, null]] as const)('View and the reprint show %s', async (_name, props, shown) => {
  render(sheet(undefined, { note: 'Own note' }, copy, props));
  await screen.findByTestId('order-detail-receipt');
  expect(screen.queryByTestId('order-detail-note-text')?.textContent ?? null).toBe(shown);
  cleanup();
  render(sheet(undefined, { note: 'Own note' }, copy, { ...props, initialView: 'receipt' }));
  const text = (await screen.findByTestId('order-detail-receipt-view')).textContent;
  for (const note of ['Own note', 'Knock']) expect(text!.includes(note)).toBe(note === shown);
});
it('does not report a refused change', async () => {
  const edit = options({ status: 'refused', code: 'order_state', message: 'Order canceled' });
  await openEdit(edit);
  await waitFor(() => expect(id('billing-error').textContent).toBe('Order canceled'));
  expect(edit.onSaved).not.toHaveBeenCalled();
});
it('offline shows the lock and saves nothing', async () => {
  const edit = options(undefined, false);
  await openEdit(edit);
  expect(id('locked').textContent).toContain('Editing needs a connection to the store.');
  expect(id('billing-save').getAttribute('aria-disabled')).toBe('true');
  expect(edit.connector.orderEdit.update).not.toHaveBeenCalled();
});
it.each([['another sale is opened', options(), 'sale_2'], ['edit is taken away', undefined, sale.id]] as const)('shows View when %s', async (_name, edit, next) => {
  (await openEdit()).rerender(sheet(edit, { id: next }));
  expect(await screen.findByTestId('order-detail-receipt')).toBeTruthy();
  expect(screen.queryByTestId(form)).toBeNull();
});
