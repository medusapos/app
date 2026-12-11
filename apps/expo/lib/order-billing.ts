import { ConnectorUnauthorizedError, CustomerServiceError, type OrderAddress, type PaymentMethodKind, type SyncContext } from '@tallyui/core';
import { mapAddress } from './customer-billing';

// The address fields the Billing Address cell shows; the name, company and phone are neither read nor shown.
const BILLING_FIELDS = ['address_1', 'address_2', 'city', 'province', 'postal_code', 'country_code'];

/** The Orders table's Billing Address: street, city, state, postcode and country, joined; null when nothing is left. */
export function formatOrderAddress(address: OrderAddress | null | undefined): string | null {
  const parts = [address?.address1, address?.address2, address?.city, address?.state, address?.postcode,
    address?.country?.toUpperCase()].map((part) => part?.trim() ?? '').filter((part) => part !== '');
  return parts.length > 0 ? parts.join(', ') : null;
}

const livePayments = (order: unknown) => (order as { payment_collections?: { payments?: { canceled_at?: unknown }[] }[] } | null)
  ?.payment_collections?.flatMap(collection => collection?.payments ?? []).filter(payment => payment != null && payment.canceled_at == null);

// Mirrors the plugin's live-payment check and tillKind in tally/v1/orders/list.ts.
export function storeOrderTillKind(order: unknown): PaymentMethodKind | undefined {
  const row = order as { metadata?: { tally_payments?: unknown }; payment_collections?: { payments?: { canceled_at?: unknown }[] }[] } | null;
  const entries = row?.metadata?.tally_payments;
  if (!Array.isArray(entries) || !entries.length) return undefined;
  const live = livePayments(row);
  const kinds = new Set(entries.map(payment => payment?.method as unknown));
  const [kind] = kinds;
  return live?.length === 1 && kinds.size === 1 && (kind === 'cash' || kind === 'external') ? kind : undefined;
}

export type StoreOrderTenderedChange = { tenderedMinor: number; changeMinor: number };
const isFigure = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

// One tender only: the plugin records one Medusa payment per sale, so a split sale's legs can't be placed on its single payment row.
export function storeOrderTenderedChange(order: unknown): StoreOrderTenderedChange | null {
  const entries = (order as { metadata?: { tally_payments?: unknown } } | null)?.metadata?.tally_payments;
  if (!Array.isArray(entries) || entries.length !== 1 || livePayments(order)?.length !== 1) return null;
  const { tenderedMinor, changeMinor } = (entries[0] ?? {}) as { tenderedMinor?: unknown; changeMinor?: unknown };
  return isFigure(tenderedMinor) && isFigure(changeMinor) ? { tenderedMinor, changeMinor } : null;
}

/** The store orders' formatted billing addresses, tender kinds, notes and cashier refs by id: null for none; absent when not answered.
 *  TallyUI's StoreOrder has no billing address, so the app reads it from Medusa, as loadCustomerAddresses does. */
export async function loadOrderRowDetails(context: SyncContext, ids: string[]) {
  const billing = new Map<string, string | null>();
  const kinds = new Map<string, PaymentMethodKind | null>();
  const notes = new Map<string, string | null>();
  const shipping = new Map<string, string | null>();
  const registers = new Map<string, string | null>();
  const cashiers = new Map<string, string | null>();
  const taxIds = new Map<string, { type: string; value: string; country?: string }[] | null>();
  const tendered = new Map<string, StoreOrderTenderedChange | null>();
  if (ids.length === 0) return { billing, kinds, notes, shipping, registers, cashiers, taxIds, tendered };
  const query = ids.map((id) => `id[]=${encodeURIComponent(id)}`).join('&');
  const fields = ['id', ...BILLING_FIELDS.map((field) => `billing_address.${field}`), ...BILLING_FIELDS.map((field) => `shipping_address.${field}`), 'metadata',
    'payment_collections.payments.id', 'payment_collections.payments.canceled_at'].join(',');
  let response: Response;
  try {
    response = await (context.fetch ?? fetch)(`${context.baseUrl}/admin/orders?${query}&limit=${ids.length}&fields=${fields}`,
      { headers: context.headers, signal: context.signal });
  } catch (error) { throw new CustomerServiceError('network', error instanceof Error ? error.message : String(error)); }
  if (response.status === 401 || response.status === 403) throw new ConnectorUnauthorizedError(`HTTP ${response.status}`, response.status);
  if (!response.ok) throw new CustomerServiceError('server', `HTTP ${response.status}`, { status: response.status });
  const body = await response.json();
  if (!Array.isArray(body?.orders)) throw new CustomerServiceError('server', 'unexpected response', { status: response.status });
  const asked = new Set(ids);
  for (const order of body.orders as { id?: unknown; billing_address?: Record<string, unknown>; shipping_address?: Record<string, unknown>;
    metadata?: { tally_note?: unknown; tally_cashier_ref?: unknown; tally_customer_tax_ids?: unknown; tally_customer_billing?: unknown; tally_customer_shipping?: unknown; tally_client_id?: unknown; tally_register_id?: unknown } }[]) {
    if (typeof order?.id !== 'string' || !asked.has(order.id)) continue;
    const stored = order.billing_address;
    const kind = storeOrderTillKind(order);
    kinds.set(order.id, kind ?? null);
    tendered.set(order.id, storeOrderTenderedChange(order));
    const note = order.metadata?.tally_note;
    notes.set(order.id, typeof note === 'string' ? note.trim() || null : null);
    const cashier = order.metadata?.tally_cashier_ref;
    cashiers.set(order.id, typeof cashier === 'string' ? cashier.trim() || null : null);
    const entries = order.metadata?.tally_customer_tax_ids;
    const parsed = Array.isArray(entries) ? entries.flatMap(entry => {
      if (typeof entry !== 'object' || entry === null || ![Object.prototype, null].includes(Object.getPrototypeOf(entry))) return [];
      const { type, value, country } = entry as Record<string, unknown>;
      if (typeof type !== 'string' || !type || typeof value !== 'string' || !value) return [];
      return [typeof country === 'string' ? { type, value, country } : { type, value }];
    }) : [];
    taxIds.set(order.id, parsed.length ? parsed : null);
    const register = order.metadata?.tally_register_id;
    registers.set(order.id, typeof register === 'string' ? register.trim() || null : null);
    const customerBilling = order.metadata?.tally_customer_billing;
    if (customerBilling && typeof customerBilling === 'object' && !Array.isArray(customerBilling)) {
      billing.set(order.id, formatOrderAddress(customerBilling as OrderAddress));
    } else {
      // Customer billing identical to the store's address also shows “—” on a till sale.
      const storeBilling = order.metadata?.tally_client_id != null && BILLING_FIELDS.every(field => {
        const bill = String(stored?.[field] ?? '').trim();
        const ship = String(order.shipping_address?.[field] ?? '').trim();
        return field === 'country_code' ? bill.toUpperCase() === ship.toUpperCase() : bill === ship;
      });
      billing.set(order.id, !storeBilling && stored && typeof stored === 'object' ? formatOrderAddress(mapAddress(stored)) : null);
    }
    const customerShipping = order.metadata?.tally_customer_shipping;
    shipping.set(order.id, customerShipping && typeof customerShipping === 'object' && !Array.isArray(customerShipping)
      ? formatOrderAddress(customerShipping as OrderAddress)
      : order.metadata?.tally_client_id == null && order.shipping_address && typeof order.shipping_address === 'object'
        ? formatOrderAddress(mapAddress(order.shipping_address)) : null);
  }
  return { billing, kinds, notes, shipping, registers, cashiers, taxIds, tendered };
}
