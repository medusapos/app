import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { deepEqual, type RxCollection } from 'rxdb';
import type { Subscription } from 'rxjs';
import { needsAttention, readFresh, watchFresh, type PosOrder } from '@tallyui/pos';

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
    const warned = new Map<string, PosOrder>();
    let writtenDuringRead: Set<string> | undefined = new Set();
    const publish = () => setSnapshot({ orders, sales: mergeSales(outstanding, [...successors, ...warned.values()]) });
    const writes = orders.eventBulks$.subscribe(({ events }) => {
      let changed = false;
      for (const { documentData } of events) {
        writtenDuringRead?.add(documentData.id);
        if (!documentData._deleted && documentData.syncStatus === 'applied' && needsAttention([documentData]).length) {
          const { _deleted, _meta, _attachments, _rev, ...order } = documentData;
          if (!deepEqual(warned.get(order.id), order)) {
            warned.set(order.id, order);
            changed = true;
          }
        } else if (warned.delete(documentData.id)) {
          changed = true;
        }
      }
      if (changed) publish();
    });
    void readFresh(orders, { selector: { syncStatus: 'applied', $or: [
      { warnings: { $exists: true } }, { localWarnings: { $exists: true } }, { lateSessionId: { $exists: true } },
    ] } }).then(sales => {
      if (!writtenDuringRead) return;
      let changed = false;
      for (const order of sales) {
        if (!writtenDuringRead.has(order.id) && needsAttention([order]).length) {
          warned.set(order.id, order);
          changed = true;
        }
      }
      writtenDuringRead = undefined;
      if (changed) publish();
    }, () => { writtenDuringRead = undefined; });
    const subscription = watchFresh(orders, { selector: { syncStatus: { $in: ['rejected', 'pending'] } } })
      .subscribe(sales => {
        if (deepEqual(outstanding, sales)) return;
        outstanding = sales;
        // needsAttention recognises a replaced refusal by the successor's saleId.
        const ids = sales.filter(order => order.syncStatus === 'rejected').map(order => order.id);
        if (ids.length !== refused.size || ids.some(id => !refused.has(id))) {
          refused = new Set(ids);
          successorWatch?.unsubscribe();
          // Until the new watch answers, the known successors stay: a replaced refusal must not flash as open.
          if (!ids.length) successors = [];
          successorWatch = ids.length ? watchFresh(orders, { selector: { saleId: { $in: ids } } })
            .subscribe(rows => {
              if (deepEqual(successors, rows)) return;
              successors = rows;
              publish();
            }) : undefined;
        }
        publish();
      });
    return () => {
      writtenDuringRead = undefined;
      writes.unsubscribe();
      subscription.unsubscribe();
      successorWatch?.unsubscribe();
    };
  }, [orders]);
  const sales = snapshot?.orders === orders ? snapshot.sales : empty;
  return <OutstandingSalesContext.Provider value={sales}>{children}</OutstandingSalesContext.Provider>;
}
