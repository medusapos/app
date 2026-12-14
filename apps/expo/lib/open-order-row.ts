import { isPartlyPaid, type OpenSale } from '@tallyui/pos';

/** Show time since parking in whole units; the sale on the till has no park time. */
export function openOrderAge(parkedAt: string | undefined, nowMs: number): string | undefined {
  if (parkedAt === undefined) return 'now';
  const minutes = (nowMs - Date.parse(parkedAt)) / 60_000;
  if (Number.isNaN(minutes)) return undefined;
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${Math.floor(minutes)} min`;
  const hours = minutes / 60;
  return hours < 24 ? `${Math.floor(hours)} h` : `${Math.floor(hours / 24)} d`;
}

/** An open sale is a till-local draft, not a Medusa order, so its state is the till's own. */
export function openOrderState(sale: Pick<OpenSale, 'current' | 'paidMinor' | 'balanceDueMinor' | 'awaitingStore'>): 'Paid · awaiting store' | 'On the till' | 'Partly paid' | 'Parked' {
  if (sale.awaitingStore === true) return 'Paid · awaiting store';
  if (sale.current) return 'On the till';
  return isPartlyPaid(sale) ? 'Partly paid' : 'Parked';
}
