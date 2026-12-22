import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { RxCollection } from 'rxdb';
import type { Subscription } from 'rxjs';
import { watchFresh, type PosOrder } from '@tallyui/pos';

const empty: PosOrder[] = [];
const OutstandingSalesContext = createContext(empty);

export function useOutstandingSales() {
  return useContext(OutstandingSalesContext);
}

export function mergeSales(recent: PosOrder[], outstanding: PosOrder[]): PosOrder[] {
  const sales = new Map(recent.map(order => [order.id, order]));
  for (const order of outstanding) {
    if (!sales.has(order.id)) sales.set(order.id, order);
  }
  return [...sales.values()];
}

export function OutstandingSalesProvider({ orders, children }: {
  orders: RxCollection<PosOrder> | null; children: ReactNode;
}) {
  const [snapshot, setSnapshot] = useState<{ orders: RxCollection<PosOrder>; sales: PosOrder[] }>();
  useEffect(() => {
    setSnapshot(undefined);
    if (!orders) return;
    let outstanding: PosOrder[] = [];
    let successors: PosOrder[] = [];
    let refused = new Set<string>();
    let successorWatch: Subscription | undefined;
    const publish = () => setSnapshot({ orders, sales: mergeSales(outstanding, successors) });
    const subscription = watchFresh(orders, { selector: { syncStatus: { $in: ['rejected', 'pending'] } } })
      .subscribe(sales => {
        outstanding = sales;
        // needsAttention recognises a replaced refusal by the successor's saleId.
        const ids = sales.filter(order => order.syncStatus === 'rejected').map(order => order.id);
        if (ids.length !== refused.size || ids.some(id => !refused.has(id))) {
          refused = new Set(ids);
          successorWatch?.unsubscribe();
          // Until the new watch answers, the known successors stay: a replaced refusal must not flash as open.
          if (!ids.length) successors = [];
          successorWatch = ids.length ? watchFresh(orders, { selector: { saleId: { $in: ids } } })
            .subscribe(rows => { successors = rows; publish(); }) : undefined;
        }
        publish();
      });
    return () => {
      subscription.unsubscribe();
      successorWatch?.unsubscribe();
    };
  }, [orders]);
  const sales = snapshot?.orders === orders ? snapshot.sales : empty;
  return <OutstandingSalesContext.Provider value={sales}>{children}</OutstandingSalesContext.Provider>;
}
