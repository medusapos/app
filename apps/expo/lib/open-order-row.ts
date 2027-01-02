import { isPartlyPaid, openSales, type OpenSale, type Order, type ParkedOrderSummary } from '@tallyui/pos';

/** `cashierName` is set on another cashier's sale only. */
export type TillOpenSale = OpenSale & { unfinished?: boolean; cashierName?: string };

export function markUnfinished(sales: OpenSale[], parked: ReadonlyArray<Pick<ParkedOrderSummary, 'id' | 'unfinished'>>): TillOpenSale[] {
  const unfinishedIds = new Set(parked.filter(draft => draft.unfinished !== undefined).map(draft => draft.id));
  return sales.map(sale => unfinishedIds.has(sale.id) ? { ...sale, unfinished: true } : sale);
}

/** The parked sales other cashiers left on this device, without the sale on the till. */
export function otherCashiersSales(order: Order, parked: readonly ParkedOrderSummary[], email: string, names: Readonly<Record<string, string>>): TillOpenSale[] {
  const others = parked.filter(({ parkedBy }) => parkedBy && parkedBy !== email);
  return markUnfinished(openSales(order, others), others).filter(sale => !sale.current)
    .map(sale => ({ ...sale, cashierName: names[sale.parkedBy!] || sale.parkedBy }));
}

export function openOrderItems({ lines, itemCount, firstItem }: Pick<OpenSale, 'lines' | 'itemCount' | 'firstItem'>): string {
  if (!lines?.length) return itemCount >= 3 ? `${itemCount} items · ${firstItem}` : firstItem ?? '';
  const items = lines.map(({ name, quantity }) => quantity === 1 ? name : `${name} ×${quantity}`).join(', ');
  return lines.length >= 3 ? `${lines.length} items · ${items}` : items;
}

export function isOpenOrderStale(since: string | undefined, nowMs: number): boolean {
  return since !== undefined && nowMs - Date.parse(since) >= 60 * 60_000;
}

/** Show time since the sale was opened (else since it was parked) in whole units; with neither, 'now'. */
export function openOrderAge(since: string | undefined, nowMs: number): string | undefined {
  if (since === undefined) return 'now';
  const minutes = (nowMs - Date.parse(since)) / 60_000;
  if (Number.isNaN(minutes)) return undefined;
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${Math.floor(minutes)} min`;
  const hours = minutes / 60;
  return hours < 24 ? `${Math.floor(hours)} h` : `${Math.floor(hours / 24)} d`;
}

/** An open sale is a till-local draft, not a Medusa order, so its state is the till's own. */
export function openOrderState(sale: Pick<TillOpenSale, 'current' | 'paidMinor' | 'balanceDueMinor' | 'awaitingStore' | 'unfinished'>): 'Paid · awaiting store' | 'On the till' | 'Unfinished' | 'Partly paid' | 'Parked' {
  if (sale.awaitingStore === true) return 'Paid · awaiting store';
  if (sale.current) return 'On the till';
  if (sale.unfinished === true) return 'Unfinished';
  return isPartlyPaid(sale) ? 'Partly paid' : 'Parked';
}
