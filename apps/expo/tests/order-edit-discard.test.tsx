// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OrderEdit, StoreOrder } from '@tallyui/core';
import { createOrderBuilder, finalizeOrder } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { OrderDetailSheet } from '../components/order-detail-sheet';
import { StoreOrderDetailSheet } from '../components/store-order-detail-sheet';
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/session-context', () => ({ useSession: () => ({ session: null }) }));
vi.mock('../lib/outbox-context', () => ({ useOutboxOrders: () => null }));
vi.mock('../lib/register-context', () => ({ useRegisterList: () => [] }));
afterEach(cleanup);

type Answer = Awaited<ReturnType<OrderEdit['update']>>;
const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
builder.addLine({ productId: 'gift', variantId: 'gift', name: 'Gift', unitPrice: { amount: 0, currency: 'EUR' } });
const sale = { ...finalizeOrder(builder.getSnapshot()), syncStatus: 'applied' as const };
const copy = { id: 'order_1', reference: '1001', clientOrderId: sale.id, status: 'completed', placedAt: sale.createdAt, currency: 'EUR',
  lines: [], fees: [], shipping: [], coupons: [], taxLines: [], refunds: [], totalMinor: 0, payments: [] } as unknown as StoreOrder;
const stored = { customerNote: 'Ring', billingAddress: { city: 'Paris' }, readOnly: {} };
const saved = (change: object): Answer => ({ status: 'saved', snapshot: { ...stored, ...change } });

function options(update: OrderEdit['update'] = async () => saved({ billingAddress: { city: 'Nice' } })) {
  const orderEdit = { fields: ['customerNote', 'billingAddress'] as const, read: vi.fn(async () => stored), update: vi.fn(update) };
  return { connector: { orderEdit, getOrders: vi.fn(async () => [copy]) }, context: { connectorId: 'medusa', baseUrl: 'https://store.test', headers: {} },
    lock: { online: true, storageDegraded: false, rows: [] }, editable: { billing: true, shipping: false }, onSaved: vi.fn() };
}
type Edit = ReturnType<typeof options>;
// `order`: the sheet's own order, another one, or none (closed from outside).
const sheets = [
  { name: "this till's sale", tab: 'order-detail-tab', edit: 'order-detail-edit', dismiss: 'order-detail-dismiss', json: 'order-detail-json',
    draw: (edit: Edit, onClose: () => void, order: string | null) => <OrderDetailSheet order={order === null ? null : { ...sale, id: order }}
      storeOrder={copy} edit={edit} onClose={onClose} formatDate={iso => iso} onRetry={vi.fn()} onFlush={vi.fn()} /> },
  { name: 'a store order', tab: 'store-order-tab', edit: 'store-order-edit', dismiss: 'store-order-dismiss', json: 'store-order-json',
    draw: (edit: Edit, onClose: () => void, order: string | null) => <StoreOrderDetailSheet order={order === null ? null : { ...copy, id: order }}
      edit={edit} onClose={onClose} formatDate={iso => iso} /> },
];

describe.each(sheets)('closing $name with unsaved edits', ({ tab, edit: prefix, dismiss, json, draw }) => {
  const press = (testID: string) => fireEvent.click(screen.getByTestId(testID));
  const input = (part: string) => screen.getByTestId(`${prefix}-form-${part}`) as HTMLInputElement;
  const city = () => input('billing-fields-city');
  const type = (field: HTMLInputElement, value: string) => fireEvent.change(field, { target: { value } });
  const question = () => screen.queryByTestId('order-edit-discard');
  const gone = () => waitFor(() => expect(question()).toBeNull());
  const onEdit = () => screen.queryByTestId(`${prefix}-form`) !== null;
  const ways = [['✕', () => press(dismiss)], ['Close', () => press(`${prefix}-close`)],
    ['Escape', () => fireEvent.keyDown(document.body, { key: 'Escape' })]] as const;
  async function open(edit = options()) {
    const onClose = vi.fn();
    const at = (order: string | null) => <>{draw(edit, onClose, order)}<PortalHost /></>;
    const view = render(at('order_1'));
    fireEvent.click(await screen.findByTestId(`${tab}-edit`));
    await screen.findByTestId(`${prefix}-form`);
    return { onClose, show: (order: string | null) => view.rerender(at(order)) };
  }
  // A save whose answer the test gives later.
  async function saving() {
    let answer!: (value: Answer) => void;
    const edit = options(() => new Promise<Answer>(resolve => { answer = resolve; }));
    const sheet = await open(edit);
    type(city(), 'Nice');
    press(`${prefix}-form-billing-save`);
    await waitFor(() => expect(edit.connector.orderEdit.update).toHaveBeenCalledTimes(1));
    return { ...sheet, answer };
  }

  it.each(ways)('D1–D3 %s asks; Keep editing keeps the text, Discard closes once', async (_way, leave) => {
    const { onClose } = await open();
    type(city(), 'Nice');
    leave();
    expect(question()!.textContent).toBe("Discard changes?What you typed isn't saved.Keep editingDiscard");
    expect(onClose).not.toHaveBeenCalled();
    press('order-edit-discard-cancel');
    await gone();
    expect(city().value).toBe('Nice');
    leave();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await gone();
    expect(city().value).toBe('Nice');
    expect(onClose).not.toHaveBeenCalled();
    leave();
    press('order-edit-discard-confirm');
    await gone();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each([['view', 'order-detail-receipt'], ['json', json]])('D4 the %s tab asks, and opens on Discard', async (to, shown) => {
    const { onClose } = await open();
    type(city(), 'Nice');
    press(`${tab}-${to}`);
    expect(question()).toBeTruthy();
    expect(onEdit()).toBe(true);
    press('order-edit-discard-confirm');
    expect(await screen.findByTestId(shown)).toBeTruthy();
    await gone();
    expect(onEdit()).toBe(false);
    press(`${tab}-edit`);
    await screen.findByTestId(`${prefix}-form`);
    expect(city().value).toBe('Paris');
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([['nothing typed', async () => {}], ['the old text put back', async () => { type(city(), 'Nice'); type(city(), 'Paris'); }],
    ['the text saved', async () => {
      type(city(), 'Nice');
      press(`${prefix}-form-billing-save`);
      await waitFor(() => expect(input('billing-save').getAttribute('aria-busy')).not.toBe('true'));
    }]] as const)('D5 closes at once with %s', async (_name, prepare) => {
    const { onClose } = await open();
    await prepare();
    press(dismiss);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(question()).toBeNull();
  });

  it.each([['close', dismiss, 1], ['tab', `${tab}-json`, 0]] as const)('D6 a save that lands under the question goes on to the %s once', async (_to, leave, closes) => {
    const { onClose, answer } = await saving();
    press(leave);
    expect(question()).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    answer(saved({ billingAddress: { city: 'Nice' } }));
    await gone();
    expect(onClose).toHaveBeenCalledTimes(closes);
    if (!closes) expect(await screen.findByTestId(json)).toBeTruthy();
  });

  it('D7 a refused save leaves the question', async () => {
    const { onClose, answer } = await saving();
    press(dismiss);
    answer({ status: 'refused', code: 'order_state', message: 'Order canceled' });
    await waitFor(() => expect(input('billing-error').textContent).toBe('Order canceled'));
    expect(question()).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([['another order', 'order_2'], ['no order', null]])('D8 the question goes when the sheet gets %s', async (_name, next) => {
    const { onClose, show } = await open();
    type(city(), 'Nice');
    press(dismiss);
    show(next);
    await gone();
    if (next === null) show('order_1');
    expect(await screen.findByTestId('order-detail-receipt')).toBeTruthy();
    expect(onEdit()).toBe(false);
    expect(question()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('D9 still asks when one of two typed rows was saved', async () => {
    const { onClose } = await open();
    type(input('note-input'), 'Knock');
    type(city(), 'Nice');
    press(`${prefix}-form-billing-save`);
    await waitFor(() => expect(input('billing-save').getAttribute('aria-disabled')).toBe('true'));
    await waitFor(() => expect(input('note-save').getAttribute('aria-disabled')).not.toBe('true'));
    press(dismiss);
    expect(question()).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });
});
