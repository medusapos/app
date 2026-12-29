import { useSyncExternalStore } from 'react';
import type { StoreOrder } from '@tallyui/core';
import type { CustomerSummary } from '@tallyui/pos';

/** The reopened cart keeps the lines in order and the order's own customer addresses, which the new sale sends at order.create. */
export type ReopenCart<Entry> = {
  lines: { entry: Entry; quantity: number }[];
  customer: CustomerSummary | null;
};

/**
 * Orders' Reopen, Medusa's way: a new sale carrying the store order's lines and customer, priced from the till's
 * catalogue as any added product is; the placed order is never edited. A line without a variant (a custom line), or
 * whose variant the catalogue no longer sells, refuses the whole order, naming the first such line.
 * The reopened sale keeps the order's own customer addresses and, when enabled, its customer tax IDs.
 */
export function buildReopenCart<Entry>(order: StoreOrder, lookup: (variantId: string) => Entry | undefined, options?: { taxIds?: boolean }): ReopenCart<Entry> | string {
  const lines: ReopenCart<Entry>['lines'] = [];
  for (const line of order.lines) {
    const entry = line.variantId === undefined ? undefined : lookup(line.variantId);
    if (entry === undefined) return `Can't reopen: "${line.name}" is no longer for sale.`;
    lines.push({ entry, quantity: line.quantity });
  }
  const { id, name, email, taxIds } = order.customer ?? {};
  // A till order's shipping_address is the store's location (plugin plan.ts, desk S1 = a); equal billing is the same fallback.
  const storeBilling = order.clientOrderId !== undefined && order.billingAddress && order.shippingAddress &&
    JSON.stringify(order.billingAddress, Object.keys(order.billingAddress).sort()) === JSON.stringify(order.shippingAddress, Object.keys(order.shippingAddress).sort());
  // A customer the store gave no id is a guest here: setCustomer names a store customer by its id.
  const customer = id ? {
    id, name: name || email || '', ...(email ? { email } : {}),
    ...(options?.taxIds === true && taxIds?.length ? { taxIds } : {}),
    ...(order.billingAddress && !storeBilling ? { billing: order.billingAddress } : {}),
    ...(order.shippingAddress && order.clientOrderId === undefined ? { shipping: order.shippingAddress } : {}),
  } : null;
  return { lines, customer };
}

/** What a reopened sale leaves behind of its order (see `buildReopenCart`: its lines and customer only), or null when nothing. */
export function reopenLeftOut(order: StoreOrder): string | null {
  const left = [
    ...(order.coupons.length ? [`a discount (${order.coupons.map(({ code }) => code).join(', ')})`] : order.discountMinor > 0 ? ['a discount'] : []),
    ...(order.shipping.some(({ totalMinor }) => totalMinor > 0) ? ['shipping'] : []),
  ];
  if (!left.length) return null;
  return `Order #${order.reference} had ${left.join(' and ')}. ${left.length > 1 ? "They aren't" : "It isn't"} on this new sale.`;
}

// The hand-off from Orders to the Sale screen, which stays mounted under Orders: one pending order, taken once.
// Each request is its own object, so asking again for the same order counts as a new request.
export type ReopenRequest = { order: StoreOrder; storeUrl: string };
let pending: ReopenRequest | null = null;
const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** Asks the Sale screen to reopen `order`; a later request replaces one not yet taken. */
export function requestReopen(order: StoreOrder, storeUrl: string): void { pending = { order, storeUrl }; notify(); }

/** The pending request, cleared: a second call returns null, so a request is applied once. */
export function takeReopen(storeUrl: string): StoreOrder | null {
  const request = pending;
  if (request) { pending = null; notify(); }
  return request?.storeUrl === storeUrl ? request.order : null;
}

/** The pending request, re-rendering when one arrives or is taken. */
export function useReopenRequest(): ReopenRequest | null {
  return useSyncExternalStore(subscribe, () => pending, () => null);
}
