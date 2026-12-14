import { useEffect, useState } from 'react';
import type { ProductSort } from '@tallyui/pos';
import type { SessionStorage } from './session';

type Area = 'products' | 'customers';
type Sort = ProductSort | null;
type IsField = (field: string) => boolean;

export function loadAreaSort(storage: SessionStorage | null, baseUrl: string, area: Area, fallback: Sort, isField: IsField): Sort {
  try {
    const raw = storage?.getItem(`medusapos.${area}-sort.${baseUrl}`);
    if (raw == null) return fallback;
    const sort = JSON.parse(raw);
    if (sort === null) return null;
    return isField(sort.field) && (sort.dir === 'asc' || sort.dir === 'desc') ? sort : fallback;
  } catch { return fallback; }
}

export function saveAreaSort(storage: SessionStorage | null, baseUrl: string, area: Area, sort: Sort) {
  storage?.setItem(`medusapos.${area}-sort.${baseUrl}`, JSON.stringify(sort));
}

export function useAreaSort(storage: SessionStorage | null, baseUrl: string, area: Area, fallback: Sort, isField: IsField) {
  const [sort, setSort] = useState(() => loadAreaSort(storage, baseUrl, area, fallback, isField));
  useEffect(() => { setSort(loadAreaSort(storage, baseUrl, area, fallback, isField)); }, [storage, baseUrl, area, fallback, isField]);
  return [sort, (next: Sort) => { saveAreaSort(storage, baseUrl, area, next); setSort(next); }] as const;
}
