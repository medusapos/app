import { useMemo } from 'react';
import type { SessionStorage } from './session';

export function useCashierColumnStorage(storage: SessionStorage | null, email: string) {
  const cashier = email.trim().toLowerCase();
  return useMemo<SessionStorage | null>(() => {
    if (!storage || !cashier) return storage;
    const ownKey = (key: string) => key + '|' + cashier;
    return {
      getItem: (key) => storage.getItem(ownKey(key)) ?? storage.getItem(key),
      setItem: (key, value) => storage.setItem(ownKey(key), value),
      removeItem: (key) => storage.removeItem(ownKey(key)),
    };
  }, [storage, cashier]);
}
