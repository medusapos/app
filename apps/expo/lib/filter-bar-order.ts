import { useCallback, useEffect, useState } from 'react';
import { FILTER_BAR_IDS, type FilterBarId } from './product-settings';
import type { SessionStorage } from './session';

// v2's Filter bar drag handles (AUDIT 3): the order of the Sale's bar filters on this device, kept apart from the switches.
export const DEFAULT_FILTER_BAR_ORDER: FilterBarId[] = [...FILTER_BAR_IDS];
const PREFIX = 'medusapos.filter-bar-order.';

// Known ids in stored order, each once; a missing one goes on the end in default order.
export function loadFilterBarOrder(storage: SessionStorage | null, baseUrl: string): FilterBarId[] {
  try {
    const value: unknown = JSON.parse(storage?.getItem(PREFIX + baseUrl) ?? 'null');
    if (!Array.isArray(value)) return DEFAULT_FILTER_BAR_ORDER;
    const order = FILTER_BAR_IDS.filter((id) => value.includes(id)).sort((first, second) => value.indexOf(first) - value.indexOf(second));
    return [...order, ...FILTER_BAR_IDS.filter((id) => !order.includes(id))];
  } catch { return DEFAULT_FILTER_BAR_ORDER; }
}

export function saveFilterBarOrder(storage: SessionStorage | null, baseUrl: string, order: FilterBarId[]): void {
  storage?.setItem(PREFIX + baseUrl, JSON.stringify(order));
}

const listeners = new Set<() => void>();
export function useFilterBarOrder(storage: SessionStorage | null, baseUrl: string): {
  order: FilterBarId[]; saveOrder: (next: FilterBarId[]) => void; resetOrder: () => void;
} {
  const [order, setOrder] = useState(() => loadFilterBarOrder(storage, baseUrl));
  useEffect(() => {
    const reload = () => setOrder(loadFilterBarOrder(storage, baseUrl));
    reload(); listeners.add(reload);
    return () => { listeners.delete(reload); };
  }, [storage, baseUrl]);
  const saveOrder = useCallback((next: FilterBarId[]) => {
    saveFilterBarOrder(storage, baseUrl, next); listeners.forEach((listener) => listener());
  }, [storage, baseUrl]);
  return { order, saveOrder, resetOrder: useCallback(() => saveOrder(DEFAULT_FILTER_BAR_ORDER), [saveOrder]) };
}
