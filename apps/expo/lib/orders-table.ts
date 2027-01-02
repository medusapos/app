import type { OrderStatus } from '@tallyui/components';
import { formatMoney, type PaymentMethodKind, type StoreOrder, type StoreOrderPayment } from '@tallyui/core';
import { countsTowardPaid, isRequeueableOrder, noteDelivery, type PaymentLegStatus, type PosOrder } from '@tallyui/pos';
import { formatOrderAddress, orderAddressLines, sameOrderAddress, type OrderRowAddresses } from './order-billing';
import { paymentLabel } from './order-detail';
import { storeOrderStatus, type OrdersRow } from './store-orders';

// A cashier ref's name if known, else the ref, else "—": the same rule for a till's sale and another till's store order.
const cashierCell = (ref: string, cashierNames: Readonly<Record<string, string>>): string => {
  const name = ref && cashierNames[ref];
  return typeof name === 'string' && name ? name : ref || '—';
};

function customerCell(customer: PosOrder['customer'], stored?: OrderRowAddresses): string {
  const name = customer?.name?.trim();
  if (name) return name;
  for (const address of [customer?.billing, customer?.shipping, stored?.billing, stored?.shipping]) {
    const recipient = [address?.firstName?.trim(), address?.lastName?.trim()].filter(Boolean).join(' ');
    if (recipient) return recipient;
  }
  return customer?.email?.trim() || 'Guest';
}

// The words one Orders table row shows; the total is the stored figure, formatted, never a sum the app makes.
export function ordersTableCells(order: PosOrder, cashierNames: Readonly<Record<string, string>> = {}, stored?: OrderRowAddresses): {
  customer: string; cashier: string; payment: string; total: string; retryable: boolean;
} {
  const legs: readonly (PosOrder['payments'][number] & { status?: PaymentLegStatus })[] = order.payments;
  const payments = [...new Set(legs.filter(countsTowardPaid).map((payment) => paymentLabel(payment.method)))];
  return {
    customer: customerCell(order.customer, stored),
    cashier: cashierCell(typeof order.cashierRef === 'string' ? order.cashierRef : '', cashierNames),
    payment: payments.length > 0 ? payments.join(' + ') : '—',
    total: formatMoney({ amount: order.totalMinor, currency: order.currency }) ?? '',
    // OrdersList's own Retry rule.
    retryable: isRequeueableOrder(order),
  };
}

// Mirrors the plugin's providerName in payment-providers/providers.ts.
function providerName(id: string): string {
  if (id === 'pp_system_default') return 'Manual payment';
  const match = /^pp_(.+)_[^_]+$/.exec(id);
  if (!match) return id;
  return match[1].split('-').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}

export function storePaymentLabel(payment: Pick<StoreOrderPayment, 'method' | 'title' | 'kind'>): string {
  if (payment.kind) return paymentLabel(payment.kind);
  return payment.title || providerName(payment.method);
}

// A till payment without a kind stays blank until the tender read answers, then uses the store label if no kind was found.
export const storeOrderPaymentLabel = (order: StoreOrder, payment: StoreOrderPayment, tillKinds?: readonly PaymentMethodKind[] | null): string =>
  order.clientOrderId && !payment.kind && tillKinds !== null ? (tillKinds?.map(paymentLabel).join(' + ') ?? '') : storePaymentLabel(payment);

export function storeOrderSoldTotalMinor(order: StoreOrder): number | undefined {
  if (!order.lines.length) return undefined;
  let total = order.totalMinor;
  for (const line of order.lines) {
    if (line.soldTotalMinor === undefined || line.soldTaxMinor === undefined) return undefined;
    if ((line.returnedQuantity ?? 0) > 0) {
      total += line.soldTotalMinor + line.soldTaxMinor - line.totalMinor - line.taxMinor;
    }
  }
  return total;
}

// `cashierRef` is the store order's tally_cashier_ref from the row read: undefined (unanswered) and null show "—".
export function storeOrderTableCells(order: StoreOrder, tillKinds?: readonly PaymentMethodKind[] | null, cashierRef?: string | null,
  cashierNames: Readonly<Record<string, string>> = {}, stored?: OrderRowAddresses): {
  status: OrderStatus; number: string; customer: string; date: string; cashier: string; payment: string; total: string;
} {
  return {
    status: storeOrderStatus(order.status),
    number: `#${order.reference}`,
    customer: customerCell(order.customer, stored),
    date: order.placedAt,
    cashier: cashierCell(cashierRef ?? '', cashierNames),
    payment: order.payments.length ? [...new Set(order.payments.flatMap(payment =>
      storeOrderPaymentLabel(order, payment, tillKinds).split(' + ')))].join(' + ') : '—',
    total: formatMoney({ amount: storeOrderSoldTotalMinor(order) ?? order.totalMinor, currency: order.currency }) ?? '',
  };
}

// Medusa's live total excludes returned goods, so show store refunds only alongside a known as-sold total.
export function orderRefundedCell(row: OrdersRow): string {
  if (row.kind === 'store' && storeOrderSoldTotalMinor(row.order) === undefined) return '';
  const refunds = row.kind === 'store' ? row.order.refunds : row.refunds;
  const refunded = refunds?.reduce((sum, refund) => sum + refund.amountMinor, 0) ?? 0;
  return refunded > 0 ? `−${formatMoney({ amount: refunded, currency: row.order.currency })}` : '';
}

// The Billing Address cell, the same rule in both tables: a till's sale reads the address on its row (orders.tsx puts
// the store's there once it has answered), else its store order's as the store answered: "—" when it has none, empty while the answer is out. An unsent
// sale, or one in the offline list, has no store order to read: "—".
export function orderBillingCell(row: OrdersRow, billing: ReadonlyMap<string, string | null>): string {
  const own = row.kind === 'local' ? formatOrderAddress(row.order.customer?.billing) : null;
  if (own) return own;
  const storeId = row.kind === 'store' ? row.order.id : row.storeId;
  if (storeId === undefined) return '—';
  const text = billing.get(storeId);
  return text === undefined ? '' : text ?? '—';
}

export function orderViewAddresses(row: OrdersRow, addresses: ReadonlyMap<string, OrderRowAddresses>): { billing?: string; shipping?: string } {
  const own = row.kind === 'local' ? row.order.customer : null;
  const storeId = row.kind === 'store' ? row.order.id : row.storeId;
  const stored = storeId === undefined ? undefined : addresses.get(storeId);
  const ownBilling = orderAddressLines(own?.billing);
  const ownShipping = orderAddressLines(own?.shipping);
  const billing = ownBilling ?? orderAddressLines(stored?.billing) ?? undefined;
  const shipping = ownShipping ?? orderAddressLines(stored?.shipping) ?? undefined;
  const same = billing && shipping && sameOrderAddress(ownBilling ? own?.billing : stored?.billing, ownShipping ? own?.shipping : stored?.shipping);
  return { billing, shipping: same ? undefined : shipping };
}

export function orderPhone(row: OrdersRow, phones: ReadonlyMap<string, string | null>): string | undefined {
  const own = row.kind === 'local' ? row.order.customer?.billing?.phone?.trim() : undefined;
  if (own) return own;
  const storeId = row.kind === 'store' ? row.order.id : row.storeId;
  return storeId === undefined ? undefined : phones.get(storeId) ?? undefined;
}

export function orderShippingCell(row: OrdersRow, shipping: ReadonlyMap<string, string | null>): string {
  const own = row.kind === 'local' ? formatOrderAddress(row.order.customer?.shipping) : null;
  if (own) return own;
  const storeId = row.kind === 'store' ? row.order.id : row.storeId;
  if (storeId === undefined) return '—';
  const text = shipping.get(storeId);
  return text === undefined ? '' : text ?? '—';
}

export function orderRegisterId(row: OrdersRow, registers: ReadonlyMap<string, string | null>): string | null | undefined {
  if (row.kind === 'local' && row.order.registerId) return row.order.registerId;
  const storeId = row.kind === 'store' ? row.order.id : row.storeId;
  return storeId === undefined ? null : registers.get(storeId);
}

export function orderRegisterCell(row: OrdersRow, registers: ReadonlyMap<string, string | null>, registerLabel: (id: string) => string): string {
  const id = orderRegisterId(row, registers);
  return id === undefined ? '' : id === null ? '—' : registerLabel(id);
}

/** The store's note for a till's sale, or undefined to show the sale's own: no answer yet, or a note the store never got. */
export function storeNoteOf(order: PosOrder, note: string | null | undefined): string | null | undefined {
  return note === null && noteDelivery(order) === 'not_sent' ? undefined : note;
}

// The Customer Note cell shows the store's note, “—” for none. Until the store answers: the till's own note, else empty.
export function orderNoteCell(row: OrdersRow, notes: ReadonlyMap<string, string | null>): string {
  const storeId = row.kind === 'store' ? row.order.id : row.storeId;
  const answered = storeId === undefined ? undefined : notes.get(storeId);
  const text = row.kind === 'local' ? storeNoteOf(row.order, answered) : answered;
  if (text !== undefined) return text ?? '—';
  const own = row.kind === 'local' ? (row.order.note ?? '').trim() : '';
  return own || (storeId === undefined ? '—' : '');
}

// Medusa Admin's own words.
const FULFILMENT_TEXT = new Map([
  ['not_fulfilled', 'Not fulfilled'], ['partially_fulfilled', 'Partially fulfilled'], ['fulfilled', 'Fulfilled'],
  ['partially_shipped', 'Partially shipped'], ['shipped', 'Shipped'],
  ['partially_delivered', 'Partially delivered'], ['delivered', 'Delivered'], ['canceled', 'Fulfilment canceled'],
]);

/** How far a web order's fulfilment is; undefined for a till sale, a canceled order, or a status not read or not known. */
export function orderFulfilmentText(order: StoreOrder, status: string | null | undefined): string | undefined {
  return order.clientOrderId || order.status === 'canceled' || !status ? undefined : FULFILMENT_TEXT.get(status);
}

// The date a row shows: the till's sale when it was made, a store order when it was placed.
export const orderRowDate = (row: OrdersRow): string => row.kind === 'local' ? row.order.createdAt : row.order.placedAt;
const localDay = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

// v2's day headers: the rows by the device's local calendar day (yyyy-mm-dd) of their shown date, newest day first, each
// day's rows in the order given. Rows whose date can't be read come last, under no day. Every row is in one group.
export function groupOrderRowsByDay(rows: OrdersRow[], dir: 'asc' | 'desc' = 'desc'): { day: string | null; rows: OrdersRow[] }[] {
  const days = new Map<string, OrdersRow[]>();
  const undated: OrdersRow[] = [];
  for (const row of rows) {
    const date = new Date(orderRowDate(row));
    if (Number.isNaN(date.getTime())) undated.push(row);
    else if (days.has(localDay(date))) days.get(localDay(date))!.push(row);
    else days.set(localDay(date), [row]);
  }
  const groups = [...days].sort(([a], [b]) => dir === 'asc' ? a.localeCompare(b) : b.localeCompare(a)).map(([day, dayRows]) => ({ day, rows: dayRows }));
  return undated.length > 0 ? [...groups, { day: null, rows: undated }] : groups;
}
