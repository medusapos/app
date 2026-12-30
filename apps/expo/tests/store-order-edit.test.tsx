// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OrderEdit, PaymentMethodKind, StoreOrder } from '@tallyui/core';
import { PortalHost } from '@tallyui/primitives';
import { StoreOrderDetailSheet } from '../components/store-order-detail-sheet';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/session-context', () => ({ useSession: () => ({ session: null }) }));
vi.mock('../lib/outbox-context', () => ({ useOutboxOrders: () => null }));
afterEach(cleanup);

const order: StoreOrder = {
  id: 'order_1', reference: '1001', status: 'completed', placedAt: '2026-11-30T09:00:00.000Z', currency: 'EUR',
  pricesIncludeTax: false, customer: null, fees: [], taxLines: [], taxMinor: 0, refunds: [],
  lines: [{ id: 'shirt', name: 'Blue shirt', quantity: 1, subtotalMinor: 1200, subtotalTaxMinor: 0, totalMinor: 1200, taxMinor: 0 }],
  discountMinor: 0, discountTaxMinor: 0, coupons: [], shipping: [], totalMinor: 1200,
  payments: [{ method: 'cash', amountMinor: 1200 }],
};
const context = { connectorId: 'medusa', baseUrl: 'https://store.test', headers: { Authorization: 'Bearer t' } };
const snapshot = {
  billingAddress: { city: 'Paris', email: 'ada@example.com' }, shippingAddress: { city: 'Lyon' },
  readOnly: { status: { value: { value: 'completed', label: 'Completed', options: [] }, reason: 'Read only' } },
};
const form = 'store-order-edit-form';
const payment = 'store-order-edit-payment';
const tab = 'store-order-tab-edit';

function options(placed = order, editable = { billing: true, shipping: true }, online = true) {
  const orderEdit = {
    fields: ['billingAddress', 'shippingAddress', 'status'] as const,
    read: vi.fn<OrderEdit['read']>().mockResolvedValue(snapshot),
    update: vi.fn<OrderEdit['update']>().mockResolvedValue({ status: 'saved',
      snapshot: { ...snapshot, billingAddress: { ...snapshot.billingAddress, city: 'Nice' } } }),
  };
  return { connector: { orderEdit, getOrders: vi.fn().mockResolvedValue([placed]) }, context,
    lock: { online, storageDegraded: false, rows: [] }, editable, onSaved: vi.fn() };
}

function sheet(placed: StoreOrder, edit?: ReturnType<typeof options>, props?: { tillKinds?: readonly PaymentMethodKind[]; cashier?: string; onClose?: () => void }) {
  return <><StoreOrderDetailSheet order={placed} edit={edit} onClose={vi.fn()} {...props} formatDate={iso => iso.slice(0, 10)} />
    <PortalHost /></>;
}

async function openEdit(edit = options(), placed = order) {
  const view = render(sheet(placed, edit));
  fireEvent.click(await screen.findByTestId(tab));
  await screen.findByTestId(form);
  return view;
}

function saveBilling() {
  fireEvent.change(screen.getByTestId(`${form}-billing-fields-city`), { target: { value: 'Nice' } });
  fireEvent.click(screen.getByTestId(`${form}-billing-save`));
}

it.each(['view', 'json', 'edit'])('shows the store order number once as the dialog title above %s', async selected => {
  const name = `Order #${order.reference}`;
  render(sheet(order, options()));
  fireEvent.click(await screen.findByTestId(`store-order-tab-${selected}`));
  if (selected === 'edit') await screen.findByTestId(form);
  const title = screen.getByText(name, { ignore: '[data-testid="store-order-json"] *' });
  expect(title.closest('[role="tabpanel"], [role="dialog"]')).toBe(screen.getByRole('dialog', { name }));
  let fiber = Reflect.get(title, Object.keys(title).find(key => key.startsWith('__reactFiber$'))!).return;
  while (!fiber.memoizedProps?.className) fiber = fiber.return;
  expect(fiber.memoizedProps.className).not.toContain('sr-only');
});

it('S1 omits Edit without the edit prop', async () => {
  render(sheet(order));
  await screen.findByTestId('store-order-tab-view');
  expect(screen.queryByTestId(tab)).toBeNull();
});

it('S2 choosing Edit reads the selected order and shows the form', async () => {
  const edit = options();
  await openEdit(edit);
  expect(screen.getByTestId(tab).textContent).toBe('Edit');
  expect(edit.connector.orderEdit.read).toHaveBeenCalledWith(context, order.id);
  expect(screen.getByTestId(form)).toBeTruthy();
});

it('shows the read-only checkout payment after the shipping address', async () => {
  await openEdit();
  const row = screen.getByTestId(payment);
  const shipping = screen.getByTestId(`${form}-shipping`);
  expect(shipping.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(row).getByText('Payment')).toBeTruthy();
  expect(within(row).getByText('cash')).toBeTruthy();
  expect(within(row).getByText('Set at checkout')).toBeTruthy();
  expect(row.querySelector('button, [role="button"], input')).toBeNull();
});

it('lists both payment methods once, joined with a plus', async () => {
  const split = { ...order, payments: [
    { method: 'cash', amountMinor: 500 }, { method: 'pp_stripe_stripe', amountMinor: 700 },
  ] };
  await openEdit(options(split), split);
  expect(within(screen.getByTestId(payment)).getByText('cash + Stripe')).toBeTruthy();
});

it('shows only the payment label and checkout hint for an order without payments', async () => {
  const unpaid = { ...order, payments: [] };
  await openEdit(options(unpaid), unpaid);
  expect(screen.getByTestId(payment).textContent).toBe('PaymentSet at checkout');
});

it('waits for the till payment kind before showing the row', async () => {
  const till = { ...order, clientOrderId: 'sale_1' };
  const edit = options(till);
  const { rerender } = await openEdit(edit, till);
  expect(screen.queryByTestId(payment)).toBeNull();
  rerender(sheet(till, edit, { tillKinds: ['cash'] }));
  expect(within(await screen.findByTestId(payment)).getByText('Cash')).toBeTruthy();
});

it('S3 edits both web addresses without email and reports a saved billing change once', async () => {
  const edit = options();
  await openEdit(edit);
  expect(screen.queryByTestId(`${form}-billing-fields-email`)).toBeNull();
  expect((screen.getByTestId(`${form}-shipping-fields-city`) as HTMLInputElement).readOnly).toBe(false);
  expect(screen.getByTestId(`${form}-shipping-save`)).toBeTruthy();
  saveBilling();
  await waitFor(() => expect(edit.onSaved).toHaveBeenCalledTimes(1));
  expect(edit.connector.orderEdit.update).toHaveBeenCalledExactlyOnceWith(context, order.id,
    { field: 'billingAddress', from: snapshot.billingAddress, to: { ...snapshot.billingAddress, city: 'Nice' } });
  expect(edit.connector.orderEdit.update).toHaveBeenCalledBefore(edit.onSaved);
});

async function saveNote(status: 'saved' | 'conflict', customerNote: string) {
  const edit = options();
  edit.connector.orderEdit = { ...edit.connector.orderEdit, fields: [...edit.connector.orderEdit.fields, 'customerNote'] as never,
    read: vi.fn<OrderEdit['read']>().mockResolvedValue({ ...snapshot, customerNote: 'Ring' }), update: vi.fn<OrderEdit['update']>().mockResolvedValue({ status, snapshot: { ...snapshot, customerNote } }) };
  await openEdit(edit);
  fireEvent.change(screen.getByTestId(`${form}-note-input`), { target: { value: 'Knock' } });
  fireEvent.click(screen.getByTestId(`${form}-note-save`));
  await waitFor(() => expect(edit.connector.orderEdit.update).toHaveBeenCalledExactlyOnceWith(context, order.id,
    { field: 'customerNote', from: 'Ring', to: 'Knock' }));
  return edit;
}

it('saves the note and reports the save once', async () => {
  const edit = await saveNote('saved', 'Knock');
  await waitFor(() => expect(edit.onSaved).toHaveBeenCalledExactlyOnceWith('customerNote'));
});

it("shows the store's note on a conflict and reports nothing", async () => {
  const edit = await saveNote('conflict', 'Side door');
  expect((await screen.findByTestId(`${form}-note-conflict`)).textContent).toContain('Side door');
  expect(edit.onSaved).not.toHaveBeenCalled();
});

it('has no Note row without customerNote on the connector', async () => {
  await openEdit();
  expect(screen.queryByTestId(`${form}-note`)).toBeNull();
});

it('S4 protects the store shipping address on a till sale and leaves billing editable', async () => {
  const till = { ...order, clientOrderId: 'sale_1' };
  await openEdit(options(till, { billing: true, shipping: false }), till);
  expect(screen.getByTestId(`${form}-shipping-reason`).textContent).toBe(
    "A till sale keeps the store's address as its shipping address, which Medusa taxes by.");
  expect(screen.queryByTestId(`${form}-shipping-save`)).toBeNull();
  expect(screen.queryByTestId(`${form}-shipping-fields-city`)).toBeNull();
  expect((screen.getByTestId(`${form}-billing-fields-city`) as HTMLInputElement).readOnly).toBe(false);
  expect(screen.getByTestId(`${form}-billing-save`)).toBeTruthy();
});

it('S5 shows metadata addresses read-only with the reason for each', async () => {
  await openEdit(options(order, { billing: false, shipping: false }));
  for (const field of ['billing', 'shipping']) {
    expect(screen.getByTestId(`${form}-${field}-reason`).textContent).toBe(
      `This sale keeps the customer's ${field} address in the order's metadata. Change it in Medusa Admin.`);
    expect(screen.queryByTestId(`${form}-${field}-save`)).toBeNull();
    expect(screen.queryByTestId(`${form}-${field}-fields-city`)).toBeNull();
  }
});

it('S6 drops the status row supplied by the connector', async () => {
  await openEdit();
  expect(screen.queryByTestId(`${form}-status`)).toBeNull();
});

it('keeps Close outside the scrolling Edit form and closes the sheet once', async () => {
  const onClose = vi.fn();
  render(sheet(order, options(), { onClose }));
  fireEvent.click(await screen.findByTestId(tab));
  const fields = await screen.findByTestId(form);
  const close = screen.getByTestId('store-order-edit-close');
  expect(close.textContent).toBe('Close');
  let scroll = fields.parentElement;
  while (scroll && getComputedStyle(scroll).overflowY !== 'auto') scroll = scroll.parentElement;
  expect(scroll?.contains(close)).toBe(false);
  fireEvent.click(close);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('keeps Close visible while reading the order and after a failed read', async () => {
  const edit = options();
  const onClose = vi.fn();
  let fail!: (error: Error) => void;
  edit.connector.orderEdit.read.mockReturnValue(new Promise((_, reject) => { fail = reject; }));
  render(sheet(order, edit, { onClose }));
  fireEvent.click(await screen.findByTestId(tab));
  await screen.findByText('Reading the order…');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByTestId('store-order-edit-retry')).toBeNull();
  expect(screen.getByTestId('store-order-edit-close').textContent).toBe('Close');
  fail(new Error('offline'));
  await screen.findByText("The store didn't answer. Try again.");
  expect(screen.getByTestId('store-order-edit-retry')).toBeTruthy();
  const close = screen.getByTestId('store-order-edit-close');
  expect(close.textContent).toBe('Close');
  fireEvent.click(close);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('a failed read is an alert, and Try again reads the order again', async () => {
  const edit = options();
  let answer!: (value: typeof snapshot) => void;
  edit.connector.orderEdit.read.mockRejectedValueOnce(new Error('offline'))
    .mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  render(sheet(order, edit));
  fireEvent.click(await screen.findByTestId(tab));
  const retry = await screen.findByTestId('store-order-edit-retry');
  expect(retry.textContent).toBe('Try again');
  expect(screen.getByRole('alert').textContent).toBe("The store didn't answer. Try again.");
  expect(edit.connector.orderEdit.read).toHaveBeenCalledTimes(1);
  fireEvent.click(retry);
  await screen.findByText('Reading the order…');
  expect(screen.queryByTestId('store-order-edit-retry')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  answer(snapshot);
  await screen.findByTestId(form);
  expect(edit.connector.orderEdit.read).toHaveBeenCalledTimes(2);
});

it('an order the store no longer has offers no Try again', async () => {
  const edit = options();
  edit.connector.orderEdit.read.mockResolvedValue(null);
  render(sheet(order, edit));
  fireEvent.click(await screen.findByTestId(tab));
  await screen.findByText('The store no longer has this order.');
  expect(screen.queryByTestId('store-order-edit-retry')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByTestId('store-order-edit-close')).toBeTruthy();
});

it('names the cashier who rang the sale above the Edit form', async () => {
  render(sheet(order, options(), { cashier: 'Brenda' }));
  fireEvent.click(await screen.findByTestId(tab));
  const fields = await screen.findByTestId(form);
  const row = screen.getByTestId('store-order-edit-cashier');
  expect(row.textContent).toBe('CashierBrendaSet at the sale');
  expect(row.compareDocumentPosition(fields) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it.each(['—', undefined])('omits the Edit cashier row for %s', async cashier => {
  render(sheet(order, options(), { cashier }));
  fireEvent.click(await screen.findByTestId(tab));
  await screen.findByTestId(form);
  expect(screen.queryByTestId('store-order-edit-cashier')).toBeNull();
});

it('S7 shows the offline lock and disables saving', async () => {
  const edit = options(order, undefined, false);
  await openEdit(edit);
  expect(screen.getByTestId(`${form}-locked`).textContent).toContain('Editing needs a connection to the store.');
  expect(within(screen.getByTestId(payment)).getByText('cash')).toBeTruthy();
  for (const field of ['billing', 'shipping']) {
    expect((screen.getByTestId(`${form}-${field}-fields-city`) as HTMLInputElement).readOnly).toBe(true);
    expect(screen.getByTestId(`${form}-${field}-save`).getAttribute('aria-disabled')).toBe('true');
  }
  saveBilling();
  expect(edit.connector.orderEdit.update).not.toHaveBeenCalled();
});

it('S8 returns the refusal without reporting a save', async () => {
  const edit = options();
  edit.connector.orderEdit.update.mockResolvedValue({ status: 'refused', code: 'order_state', message: 'Order canceled' });
  await openEdit(edit);
  saveBilling();
  expect((await screen.findByTestId(`${form}-billing-error`)).textContent).toBe('Order canceled');
  expect(edit.onSaved).not.toHaveBeenCalled();
});

it('S9 resets Edit to View for a new order and hides Edit during receipt reprint', async () => {
  const { rerender } = await openEdit();
  const next = { ...order, id: 'order_2', reference: '1002' };
  rerender(sheet(next, options(next)));
  const receipt = await screen.findByTestId('order-detail-receipt');
  expect(screen.queryByTestId(form)).toBeNull();
  expect(screen.getByTestId(tab)).toBeTruthy();
  fireEvent.click(receipt);
  await screen.findByTestId('store-order-receipt-view');
  expect(screen.queryByTestId(tab)).toBeNull();
});

describe('when the connection returns', () => {
  const network = async (...events: ('offline' | 'online')[]) => {
    for (const event of events) {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(event === 'online'); // A tab opened offline starts from this.
      await act(async () => { window.dispatchEvent(new Event(event)); });
    }
  };
  afterEach(() => { vi.restoreAllMocks(); });
  async function failedEdit() {
    const edit = options();
    edit.connector.orderEdit.read.mockRejectedValue(new Error('offline'));
    render(sheet(order, edit));
    await screen.findByTestId(tab);
    await network('offline');
    fireEvent.click(screen.getByTestId(tab));
    await screen.findByTestId('store-order-edit-retry');
    expect(edit.connector.orderEdit.read).toHaveBeenCalledTimes(1);
    return edit;
  }

  it('a failed Edit tab reads the order once and shows the form', async () => {
    const edit = await failedEdit();
    edit.connector.orderEdit.read.mockResolvedValue(snapshot);
    await network('online');
    await screen.findByTestId(form);
    await network('online');
    expect(edit.connector.orderEdit.read).toHaveBeenCalledTimes(2);
  });

  it('a failed Edit tab that fails again keeps its text and Try again', async () => {
    const edit = await failedEdit();
    await network('online');
    await screen.findByTestId('store-order-edit-retry');
    expect(edit.connector.orderEdit.read).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('alert').textContent).toBe("The store didn't answer. Try again.");
  });

  it('an open form is not read again and keeps what was typed', async () => {
    const edit = options();
    await openEdit(edit);
    const city = () => screen.getByTestId(`${form}-billing-fields-city`) as HTMLInputElement;
    fireEvent.change(city(), { target: { value: 'Nice' } });
    await network('offline', 'online');
    expect(edit.connector.orderEdit.read).toHaveBeenCalledTimes(1);
    expect(city().value).toBe('Nice');
  });

  it('an Edit tab still reading is not read twice', async () => {
    const edit = options();
    edit.connector.orderEdit.read.mockReturnValue(new Promise(() => {}));
    render(sheet(order, edit));
    fireEvent.click(await screen.findByTestId(tab));
    await screen.findByText('Reading the order…');
    await network('offline', 'online');
    expect(edit.connector.orderEdit.read).toHaveBeenCalledTimes(1);
  });
});
