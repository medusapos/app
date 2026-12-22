import type { OrderFilterBarProps, OrderFilterOption } from '@tallyui/components';
import { ORDER_FILTER_FIELDS, type OrderFilterField, type StoreOrder } from '@tallyui/core';
import { inRange, type OrderFilterValue, type PosOrder } from '@tallyui/pos';
import type { CustomerOption } from './order-customer-search';
import { matchesWords } from './search-words';
import type { OrdersRow } from './store-orders';

// The bar's candidate fields, in the bar's order (cashier, store and channel are left out of the bar). Register
// is a candidate; Medusa advertises it from plugin contract 3.
const ORDERS_SCREEN_CANDIDATE_FIELDS: readonly OrderFilterField[] = ['status', 'paymentMethod', 'customerId', 'registerId', 'dateRange'];

// The fields the bar shows: only those the connector's listOrders honours (its `orderFilters` capability), since it
// refuses any other. A connector without the capability filters nothing, so it gets none. Medusa drops payment method.
export function ordersScreenFilterFields(supported: readonly OrderFilterField[] | undefined): OrderFilterField[] {
  return ORDERS_SCREEN_CANDIDATE_FIELDS.filter((field) => ORDER_FILTER_FIELDS.includes(field) && !!supported?.includes(field));
}

export type MedusaOrderStatus = 'completed' | 'pending' | 'canceled';
type MedusaOrderFilterStatus = MedusaOrderStatus | 'requires_action';

export const GUEST_CUSTOMER = { value: 'guest', label: 'Guest' } as const;

export const MEDUSA_ORDER_STATUS_OPTIONS: (OrderFilterOption & { value: MedusaOrderFilterStatus })[] = [
  { value: 'completed', label: 'Completed' },
  { value: 'pending', label: 'Pending' },
  { value: 'requires_action', label: 'On hold' },
  // Label is British spelling to match TallyUI's badge; the value stays Medusa's `canceled`.
  { value: 'canceled', label: 'Cancelled' },
];

export function medusaOrderStatus(order: PosOrder): MedusaOrderStatus {
  // The plugin's tally-order-create workflow completes applied orders via completeOrderWorkflow;
  // rejected sales leave no live order (tally-ledger-resolve cancels them). Unsynced sales are pending.
  switch (order.syncStatus) {
    case 'applied': return 'completed';
    case 'pending': return 'pending';
    case 'rejected': return 'canceled';
  }
}

export function orderRowFilterStatus(row: OrdersRow): MedusaOrderFilterStatus | undefined {
  if (row.kind === 'local') return medusaOrderStatus(row.order);
  // Store statuses absent from the Status pill keep plain badges.
  return MEDUSA_ORDER_STATUS_OPTIONS.find(({ value }) => value === row.order.status)?.value;
}

// Customers come from the till's sales and the store orders on screen; the till's sales name them first.
export function orderFilterOptions(orders: PosOrder[], storeOrders: StoreOrder[] = []): Required<Pick<NonNullable<OrderFilterBarProps['options']>,
  'status' | 'paymentMethod'>> & { customer: CustomerOption[] } {
  const methods = new Set(orders.flatMap((order) => order.payments.map((payment) => payment.method)));
  const paymentMethod: NonNullable<OrderFilterBarProps['options']>['paymentMethod'] = [];
  if (methods.has('cash')) paymentMethod.push({ value: 'cash', label: 'Cash', kind: 'cash' });
  if (methods.has('external')) paymentMethod.push({ value: 'external', label: 'Card terminal', kind: 'card' });
  const customers = new Map<string, CustomerOption>();
  for (const { customer } of [...orders, ...storeOrders]) {
    if (!customer?.id) continue;
    const option = customers.get(customer.id) ?? { value: customer.id, label: customer.name || customer.email || customer.id };
    if (!option.email && customer.email) option.email = customer.email;
    customers.set(customer.id, option);
  }
  return {
    status: MEDUSA_ORDER_STATUS_OPTIONS,
    paymentMethod,
    customer: Array.from(customers.values()).sort((a, b) => a.label.localeCompare(b.label)),
  };
}

// WCPOS v2 searches phones as written and as digits. It also searches billing and shipping names on local orders.
function phoneSearchFields(customer: PosOrder['customer']) {
  return [customer?.billing?.phone, customer?.shipping?.phone].flatMap((phone) => phone ? [phone, phone.replace(/\D/g, '')] : []);
}

export function filterOrders(orders: PosOrder[], search: string, value: OrderFilterValue, timezone: string): PosOrder[] {
  const byOrderNumber = /^#\d+$/.test(search.trim());
  // WCPOS v2 strips punctuation and symbols from each word's ends and keeps them inside.
  const query = search.split(/[\p{Z}\p{C}]+/u)
    .map((word) => word.replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, ''))
    .filter(Boolean)
    .join(' ');
  if (!query && search.trim()) return [];
  return orders.filter((order) => {
    if (query && !matchesWords(query, [
      order.id, order.serverRefs?.displayId, order.customer?.name, order.customer?.email,
      ...(byOrderNumber ? [] : phoneSearchFields(order.customer)),
      // These are v2's order search fields for billing and shipping addresses.
      order.customer?.billing?.firstName, order.customer?.billing?.lastName, order.customer?.billing?.company,
      order.customer?.shipping?.firstName, order.customer?.shipping?.lastName, order.customer?.shipping?.company,
      ...order.lines.flatMap((line) => [line.name, line.sku]),
    ])) return false;
    if (value.status && medusaOrderStatus(order) !== value.status) return false;
    if (value.paymentMethod && !order.payments.some((payment) => payment.method === value.paymentMethod)) return false;
    if (value.customerId === GUEST_CUSTOMER.value) {
      if (order.customer?.id || order.customer?.email) return false;
    } else if (value.customerId && order.customer?.id !== value.customerId) return false;
    if (value.registerId && order.registerId !== value.registerId) return false;
    if (value.dateRange && !inRange(order.createdAt, value.dateRange, timezone)) return false;
    return true;
  });
}
