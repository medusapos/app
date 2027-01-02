import { ConnectorUnauthorizedError, CustomerServiceError, minorUnitDigits, moneyFromMajor, type OrderAddress, type PaymentMethodKind, type SyncContext } from '@tallyui/core';
import { mapAddress } from './customer-billing';

// The Billing Address cell omits name and company. Phone is read separately for the Customer block only.
const BILLING_FIELDS = ['address_1', 'address_2', 'city', 'province', 'postal_code', 'country_code'];
const ADDRESS_FIELDS = [...BILLING_FIELDS, 'first_name', 'last_name', 'company'];
export type OrderRowAddresses = { billing: OrderAddress | null; shipping: OrderAddress | null };

/** The Orders table's Billing Address: street, city, state, postcode and country, joined; null when nothing is left. */
export function formatOrderAddress(address: OrderAddress | null | undefined): string | null {
  const parts = [address?.address1, address?.address2, address?.city, address?.state, address?.postcode,
    address?.country?.toUpperCase()].map((part) => part?.trim() ?? '').filter((part) => part !== '');
  return parts.length > 0 ? parts.join(', ') : null;
}

export function orderAddressLines(address: OrderAddress | null | undefined): string | null {
  if (!address) return null;
  const { firstName, lastName, company, address1, address2, city, state, postcode } = address;
  const country = address.country?.trim().toUpperCase();
  const names = country === 'CN' || country === 'JP' || country === 'TW' ? [lastName, firstName] : [firstName, lastName];
  const name = names.map(part => part?.trim()).filter(Boolean).join(' ');
  if (![name, company, address1, address2, city, postcode, country].some(part => part?.trim())) return null;
  return [name, company, address1, address2, city, state, postcode, country].map(part => part?.trim()).filter(Boolean).join('\n');
}

export function sameOrderAddress(a: OrderAddress | null | undefined, b: OrderAddress | null | undefined): boolean {
  const [left, right] = [a, b].map(address =>
    [address?.address1, address?.address2, address?.city, address?.state, address?.postcode, address?.country]
      .map(part => part?.trim().toLowerCase()).filter(Boolean).join('\n'));
  return left === right;
}

const livePayments = (order: unknown) => (order as { payment_collections?: { payments?: { canceled_at?: unknown; captured_at?: unknown }[] }[] } | null)
  ?.payment_collections?.flatMap(collection => collection?.payments ?? []).filter(payment => payment != null && payment.canceled_at == null);

// Mirrors the live-payment check in tally/v1/orders/list.ts, but also names mixed kinds where the plugin names only a single kind.
export function storeOrderTillKinds(order: unknown): readonly PaymentMethodKind[] | undefined {
  const row = order as { metadata?: { tally_payments?: unknown }; payment_collections?: { payments?: { canceled_at?: unknown }[] }[] } | null;
  const entries = row?.metadata?.tally_payments;
  if (!Array.isArray(entries) || !entries.length) return undefined;
  const live = livePayments(row);
  const kinds = [...new Set(entries.map(payment => payment?.method as unknown))];
  return live?.length === 1 && kinds.every((kind): kind is PaymentMethodKind => kind === 'cash' || kind === 'external') ? kinds : undefined;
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

/** What an order changed in Medusa Admin still has open: above 0 the customer owes, below 0 the shop does. */
export type OrderUnsettled = { owedMinor: number; inReturn: { name: string; quantity: number }[] };

// Null when nothing is open, a figure can't be read, or the order is canceled.
function orderUnsettled(order: { status?: unknown; currency_code?: unknown; summary?: unknown; credit_lines?: unknown; items?: unknown }): OrderUnsettled | null {
  const { status, currency_code: currency, credit_lines: credits } = order;
  const difference = (order.summary as { pending_difference?: unknown } | null | undefined)?.pending_difference;
  if (status === 'canceled' || typeof currency !== 'string' || typeof difference !== 'number' || !Array.isArray(credits)
    || credits.some((credit) => typeof credit?.amount !== 'number')) return null;
  const credited = credits.reduce((sum: number, credit) => sum + Math.abs(credit.amount), 0) * 10 ** minorUnitDigits(currency) >= 1;
  const minor = credited ? 0 : moneyFromMajor(Math.abs(difference), currency)?.amount ?? 0;
  const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
  const inReturn = (Array.isArray(order.items) ? order.items : []).flatMap((item) => {
    const quantity = item?.detail?.return_requested_quantity;
    return typeof quantity === 'number' && quantity > 0 ? [{ name: text(item.title) || text(item.product_title), quantity }] : [];
  });
  return minor || inReturn.length ? { owedMinor: difference < 0 && minor ? -minor : minor, inReturn } : null;
}

/** The store orders' formatted billing addresses, phones, tender kinds, notes and cashier refs by id: null for none; absent when not answered.
 *  TallyUI's StoreOrder has no billing address, so the app reads it from Medusa, as loadCustomerAddresses does. */
export async function loadOrderRowDetails(context: SyncContext, ids: string[]) {
  const addresses = new Map<string, OrderRowAddresses>();
  const billing = new Map<string, string | null>();
  const editable = new Map<string, { billing: boolean; shipping: boolean }>();
  const kinds = new Map<string, readonly PaymentMethodKind[] | null>();
  const notes = new Map<string, string | null>();
  const phones = new Map<string, string | null>();
  const modified = new Map<string, string | null>();
  const paid = new Map<string, string | null>();
  const shipping = new Map<string, string | null>();
  const registers = new Map<string, string | null>();
  const cashiers = new Map<string, string | null>();
  const tendered = new Map<string, StoreOrderTenderedChange | null>();
  const thumbnails = new Map<string, Map<string, string>>();
  const fulfilments = new Map<string, string | null>();
  const unsettled = new Map<string, OrderUnsettled | null>();
  if (ids.length === 0) return { addresses, billing, editable, kinds, notes, phones, modified, paid, shipping, registers, cashiers, tendered, thumbnails, fulfilments, unsettled };
  const query = ids.map((id) => `id[]=${encodeURIComponent(id)}`).join('&');
  const fields = ['id', ...ADDRESS_FIELDS.map((field) => `billing_address.${field}`), 'billing_address.phone', ...ADDRESS_FIELDS.map((field) => `shipping_address.${field}`), 'metadata',
    'payment_collections.payments.id', 'payment_collections.payments.canceled_at', 'payment_collections.payments.captured_at', 'updated_at', 'items.id', 'items.thumbnail',
    'status', 'currency_code', 'summary', 'credit_lines.amount', 'items.title', 'items.product_title', 'items.detail.return_requested_quantity'].join(',');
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
  for (const order of body.orders as { id?: unknown; updated_at?: unknown; fulfillment_status?: unknown; billing_address?: Record<string, unknown>; shipping_address?: Record<string, unknown>;
    items?: unknown; status?: unknown; currency_code?: unknown; summary?: unknown; credit_lines?: unknown;
    metadata?: { tally_note?: unknown; tally_cashier_ref?: unknown; tally_customer_billing?: unknown; tally_customer_shipping?: unknown; tally_client_id?: unknown; tally_register_id?: unknown } }[]) {
    if (typeof order?.id !== 'string' || !asked.has(order.id)) continue;
    const stored = order.billing_address;
    kinds.set(order.id, storeOrderTillKinds(order) ?? null);
    tendered.set(order.id, storeOrderTenderedChange(order));
    const pictures = new Map<string, string>();
    if (Array.isArray(order.items)) {
      for (const item of order.items) {
        if (typeof item?.id === 'string' && typeof item.thumbnail === 'string' && item.thumbnail.trim()) {
          pictures.set(item.id, item.thumbnail.trim());
        }
      }
    }
    thumbnails.set(order.id, pictures);
    // Medusa's order list answers this without being asked for it.
    fulfilments.set(order.id, typeof order.fulfillment_status === 'string' ? order.fulfillment_status : null);
    unsettled.set(order.id, orderUnsettled(order));
    const note = order.metadata?.tally_note;
    notes.set(order.id, typeof note === 'string' ? note.trim() || null : null);
    const updated = order.updated_at;
    modified.set(order.id, typeof updated === 'string' && Number.isFinite(Date.parse(updated)) ? updated : null);
    let latest: string | null = null;
    for (const { captured_at } of livePayments(order) ?? []) {
      if (typeof captured_at !== 'string' || !Number.isFinite(Date.parse(captured_at))) {
        latest = null;
        break;
      }
      if (latest === null || Date.parse(captured_at) > Date.parse(latest)) latest = captured_at;
    }
    // An order answered without its payments says nothing about when it was paid.
    if ('payment_collections' in order) paid.set(order.id, latest);
    const cashier = order.metadata?.tally_cashier_ref;
    cashiers.set(order.id, typeof cashier === 'string' ? cashier.trim() || null : null);
    const register = order.metadata?.tally_register_id;
    registers.set(order.id, typeof register === 'string' ? register.trim() || null : null);
    const customerBilling = order.metadata?.tally_customer_billing;
    let billingAddress: OrderAddress | null;
    if (customerBilling && typeof customerBilling === 'object' && !Array.isArray(customerBilling)) {
      billingAddress = customerBilling as OrderAddress;
    } else {
      // Customer billing identical to the store's address also shows “—” on a till sale.
      const storeBilling = order.metadata?.tally_client_id != null && BILLING_FIELDS.every(field => {
        const bill = String(stored?.[field] ?? '').trim();
        const ship = String(order.shipping_address?.[field] ?? '').trim();
        return field === 'country_code' ? bill.toUpperCase() === ship.toUpperCase() : bill === ship;
      });
      billingAddress = !storeBilling && stored && typeof stored === 'object' ? mapAddress(stored) : null;
    }
    const phone = billingAddress?.phone;
    phones.set(order.id, typeof phone === 'string' ? phone.trim() || null : null);
    const customerShipping = order.metadata?.tally_customer_shipping;
    editable.set(order.id, { billing: customerBilling == null, shipping: order.metadata?.tally_client_id == null && customerShipping == null });
    const shippingAddress = customerShipping && typeof customerShipping === 'object' && !Array.isArray(customerShipping)
      ? customerShipping as OrderAddress
      : order.metadata?.tally_client_id == null && order.shipping_address && typeof order.shipping_address === 'object'
        ? mapAddress(order.shipping_address) : null;
    addresses.set(order.id, { billing: billingAddress, shipping: shippingAddress });
    billing.set(order.id, formatOrderAddress(billingAddress));
    shipping.set(order.id, formatOrderAddress(shippingAddress));
  }
  return { addresses, billing, editable, kinds, notes, phones, modified, paid, shipping, registers, cashiers, tendered, thumbnails, fulfilments, unsettled };
}
