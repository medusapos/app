import { createMedusaAdminUserConnector, medusaAdminUserAuth, medusaOrderFilters } from '@tallyui/connector-medusa';
import type { OrderFilterField, ServerCapabilities, TallyConnector } from '@tallyui/core';
import { emailReceipt, type EmailReceiptRequest } from './receipt-email';

export type PosConnector = Omit<TallyConnector, 'emailReceipt'> & { emailReceipt?: EmailReceiptRequest };
// Product cache names (pricedCacheName) and replication identifiers derive from this; it must never change.
export const POS_CONNECTOR_ID = 'medusa';
// The id is the till's stock location; stock then counts only that location.
export function createPosConnector(stockLocationId?: string): PosConnector {
  const connector = stockLocationId ? createMedusaAdminUserConnector({ stockLocationId }) : createMedusaAdminUserConnector();
  return { ...connector, emailReceipt };
}
// The filters listOrders honours for this store: register only from plugin contract 3 (the plugin's orders route).
export function storeOrderFilters(capabilities: ServerCapabilities | undefined): readonly OrderFilterField[] {
  return medusaOrderFilters(capabilities);
}
export function authHeaders(token: string): Record<string, string> {
  return medusaAdminUserAuth.getHeaders({ token });
}
