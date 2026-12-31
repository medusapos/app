import { ConnectorUnauthorizedError, CustomerServiceError, type Customer, type CustomerAddress, type SyncContext } from '@tallyui/core';

export type BillingFields = { address1: string; address2: string; city: string; state: string; postcode: string; country: string };
export const EMPTY_BILLING: BillingFields = { address1: '', address2: '', city: '', state: '', postcode: '', country: '' };
const keys = Object.keys(EMPTY_BILLING) as (keyof BillingFields)[];
export const BILLING_NOT_SAVED = 'The customer was saved, but not the address. Save again to try the address again.';
export const BILLING_LOAD_FAILED = "Couldn't load the stored addresses, so they can't be changed now. The other details can still be saved.";
export const BILLING_SAVE_FORBIDDEN = "The customer was saved, but not the address. Your account isn't allowed to change addresses on this store. Ask the store owner.";
export const BILLING_LOAD_FORBIDDEN = "Your account isn't allowed to read the stored addresses on this store. The other details can still be saved.";
export const BILLING_COUNTRY_HINT = "The stored country isn't a two-letter code. Choose a country from the list.";
export const SHIPPING_COUNTRY_HINT = "The stored shipping country isn't a two-letter code. Choose a country from the list.";

export function billingFields(address: CustomerAddress | undefined): BillingFields {
  return Object.fromEntries(keys.map((key) => [key, address?.[key] ?? ''])) as BillingFields;
}
export function billingCountryValid(fields: BillingFields): boolean {
  return /^(?:[a-z]{2})?$/i.test(fields.country.trim());
}
export function billingChanged(fields: BillingFields, stored: CustomerAddress | undefined): boolean {
  const previous = billingFields(stored);
  return keys.some((key) => key === 'country'
    ? fields[key].trim().toUpperCase() !== previous[key].trim().toUpperCase() : fields[key].trim() !== previous[key].trim());
}
export function billingAddress(fields: BillingFields, base: CustomerAddress): CustomerAddress {
  const address = { ...base };
  for (const key of keys) {
    const value = fields[key].trim();
    if (value) address[key] = key === 'country' ? value.toUpperCase() : value;
    else delete address[key];
  }
  return address;
}
export function hasBilling(fields: BillingFields): boolean {
  return keys.some((key) => fields[key].trim() !== '');
}

/** Reads the customer's default billing and default shipping addresses; a key is absent when there is no such address. */
export async function loadCustomerAddresses(context: SyncContext, id: string): Promise<{ billing?: CustomerAddress; shipping?: CustomerAddress }> {
  let response: Response;
  try {
    response = await (context.fetch ?? fetch)(`${context.baseUrl}/admin/customers/${encodeURIComponent(id)}?fields=id,*addresses`,
      { headers: context.headers, signal: context.signal });
  } catch (error) { throw new CustomerServiceError('network', error instanceof Error ? error.message : String(error)); }
  if (response.status === 401 || response.status === 403) throw new ConnectorUnauthorizedError(`HTTP ${response.status}`, response.status);
  if (!response.ok) throw new CustomerServiceError('server', `HTTP ${response.status}`, { status: response.status });
  const body = await response.json();
  if (!body?.customer) throw new CustomerServiceError('server', 'unexpected response', { status: response.status });
  const find = (flag: 'is_default_billing' | 'is_default_shipping') =>
    body.customer.addresses?.find((address: Record<string, unknown>) => address[flag] === true);
  const billing = find('is_default_billing');
  const shipping = find('is_default_shipping');
  return { ...(billing ? { billing: mapAddress(billing) } : {}), ...(shipping ? { shipping: mapAddress(shipping) } : {}) };
}
export function mapAddress(stored: Record<string, unknown>): CustomerAddress {
  const address: CustomerAddress = {};
  const mapping = { first_name: 'firstName', last_name: 'lastName', company: 'company', address_1: 'address1',
    address_2: 'address2', city: 'city', province: 'state', postal_code: 'postcode', country_code: 'country', phone: 'phone' } as const;
  for (const [source, key] of Object.entries(mapping)) {
    const value = stored[source];
    if (typeof value === 'string' && value !== '') address[key] = key === 'country' ? value.toUpperCase() : value;
  }
  return address;
}

export class BillingNotSavedError extends Error {
  constructor(readonly customer: Customer, readonly cause: unknown) {
    super(BILLING_NOT_SAVED);
    this.name = 'BillingNotSavedError';
  }
}
