import { useEffect, useState } from 'react';
import { watchFresh, type PosOrder } from '@tallyui/pos';
import type { RxCollection } from 'rxdb';
import { registerCollections } from './order-store';
import { useOutboxContext } from './outbox-context';
import { useRegister } from './register-context';

/** The closures whose closing command has this status, by default taken by the store; null until the till's commands have been read. */
export function useAppliedClosures(orders: RxCollection<PosOrder> | null, status: 'applied' | 'pending' = 'applied'): Set<string> | null {
  const [appliedIds, setAppliedIds] = useState<Set<string> | null>(null);
  useEffect(() => {
    if (!orders) return;
    const subscription = watchFresh(registerCollections(orders).commands, { selector: { type: 'register.closure.submit' } }).subscribe((commands) => {
      const ids = new Set<string>();
      for (const { key, payload, syncStatus } of commands) {
        if (syncStatus !== status) continue;
        const id = (key.startsWith('closure.submit:') && key.slice('closure.submit:'.length)) || payload.closureId;
        if (typeof id === 'string') ids.add(id);
      }
      setAppliedIds(ids);
    });
    return () => { subscription.unsubscribe(); setAppliedIds(null); };
  }, [orders, status]);
  return appliedIds;
}

/** The last closure's line while its closing command waits after a failed send; one that needs someone to act doesn't send by itself. */
export function useLastClosureWaiting(): string | undefined {
  const { register: { session, lastClosure }, registerOutbox } = useRegister();
  const { orders } = useOutboxContext();
  const pendingIds = useAppliedClosures(lastClosure && !session ? orders : null, 'pending');
  if (!lastClosure || !pendingIds?.has(lastClosure.id)) return;
  const { lastRetryReason, rejected = 0, authRequired, refused } = registerOutbox.state;
  if (rejected > 0 || authRequired || refused) return 'Waiting for the store to answer.';
  return lastRetryReason ? 'Waiting for the store to answer. It sends by itself.' : undefined;
}
