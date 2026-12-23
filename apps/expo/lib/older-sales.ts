import { useEffect, useMemo, useState } from 'react';
import type { RxCollection } from 'rxdb';
import { defer } from 'rxjs';
import { watchFresh, type PosOrder } from '@tallyui/pos';

const empty: PosOrder[] = [];

/** This till's stored sales with these ids that are not in `recent`, which is only the latest 50. */
export function useOlderSales(orders: RxCollection<PosOrder> | null, recent: PosOrder[], ids: readonly string[]): PosOrder[] {
  // The set of missing ids as one string, so a new array with the same ids does not read again.
  const missing = useMemo(() => {
    const known = new Set(recent.map(order => order.id));
    return JSON.stringify([...new Set(ids)].filter(id => !known.has(id)).sort());
  }, [recent, ids]);
  const [snapshot, setSnapshot] = useState<{ orders: RxCollection<PosOrder>; sales: PosOrder[] }>();
  useEffect(() => {
    const wanted: string[] = JSON.parse(missing);
    if (!orders || !wanted.length) { setSnapshot(undefined); return; }
    // `defer` sends a store that can't be watched at all to `error` too, instead of throwing in the effect.
    const subscription = defer(() => watchFresh(orders, { selector: { id: { $in: wanted } } })).subscribe({
      next: sales => setSnapshot({ orders, sales }),
      error: () => {}, // A sale that can't be read stays the store's order.
    });
    return () => subscription.unsubscribe();
  }, [orders, missing]);
  return useMemo(() => {
    if (!snapshot || snapshot.orders !== orders) return empty;
    // Until a changed set is read, the sales already found stay: an open sheet must not close.
    const wanted = new Set<string>(JSON.parse(missing));
    return snapshot.sales.filter(order => wanted.has(order.id));
  }, [snapshot, orders, missing]);
}
