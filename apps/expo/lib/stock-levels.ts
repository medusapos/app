import type { ProductEdit } from '@tallyui/core';
import { authHeaders } from './pos-connector';
import type { Session } from './session';
const refusals: Record<number, 'invalid' | 'forbidden' | 'not_found' | undefined> = { 400: 'invalid', 403: 'forbidden', 404: 'not_found', 422: 'invalid' };

/** Add the till location's fresh count to connector snapshots and submit absolute stock edits there. */
export function withStockEdit(base: ProductEdit, session: Pick<Session, 'baseUrl' | 'token'>, fetchImpl = globalThis.fetch): ProductEdit {
  const request = (query: string, body?: string) => fetchImpl(`${session.baseUrl}/tally/v1/stock-levels${query}`, {
    method: body ? 'POST' : 'GET', headers: { ...authHeaders(session.token), 'Content-Type': 'application/json' }, body });
  const get = (id?: string) => id ? request(`?variantId=${encodeURIComponent(id)}`).then(async response => {
    const level = response.status === 200 ? await response.json() : undefined;
    return level && { quantity: level.stockedQuantity, location: level.location }; }).catch(() => undefined) : undefined;
  return { async read(context, target) {
    const [snapshot, stockOnHand] = await Promise.all([base.read(context, target), get(target.variantId)]);
    return stockOnHand ? { ...snapshot, stockOnHand } : snapshot;
  }, async update(context, target, change) {
    if (change.field !== 'stockOnHand') {
      const result = await base.update(context, target, change);
      if (result.status === 'refused') return result;
      const stockOnHand = await get(target.variantId);
      return stockOnHand ? { ...result, snapshot: { ...result.snapshot, stockOnHand } } : result;
    }
    if (change.locationId === null) return { status: 'refused', code: 'invalid' };
    const response = await request('', JSON.stringify({ variantId: target.variantId, locationId: change.locationId,
      expectedStockedQuantity: change.from, stockedQuantity: change.to }));
    const code = refusals[response.status];
    if (code) return { status: 'refused', code };
    if (response.status !== 200 && response.status !== 409) throw new Error(`Stock update: ${response.status}`);
    const body = await response.json(), level = response.status === 409 ? body.level : body;
    const snapshot = { ...await base.read(context, target).catch(() => null), stockOnHand: { quantity: level.stockedQuantity, location: level.location } };
    return { status: response.status === 200 ? 'saved' : level.stockedQuantity === change.to ? 'already' : 'conflict', snapshot };
  } };
}
