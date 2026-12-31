import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { filter, firstValueFrom } from 'rxjs';

import {
  createTallyDatabase, getStorageHealth, isFingerprintResultCurrent, startFingerprintReconcile,
  startIdReconcile, startReplication, startStockReconcile, STOCK_LEVELS_COLLECTION, type IdReconcileResult,
} from '@tallyui/database';
import type { SyncContext, SyncNotice, TallyConnector } from '@tallyui/core';
import { MEDUSA_CALCULATED_PRICE_RECONCILE_INTERVAL_MS } from '@tallyui/connector-medusa';
import { stockOverlay$ } from '@tallyui/pos';
import {
  deleteLegacyProductCache, isUnauthorizedError, openProductCache, pricedCacheName, productCacheStorage, recordProductCache,
  sweepProductCaches,
} from './product-cache';
import { reportStorageStartFailure, storageStartFailureOf } from './live-tab';
import { watchStorageHealth } from './storage-health';
import { exposeE2eHook } from './e2e-debug';

export type SyncState = 'connecting' | 'syncing' | 'synced' | 'error' | 'offline';

export function classifyReplicationError(err: unknown): 'unauthorized' | 'http' | 'offline' {
  if (isUnauthorizedError(err)) return 'unauthorized';
  const error = err as { message?: unknown; parameters?: { errors?: { message?: unknown }[] } } | null;
  const message = error?.parameters?.errors?.[0]?.message ?? error?.message;
  return typeof message === 'string' && /^Medusa (?:store )?API error: \d+(?:[: ]|$)/.test(message) ? 'http' : 'offline';
}

/**
 * Replicates a connector's products into a local RxDB database and keeps a
 * live list of them. Nothing here is backend-specific: the connector
 * supplies the schema and pull handler; the caller supplies the sync context
 * (auth headers, and the pricing context in priced mode), memoised, since a
 * new one restarts replication.
 */
export function useReplicatedProducts(
  connector: TallyConnector,
  context: SyncContext,
  onUnauthorized: () => void,
) {
  const { baseUrl } = context;
  const [products, setProducts] = useState<any[]>([]);
  const [state, setState] = useState<SyncState>('connecting');
  const [lastSyncedAt, setLastSyncedAt] = useState<Date | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pullNotice, setPullNotice] = useState<SyncNotice>();
  const currentNotice = useRef<SyncNotice>(undefined);
  const currentReplication = useRef<ReturnType<typeof startReplication>>(undefined);
  const resumePull = useCallback(() => {
    if (currentNotice.current?.fixedBy === 'till') {
      void currentReplication.current?.resume().catch((err) => console.warn('Product pull resume failed:', err));
    }
  }, []);
  const [stockOverlay, setStockOverlay] = useState<Map<string, unknown>>();
  const [lastStockCheckAt, setLastStockCheckAt] = useState<Date | null>(null);
  // Products the sales channel does not list (the calculated-price runner's `unreported`); undefined until its first pass.
  const [unlisted, setUnlisted] = useState<{ count: number; stale: boolean }>();
  const stockRunner = useRef<ReturnType<typeof startStockReconcile>>(undefined);
  const idRunnerRef = useRef<ReturnType<typeof startIdReconcile>>(undefined);
  const reconcileIds = useCallback(() => {
    const runner = idRunnerRef.current;
    return runner?.reconcileIds().catch((err) => {
      if (idRunnerRef.current === runner) console.warn('Id reconcile failed:', err);
      return undefined;
    });
  }, []);
  const reconcileStock = useCallback(async () => {
    const runner = stockRunner.current;
    if (!runner) return;
    try {
      // The runner itself warns about a truncated pass; lastStockCheckAt follows its state$.
      await runner.reconcileStock();
    } catch (err) {
      // A pass aborted by stop() on unmount is not a failure.
      if (stockRunner.current === runner) console.warn('Stock reconcile failed:', err);
    }
  }, []);
  // Only these products' stock, beside any pass; lastStockCheckAt stays as it is.
  const refreshStock = useCallback(async (productIds: string[]) => {
    const runner = stockRunner.current;
    if (!runner || !productIds.length) return;
    try {
      await runner.refreshStock(productIds);
    } catch (err) {
      if (stockRunner.current === runner) console.warn('Stock refresh failed:', err);
    }
  }, []);
  // What the last try failed at: opening the cache, or a pull (an error since the last completed one).
  const failed = useRef<'open' | 'pull'>(undefined);
  const syncNow = useCallback(() => {
    const replication = currentReplication.current;
    if (!replication && failed.current === 'open') {
      setState('connecting');
      setRefreshes((count) => count + 1);
    }
    if (!replication) return;
    if (currentNotice.current?.fixedBy === 'till') resumePull();
    else if (failed.current === 'pull') {
      // reSync() would queue behind the failed pull's retry wait; resume() ends the wait.
      setState('syncing');
      void replication.resume().catch((err) => console.warn('Product pull resume failed:', err));
    } else replication.reSync();
    // The pull never reports a product deleted in Medusa; only the id check finds it.
    void reconcileIds();
    void reconcileStock();
  }, [resumePull, reconcileIds, reconcileStock]);
  // Clear and Refresh: this mount's cache once open; `requested` makes the effect's cleanup remove the database instead
  // of closing it, and a bumped `refreshes` reopens it empty. Ignored until that fresh cache is open.
  const openCache = useRef<{ requested: boolean }>(undefined);
  const [refreshes, setRefreshes] = useState(0);
  const clearAndRefresh = useCallback(() => {
    const cache = openCache.current;
    if (!cache || cache.requested) return;
    cache.requested = true;
    setProducts([]);
    setState('connecting');
    setRefreshes((count) => count + 1);
  }, []);
  const debug = useRef<{
    lastProductsEmission: string | null; lastReplicationError: string | null;
    lastIdReconcile: (IdReconcileResult & { at: string }) | null;
    replication?: ReturnType<typeof startReplication>;
  }>({ lastProductsEmission: null, lastReplicationError: null, lastIdReconcile: null });

  useEffect(() => {
    if (process.env.EXPO_PUBLIC_E2E_DEBUG !== '1' || typeof window === 'undefined') return;
    if (error !== null) debug.current.lastReplicationError = error;
    const traits = connector.traits.product;
    const sellable = products.filter(traits.isSellable);
    exposeE2eHook('Catalogue', {
      state, replicatedProductCount: products.length, sellableProductCount: sellable.length,
      sellableSkus: sellable.flatMap((product) => traits.getVariants!(product).map((variant) => variant.sku)),
      nonSellableSkus: products.filter((product) => !traits.isSellable(product))
        .flatMap((product) => traits.getVariants!(product).map((variant) => variant.sku)),
      lastProductsEmission: debug.current.lastProductsEmission,
      lastReplicationError: debug.current.lastReplicationError,
      lastIdReconcile: debug.current.lastIdReconcile,
      get checkpoint() { try { return debug.current.replication?.internalReplicationState?.lastCheckpointDoc?.down?.checkpointData; } catch { return undefined; } },
    });
  }, [connector, products, state, error]);

  useEffect(() => {
    const adapter = connector.replication?.products;
    if (!adapter) {
      setState('error');
      setError(`${connector.name} has no product replication adapter.`);
      return;
    }

    let cancelled = false;
    let unauthorizedReported = false;
    const cleanup: Array<() => unknown> = [];

    (async () => {
      try {
        const name = pricedCacheName(connector.id, baseUrl, context.pricingContext);
        recordProductCache(baseUrl, name); // before its first sync, so a sweep or sign-out finds it
        const { db, close: closeCache, remove: removeCache } = await openProductCache(
          name, () => createTallyDatabase({ connector, name, storage: productCacheStorage() }),
        );
        // Unmounted while opening: cleanup has already run, so start nothing that would outlive it.
        if (cancelled) {
          await closeCache();
          return;
        }
        const cache = { requested: false };
        openCache.current = cache;
        cleanup.push(() => {
          if (openCache.current === cache) openCache.current = undefined;
          if (!cache.requested) void closeCache();
          else void removeCache().catch((err) => console.warn('Product cache removal failed:', err));
        });
        const health$ = getStorageHealth(db);
        if (health$) cleanup.push(watchStorageHealth(health$));
        const subscription = db.products.find().$.subscribe((docs) => {
          if (!cancelled) {
            if (process.env.EXPO_PUBLIC_E2E_DEBUG === '1') debug.current.lastProductsEmission = new Date().toISOString();
            setProducts(docs.map((doc) => doc.toJSON()));
          }
        });
        cleanup.unshift(() => subscription.unsubscribe());

        const replication = startReplication({ collection: db.products, adapter, context });
        currentReplication.current = replication;
        if (process.env.EXPO_PUBLIC_E2E_DEBUG === '1') debug.current.replication = replication;
        cleanup.unshift(() => replication.cancel());
        const notices = replication.notice$.subscribe((notice) => {
          if (cancelled) return;
          currentNotice.current = notice;
          setPullNotice(notice);
          if (notice) setState('error');
          if (notice?.code === 'unauthorized' && !unauthorizedReported) {
            unauthorizedReported = true;
            onUnauthorized();
          }
        });
        cleanup.unshift(() => notices.unsubscribe());
        replication.error$.subscribe((err) => {
          if (cancelled) return;
          failed.current = 'pull';
          const classification = classifyReplicationError(err);
          if (!currentNotice.current) setState(classification === 'offline' ? 'offline' : 'error');
          setError(String(err?.parameters?.errors?.[0]?.message ?? err?.message ?? err));
          if (!unauthorizedReported && classification === 'unauthorized') {
            unauthorizedReported = true;
            onUnauthorized();
          }
        });

        let wasActive = false;
        const activity = replication.active$.subscribe((active) => {
          // RxDB stays active during pull retries; idle after activity means the pull completed.
          if (!cancelled && !currentNotice.current && wasActive && !active) {
            failed.current = undefined;
            setState('synced');
            setLastSyncedAt(new Date());
            setError(null);
          }
          wasActive = active;
        });
        cleanup.unshift(() => activity.unsubscribe());

        const stockAdapter = connector.reconcile?.stock;
        if (stockAdapter) {
          const collection = db[STOCK_LEVELS_COLLECTION];
          const runner = startStockReconcile({ collection, adapter: stockAdapter, context });
          stockRunner.current = runner;
          const overlay = stockOverlay$(collection).subscribe((map) => { if (!cancelled) setStockOverlay(map); });
          // Also picks up passes the runner makes on its own timer, and survives a restart.
          const runnerState = runner.state$.subscribe((state) => {
            if (!cancelled && state.lastCompletedAt) setLastStockCheckAt(new Date(state.lastCompletedAt));
          });
          // On web, react-native-web's AppState follows page visibility.
          const foreground = AppState.addEventListener('change', (next) => { if (next === 'active') void reconcileStock(); });
          cleanup.unshift(() => {
            stockRunner.current = undefined;
            runner.stop();
            overlay.unsubscribe();
            runnerState.unsubscribe();
            foreground.remove();
          });
        }

        // INTERIM: only this start pass is observable; nightly passes run inside the
        // runner on its own cadence, and the library itself warns on a brake, until
        // TallyUI exposes the runner's state (TallyUI backlog item 34).
        const idAdapter = connector.reconcile?.ids;
        let idRunner: ReturnType<typeof startIdReconcile> | undefined;
        if (idAdapter) {
          idRunner = startIdReconcile({
            collection: db.products, adapter: idAdapter, context, reSync: () => replication.reSync(),
            startDelayMs: null,
          });
          idRunnerRef.current = idRunner;
          cleanup.unshift(() => { idRunnerRef.current = undefined; idRunner!.stop(); });
        }

        // D2b: calculated prices change with no timestamp bump (a price list starting or ending), so a runner
        // re-checks them every 30 minutes; D2a: a nightly backstop for drifted base prices. Both only queue
        // refreshes (refreshOnly), never deletions, and a failed pass is logged and shown as stale, never fatal.
        const reSync = () => replication.reSync();
        const calculatedAdapter = connector.reconcile?.calculatedPrices;
        let priceRunner: ReturnType<typeof startFingerprintReconcile> | undefined;
        if (calculatedAdapter) {
          priceRunner = startFingerprintReconcile({
            collection: db.products, adapter: calculatedAdapter, context, reSync,
            // Two runners on one collection each need their own gate.
            stateId: 'calculated-prices',
            intervalMs: MEDUSA_CALCULATED_PRICE_RECONCILE_INTERVAL_MS, maxPages: 1000, startDelayMs: null,
          });
          const runnerState = priceRunner.state$.subscribe((state) => {
            if (!cancelled && state.lastResult) {
              setUnlisted({ count: state.lastResult.unreported, stale: !isFingerprintResultCurrent(state) });
            }
          });
          cleanup.unshift(() => { priceRunner!.stop(); runnerState.unsubscribe(); setUnlisted(undefined); });
        }
        const baseAdapter = connector.reconcile?.prices;
        if (baseAdapter) {
          // The runner's default 24 h interval, and no start pass.
          const baseRunner = startFingerprintReconcile({ collection: db.products, adapter: baseAdapter, context, reSync });
          cleanup.unshift(() => baseRunner.stop());
        }

        if (!currentNotice.current) setState('syncing');
        await replication.awaitInitialReplication();
        if (!cancelled) {
          if (!currentNotice.current) {
            failed.current = undefined;
            setState('synced');
            setLastSyncedAt(new Date());
            setError(null);
          }
          // One-time cleanup of the pre-SQLite Dexie cache, now that this mount's
          // first pull has landed in the new store; never blocks rendering on it.
          void deleteLegacyProductCache(connector.id, baseUrl);
          // Likewise every other product cache of the store (earlier pricing contexts) that is not open.
          void sweepProductCaches(connector.id, baseUrl, name);
          void reconcileStock();
          idRunner?.reconcileIds().then((result) => {
            if (cancelled) return; // a start pass that finishes after cleanup must not record anything
            if (process.env.EXPO_PUBLIC_E2E_DEBUG === '1') {
              debug.current.lastIdReconcile = { ...result, at: new Date().toISOString() };
            }
            if (result.braked) console.warn('Id reconcile braked at app start:', result);
          }, (err) => {
            if (!cancelled) console.warn('Id reconcile failed:', err);
          });
          // One start pass, so the unlisted count is known at once; only once no pull is in flight, so it
          // never overlaps the first sync's own priced requests (TallyUI #97).
          if (priceRunner) {
            const runner = priceRunner;
            firstValueFrom(replication.active$.pipe(filter((active) => !active)))
              .then(() => (cancelled ? undefined : runner.reconcile()))
              .catch((err) => { if (!cancelled) console.warn('Calculated-price reconcile failed:', err); });
          }
        }
      } catch (err) {
        if (!cancelled) {
          if (!openCache.current) failed.current = 'open';
          setState('error');
          setError(err instanceof Error ? err.message : String(err));
        }
        const failure = storageStartFailureOf(err);
        if (failure) reportStorageStartFailure(failure);
      }
    })();

    return () => {
      cancelled = true;
      for (const fn of cleanup) fn();
      currentReplication.current = undefined;
      currentNotice.current = undefined;
      failed.current = undefined;
      setPullNotice(undefined);
    };
  }, [connector, baseUrl, context, onUnauthorized, reconcileStock, refreshes]);

  const optional: { reconcileIds?: typeof reconcileIds; refreshStock?: typeof refreshStock } = { reconcileIds, refreshStock };
  return {
    ...optional,
    products, state, error, lastSyncedAt, stockOverlay, lastStockCheckAt, reconcileStock, unlisted, pullNotice, resumePull, syncNow,
    clearAndRefresh,
  };
}
