import { useCallback, useEffect, useMemo, useState } from 'react';
import type { CommandWarning, CustomerAddress } from '@tallyui/core';
import type { CustomerSummary } from '@tallyui/pos';
import type { SessionStorage } from './session';

// v2 keeps this as a store setting; Medusa has none, so it is kept per till per store.
const PREFIX = 'medusapos.default-customer.';
function isAddress(value: unknown): value is CustomerAddress {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.values(value).every((field) => typeof field === 'string');
}
export function loadDefaultCustomer(storage: SessionStorage | null, baseUrl: string): CustomerSummary | null {
  try {
    const value = JSON.parse(storage?.getItem(PREFIX + baseUrl) ?? 'null') as Partial<CustomerSummary> | null;
    if (!value || typeof value !== 'object' || typeof value.id !== 'string' || !value.id
      || typeof value.name !== 'string' || ('email' in value && typeof value.email !== 'string')) return null;
    return { id: value.id, name: value.name, ...(value.email !== undefined ? { email: value.email } : {}),
      ...(isAddress(value.billing) ? { billing: value.billing } : {}), ...(isAddress(value.shipping) ? { shipping: value.shipping } : {}) };
  } catch { return null; }
}
export function saveDefaultCustomer(storage: SessionStorage | null, baseUrl: string, customer: CustomerSummary | null): void {
  if (customer) {
    const { id, name, email, billing, shipping } = customer;
    storage?.setItem(PREFIX + baseUrl, JSON.stringify({ id, name, email, billing, shipping }));
  }
  else storage?.removeItem(PREFIX + baseUrl);
}

const listeners = new Set<() => void>();
function notify() { listeners.forEach((listener) => listener()); }
export function refreshDefaultCustomerAddresses(
  storage: SessionStorage | null, baseUrl: string, id: string, addresses: { billing?: CustomerAddress; shipping?: CustomerAddress },
): CustomerSummary | null {
  const customer = loadDefaultCustomer(storage, baseUrl);
  if (customer?.id !== id) return null;
  const { billing, shipping, ...summary } = customer;
  const updated = { ...summary, ...addresses };
  saveDefaultCustomer(storage, baseUrl, updated);
  notify();
  return updated;
}
export function forgetDeletedDefaultCustomer(
  storage: SessionStorage | null, baseUrl: string, warnings: readonly CommandWarning[] | undefined,
): boolean {
  const customer = loadDefaultCustomer(storage, baseUrl);
  // No default stored: nothing to forget, even for a warning without a customerId.
  if (!customer || !warnings?.some((warning) => warning.code === 'customer_ignored' && warning.customerId === customer.id)) return false;
  saveDefaultCustomer(storage, baseUrl, null);
  notify();
  return true;
}
export function useDefaultCustomer(storage: SessionStorage | null, baseUrl: string): {
  customer: CustomerSummary | null; save: (c: CustomerSummary | null) => void;
} {
  const initial = useMemo(() => loadDefaultCustomer(storage, baseUrl), [storage, baseUrl]);
  const [customer, setCustomer] = useState(initial);
  useEffect(() => {
    setCustomer(initial);
    const reload = () => setCustomer(loadDefaultCustomer(storage, baseUrl));
    listeners.add(reload);
    return () => { listeners.delete(reload); };
  }, [storage, baseUrl, initial]);
  const save = useCallback((c: CustomerSummary | null) => {
    saveDefaultCustomer(storage, baseUrl, c); notify();
  }, [storage, baseUrl]);
  return { customer, save };
}
