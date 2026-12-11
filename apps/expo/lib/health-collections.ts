import { useEffect, useState } from 'react';
import type { TallyDatabase } from '@tallyui/database';
import { useCollectionSize } from './collection-sizes';
import { refundsCollection } from './order-store';
import { useOutboxOrders } from './outbox-context';
import { authHeaders, POS_CONNECTOR_ID } from './pos-connector';
import { onOpenCachesChange, openProductCacheFor } from './product-cache';
import type { Session } from './session';
import type { SyncState } from './use-replicated-products';

const paths = { products: '/admin/products', variants: '/admin/product-variants', customers: '/admin/customers' } as const;
type ServerKey = keyof typeof paths;

export async function fetchServerCount(baseUrl: string, token: string, path: (typeof paths)[ServerKey], fetchImpl = globalThis.fetch): Promise<number | null> {
  try {
    const response = await fetchImpl(`${baseUrl}${path}?limit=1&fields=id`, { method: 'GET', headers: authHeaders(token) });
    if (!response.ok) return null;
    const { count } = await response.json();
    return typeof count === 'number' && Number.isFinite(count) && count >= 0 ? count : null;
  } catch {
    return null;
  }
}

export function deviceRecordCount(counts: Record<'products' | 'orders' | 'refunds', { device: number | null }>): number | null {
  const known = [counts.products.device, counts.orders.device, counts.refunds.device].filter((count) => count !== null);
  return known.length ? known.reduce((sum, count) => sum + count, 0) : null;
}

export function coverage(device: number | null, server: number | null): number | null {
  if (device === null || server === null) return null;
  if (server === 0) return device === 0 ? 1 : 0;
  return Math.min(device / server, 1);
}

export function lastCheckText(lastSyncedAt: Date | null | undefined, pullState: SyncState | undefined, now: number): string {
  const lead = pullState === 'offline' ? 'Offline' : pullState === 'error' ? "Your store isn't answering" : 'Watching your store for changes';
  if (!lastSyncedAt) return `${lead} · first check pending…`;
  const seconds = Math.max(0, Math.floor((now - lastSyncedAt.getTime()) / 1000));
  const ago = seconds < 60 ? `${seconds} ${seconds === 1 ? 'second' : 'seconds'} ago`
    : seconds < 3600 ? `${Math.floor(seconds / 60)} min ago` : `${Math.floor(seconds / 3600)} h ago`;
  return `${lead} · last check: ${ago}`;
}

export function syncDotTone(pullState: SyncState | undefined): 'live' | 'down' {
  return pullState === 'offline' || pullState === 'error' ? 'down' : 'live';
}

export function useHealthCollections({ baseUrl, token }: Session) {
  const orders = useOutboxOrders();
  const refunds = refundsCollection(orders);
  const [products, setProducts] = useState<TallyDatabase['products']>();
  const [orderCount, setOrderCount] = useState<number | null>(null);
  const [refundCount, setRefundCount] = useState<number | null>(null);
  const [catalog, setCatalog] = useState<{ products: number; variants: number } | null>(null);
  const [server, setServer] = useState<Partial<Record<ServerKey, number | null>>>({});

  useEffect(() => {
    let live = true;
    setServer({});
    for (const key of Object.keys(paths) as ServerKey[]) {
      void fetchServerCount(baseUrl, token, paths[key]).then((count) => {
        if (live) setServer((previous) => ({ ...previous, [key]: count }));
      });
    }
    return () => { live = false; };
  }, [baseUrl, token]);

  useEffect(() => {
    setOrderCount(null);
    setRefundCount(null);
    const sales = orders?.count().$.subscribe(setOrderCount);
    const refundCounts = refunds?.count().$.subscribe(setRefundCount);
    return () => { sales?.unsubscribe(); refundCounts?.unsubscribe(); };
  }, [orders, refunds]);

  useEffect(() => {
    let current: TallyDatabase | null | undefined = null;
    const subscribe = (cache: TallyDatabase | undefined) => cache?.products?.find().$.subscribe((products) => {
      setCatalog({ products: products.length, variants: products.reduce((sum, product) => sum + (product.variants?.length ?? 0), 0) });
    });
    let subscription: ReturnType<typeof subscribe>;
    const resolve = () => {
      const cache = openProductCacheFor(POS_CONNECTOR_ID, baseUrl) as TallyDatabase | undefined;
      if (cache === current) return;
      subscription?.unsubscribe();
      current = cache;
      setProducts(cache?.products);
      setCatalog(null);
      subscription = subscribe(cache);
    };
    const unsubscribe = onOpenCachesChange(resolve);
    resolve();
    return () => { unsubscribe(); subscription?.unsubscribe(); };
  }, [baseUrl]);

  const productSize = useCollectionSize(products, catalog?.products ?? null);
  const orderSize = useCollectionSize(orders, orderCount);
  const refundSize = useCollectionSize(refunds, refundCount);
  return {
    products: { device: catalog?.products ?? null, server: server.products ?? null, size: productSize },
    variants: { device: catalog?.variants ?? null, server: server.variants ?? null, size: null },
    orders: { device: orderCount, server: null, size: orderSize }, refunds: { device: refundCount, server: null, size: refundSize },
    customers: { device: null, server: server.customers ?? null, size: null },
  };
}
