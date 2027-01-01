import type { SyncContext } from '@tallyui/core';

const PER_PAGE = 100;
const MAX_PAGES = 20; // 2,000 orders per round.

/** What the plugin's order list says of an order that Reports needs. Its refunds carry no date: that takes a read by id. */
export type ChangedOrder = { id: string; clientOrderId?: string; refunds: { id: string; amountMinor: number }[] };

const isRow = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

function isChangedOrder(row: unknown): row is ChangedOrder {
  return isRow(row) && typeof row.id === 'string' && row.id !== ''
    && (row.clientOrderId === undefined || typeof row.clientOrderId === 'string')
    && Array.isArray(row.refunds) && row.refunds.every((refund) => isRow(refund) && typeof refund.id === 'string' && Number.isFinite(refund.amountMinor));
}

/**
 * The store's orders placed before `instant` that changed at or after it, a refund included, from every sales channel
 * (plugin contract 23). It throws on a page that fails, can't be read or brings no new order while
 * more are promised.
 */
export async function changedOrders(context: SyncContext, instant: string): Promise<{ orders: ChangedOrder[]; complete: boolean }> {
  const combined = new Map<string, ChangedOrder>();
  for (let round = 1; round <= 2; round += 1) {
    const found = new Map<string, ChangedOrder>();
    const totals: unknown[] = [];
    let capped = false;
    for (let page = 1; ; page += 1) {
      const params = new URLSearchParams({ page: String(page), perPage: String(PER_PAGE), modifiedAfter: instant, before: instant, allChannels: 'true' });
      const response = await (context.fetch ?? fetch)(`${context.baseUrl}/tally/v1/orders?${params}`, { headers: context.headers, signal: context.signal });
      if (!response.ok) throw new Error(`Changed orders: HTTP ${response.status}`);
      const body: unknown = await response.json();
      if (!isRow(body) || !Array.isArray(body.orders) || !body.orders.every(isChangedOrder) || typeof body.hasMore !== 'boolean')
        throw new Error('Changed orders: unexpected answer');
      totals.push(body.total);
      const before = found.size;
      for (const order of body.orders) found.set(order.id, order);
      if (!body.hasMore) break;
      if (found.size === before) throw new Error('Changed orders: a page brought no new order');
      if (page === MAX_PAGES) { capped = true; break; }
    }
    // If one order leaves as another joins, all totals can fit despite a missed order. The next read finds it, if there is one.
    if (!capped && (totals.length === 1 || totals.some((total) => typeof total !== 'number') || totals.every((total) => total === found.size)))
      return { orders: [...found.values()], complete: true };
    for (const [id, order] of found) combined.set(id, order);
    if (capped) break;
  }
  return { orders: [...combined.values()], complete: false };
}
