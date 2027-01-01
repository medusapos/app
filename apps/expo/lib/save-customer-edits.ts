import type { CustomerFormValues } from '@tallyui/components';
import { ConnectorUnauthorizedError, CustomerServiceError, type Customer, type CustomerAddress, type CustomerPatch } from '@tallyui/core';

export const CUSTOMER_GONE = 'This customer is no longer in the store.';
/** An update was refused because the store no longer has the customer; the editor shows its message. */
export class CustomerGoneError extends CustomerServiceError {
  constructor() { super('invalid', CUSTOMER_GONE, { status: 404 }); }
}

/**
 * Saves an edit of a stored customer: only the trimmed name, email, phone and company fields that differ from `customer`,
 * plus the billing and shipping addresses the editor decided to write. Returns the updated customer, or null when nothing
 * changed. An address can be answered with 404 too, so after one `getCustomer` says whether the customer is gone.
 * `unanswered`: what earlier Saves sent that the store may hold; a field that differs from any of them is sent too.
 */
export async function saveCustomerEdits(update: (id: string, patch: CustomerPatch) => Promise<Customer>, customer: Customer,
  values: CustomerFormValues, billing: CustomerAddress | undefined, shipping: CustomerAddress | undefined,
  getCustomer?: (id: string) => Promise<Customer | null>, unanswered: readonly CustomerFormValues[] = []): Promise<Customer | null> {
  const patch: CustomerPatch = {};
  for (const field of ['firstName', 'lastName', 'email', 'phone', 'company'] as const) {
    const value = (values[field] ?? '').trim();
    if (value !== (customer[field] ?? '') || unanswered.some((sent) => value !== (sent[field] ?? '').trim())) patch[field] = value;
  }
  if (billing !== undefined) patch.billing = billing;
  if (shipping !== undefined) patch.shipping = shipping;
  if (!Object.keys(patch).length) return null;
  try {
    return await update(customer.id, patch);
  } catch (refused) {
    if (!getCustomer || !(refused instanceof CustomerServiceError) || refused.status !== 404) throw refused;
    const found = await getCustomer(customer.id).catch((error) => {
      throw error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized' ? error : refused;
    });
    throw found ? refused : new CustomerGoneError();
  }
}
