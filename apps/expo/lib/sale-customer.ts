import type { Customer } from '@tallyui/core';
import type { CustomerSummary } from '@tallyui/pos';

export function withSaleTaxIds(summary: CustomerSummary, current: CustomerSummary | null | undefined): CustomerSummary {
  return current?.id === summary.id && current.taxIds?.length ? { ...summary, taxIds: current.taxIds } : summary;
}

// Keep the customer addresses so order.create 11 can send the customer's billing on the order.
export function saleCustomer(customer: Customer): CustomerSummary {
  return {
    id: customer.id, name: customer.name,
    ...(customer.email ? { email: customer.email } : {}),
    ...(customer.billing ? { billing: customer.billing } : {}),
    ...(customer.shipping ? { shipping: customer.shipping } : {}),
  };
}
