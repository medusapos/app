import { useEffect, useState } from 'react';
import { watchFresh, type PosOrder } from '@tallyui/pos';
import type { RxCollection } from 'rxdb';
import { registerCollections } from './order-store';

/** The closures whose closing command the store has taken; null until the till's commands have been read. */
export function useAppliedClosures(orders: RxCollection<PosOrder> | null): Set<string> | null {
  const [appliedIds, setAppliedIds] = useState<Set<string> | null>(null);
  useEffect(() => {
    if (!orders) return;
    const subscription = watchFresh(registerCollections(orders).commands, { selector: { type: 'register.closure.submit' } }).subscribe((commands) => {
      const ids = new Set<string>();
      for (const { key, payload, syncStatus } of commands) {
        if (syncStatus !== 'applied') continue;
        const id = (key.startsWith('closure.submit:') && key.slice('closure.submit:'.length)) || payload.closureId;
        if (typeof id === 'string') ids.add(id);
      }
      setAppliedIds(ids);
    });
    return () => { subscription.unsubscribe(); setAppliedIds(null); };
  }, [orders]);
  return appliedIds;
}
