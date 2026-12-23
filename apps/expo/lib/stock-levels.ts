import type { ProductEdit } from '@tallyui/core';
import { authHeaders } from './pos-connector';
import { PRODUCTS_EDIT_DENIED } from './products-area';
import type { Session } from './session';
const refusals: Record<number, 'invalid' | 'forbidden' | 'not_found' | undefined> = { 400: 'invalid', 403: 'forbidden', 404: 'not_found', 422: 'invalid' };
// Shorter than TallyUI's 15 s read timeout so a hung stock route never fails a price read.
export const STOCK_READ_TIMEOUT_MS = 8000;

/** Add the till location's fresh count to connector snapshots and submit absolute stock edits there. */
export function withStockEdit(base: ProductEdit, session: Pick<Session, 'baseUrl' | 'token'>, fetchImpl = globalThis.fetch,
  onUnavailable?: (message: string) => void): ProductEdit {
  const request = (query: string, body?: string, signal?: AbortSignal) => fetchImpl(`${session.baseUrl}/tally/v1/stock-levels${query}`, {
    method: body ? 'POST' : 'GET', headers: { ...authHeaders(session.token), 'Content-Type': 'application/json' }, body, signal });
  const get = (id?: string) => {
    if (!id) return undefined;
    const controller = new AbortController();
    let timer!: ReturnType<typeof setTimeout>;
    const timeout = new Promise<undefined>(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(undefined); }, STOCK_READ_TIMEOUT_MS);
    });
    const read = request(`?variantId=${encodeURIComponent(id)}`, undefined, controller.signal).then(async response => {
      if (response.status === 422) {
        const body = await response.json();
        if (body?.code === 'store_configuration' && typeof body.message === 'string') onUnavailable?.(body.message);
      }
      // The login lost the right while the screen was open: say why the count can't be changed.
      if (response.status === 403) onUnavailable?.(PRODUCTS_EDIT_DENIED);
      const level = response.status === 200 ? await response.json() : undefined;
      return level && { quantity: level.stockedQuantity, location: level.location };
    }).catch(() => undefined);
    return Promise.race([read, timeout]).finally(() => clearTimeout(timer));
  };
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
    // TallyUI's stock input in the product sheet takes a minus sign; the table's own cell refuses it with the same words.
    if (change.to < 0) return { status: 'refused', code: 'invalid', message: 'Enter a whole number of 0 or more.' };
    if (change.locationId === null) return { status: 'refused', code: 'invalid' };
    const response = await request('', JSON.stringify({ variantId: target.variantId, locationId: change.locationId,
      expectedStockedQuantity: change.from, stockedQuantity: change.to }));
    const code = refusals[response.status];
    if (code) return { status: 'refused', code };
    if (response.status !== 200 && response.status !== 409) throw new Error(`Stock update: ${response.status}`);
    const body = await response.json(), level = response.status === 409 ? body.level : body;
    const snapshot = { ...await base.read(context, target).catch(() => null), stockOnHand: { quantity: level.stockedQuantity, location: level.location } };
    return { status: response.status === 200 ? 'saved' : level.stockedQuantity === change.to && level.location?.id === change.locationId ? 'already' : 'conflict', snapshot };
  } };
}
