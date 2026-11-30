import { createMedusaAdminUserConnector, medusaAdminUserAuth, medusaOrderFilters } from '@tallyui/connector-medusa';
import { parseInfoCapabilities, SignInError, type OrderFilterField, type ServerCapabilities, type TallyConnector } from '@tallyui/core';
import { emailReceipt } from './receipt-email';

// Product cache names (pricedCacheName) and replication identifiers derive from this; it must never change.
export const POS_CONNECTOR_ID = 'medusa';
export function createPosConnector(): TallyConnector {
  return { ...createMedusaAdminUserConnector(), emailReceipt,
    // TallyUI#1526: remove this override at the bump that ships the fix and use the connector's own read.
    async capabilities({ baseUrl, headers, signal }) {
      let response: Response;
      try { response = await fetch(`${baseUrl}/tally/v1/info`, { method: 'GET', headers, signal }); }
      catch { return undefined; }
      if (response.status === 401) throw new SignInError('invalid_credentials', 'Medusa rejected the credentials reading capabilities (HTTP 401)');
      if (response.status === 404) return { orderCreate: 1 };
      if (!response.ok) return undefined;
      let body;
      try { body = await response.json(); } catch { return undefined; }
      const parsed = parseInfoCapabilities(body, (reason) => console.warn(`@tallyui/connector-medusa: ${reason}`));
      return parsed && body.cashRounding === true ? { ...parsed, cashRounding: true } : parsed;
    },
  };
}
// The filters listOrders honours for this store: register only from plugin contract 3 (the plugin's orders route).
export function storeOrderFilters(capabilities: ServerCapabilities | undefined): readonly OrderFilterField[] {
  return medusaOrderFilters(capabilities);
}
export function authHeaders(token: string): Record<string, string> {
  return medusaAdminUserAuth.getHeaders({ token });
}
