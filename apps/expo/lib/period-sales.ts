import { useEffect, useRef, useState } from 'react';
import type { RxCollection } from 'rxdb';
import { watchFresh, type PosOrder } from '@tallyui/pos';
import { countedSales, localDayStartIso } from './reports';

/** The till's counted sales rung up, or sent again with the time put right, on or after the day `from`. `null` reads nothing and keeps the last ones. */
export function usePeriodSales(orders: RxCollection<PosOrder> | null, from: string | null): PosOrder[] {
  const [sales, setSales] = useState<PosOrder[]>([]);
  const reads = useRef<{ period?: PosOrder[]; resent?: PosOrder[] }>({});
  const reading = !!orders && from !== null;
  const start = from === null ? '' : localDayStartIso(from);
  const settle = useRef(() => {});
  settle.current = () => {
    const { period, resent } = reads.current;
    if (!period || !resent) return;
    const found = [...new Map([...period, ...resent].map((sale) => [sale.id, sale])).values()];
    setSales(countedSales(found).filter(({ createdAt, sendAt }) => createdAt >= start || (sendAt !== undefined && sendAt >= start)));
  };
  useEffect(() => {
    if (!orders || !reading) return;
    const subscription = watchFresh(orders, { selector: { createdAt: { $gte: start } } })
      .subscribe((rows) => { reads.current.period = rows; settle.current(); });
    return () => { subscription.unsubscribe(); reads.current.period = undefined; };
  }, [orders, reading, start]);
  // `sendAt` has no index, so this read of the whole collection doesn't start again with the period.
  useEffect(() => {
    if (!orders || !reading) return;
    const subscription = watchFresh(orders, { selector: { sendAt: { $exists: true } } })
      .subscribe((rows) => { reads.current.resent = rows; settle.current(); });
    return () => { subscription.unsubscribe(); reads.current.resent = undefined; };
  }, [orders, reading]);
  return sales;
}
