import { createMedusaAdminUserConnector, medusaAdminUserAuth, medusaOrderFilters } from '@tallyui/connector-medusa';
import type { OrderFilterField, ServerCapabilities, SyncContext, TallyConnector } from '@tallyui/core';
import { orderTaxNamesFetch } from './order-tax-names';
import { emailReceipt } from './receipt-email';

// Product cache names (pricedCacheName) and replication identifiers derive from this; it must never change.
export const POS_CONNECTOR_ID = 'medusa';
// The id is the till's stock location; stock then counts only that location.
export function createPosConnector(stockLocationId?: string): TallyConnector {
  const connector = stockLocationId ? createMedusaAdminUserConnector({ stockLocationId }) : createMedusaAdminUserConnector();
  const { listOrders, getOrders } = connector;
  // Two tax names in one code and rate would show as the first; remove when the pinned TallyUI names such a group itself (issue 1936).
  const named = (context: SyncContext): SyncContext => ({ ...context, fetch: orderTaxNamesFetch(context.fetch) });
  return {
    ...connector, emailReceipt,
    ...(listOrders ? { listOrders: (context, query) => listOrders(named(context), query) } : {}),
    ...(getOrders ? { getOrders: (context, ids) => getOrders(named(context), ids) } : {}),
  };
}
// The filters listOrders honours for this store: register only from plugin contract 3 (the plugin's orders route).
export function storeOrderFilters(capabilities: ServerCapabilities | undefined): readonly OrderFilterField[] {
  return medusaOrderFilters(capabilities);
}
export function authHeaders(token: string): Record<string, string> {
  return medusaAdminUserAuth.getHeaders({ token });
}
