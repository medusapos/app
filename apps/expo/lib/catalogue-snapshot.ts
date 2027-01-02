import { useSyncExternalStore } from 'react';
import type { ProductEdit, ProductTraits, StoreSettings, SyncContext, TallyConnector } from '@tallyui/core';
import { withStockOverlay } from '@tallyui/pos';
import type { SyncState } from './use-replicated-products';

// For one store, sale takes precedence over products, then reports, then health; each owner withdraws only its own snapshot.
export type CatalogueSnapshot = {
  owner: 'sale' | 'products' | 'reports' | 'health'; baseUrl: string; products: readonly unknown[]; traits: ProductTraits; currency: string;
  status: 'loading' | 'ready' | 'error'; error?: string; retry?: () => void;
  // Display only, for tax on the Products table's prices.
  pricing?: StoreSettings;
  // Display only, for the Products sheet.
  taxClasses?: ReadonlyArray<{ id: string; label: string }>;
  // The owner's sync arrow: a sync, a Clear and Refresh, and whether a pull is running.
  sync?: () => void; clearAndRefresh?: () => void; syncing?: boolean;
  // Reads these products' stock again; resolves when the answer is stored or the read failed.
  refreshStock?: (productIds: string[]) => Promise<void>;
  // When the owner's pull last finished and its current state.
  lastSyncedAt?: Date | null; pullState?: SyncState;
  // Store products outside the till's sales channel, and whether the last check failed.
  unlisted?: { count: number; stale: boolean };
  // The owner's priced sync context and its connector's product edit, for the area's price edit (row 78).
  syncContext?: SyncContext; productEdit?: ProductEdit;
};

let current: CatalogueSnapshot | null = null;
const listeners = new Set<() => void>();

function set(snapshot: CatalogueSnapshot | null): void {
  current = snapshot;
  for (const listener of listeners) listener();
}

const rank = { sale: 3, products: 2, reports: 1, health: 0 };

/** For the same store, precedence is Sale, then Products, then Reports, then Health. */
export function publishCatalogue(snapshot: CatalogueSnapshot): void {
  if (current?.baseUrl === snapshot.baseUrl && rank[current.owner] > rank[snapshot.owner]) return;
  set(snapshot);
}

/** Clears the current snapshot only when `owner` published it. */
export function withdrawCatalogue(owner: CatalogueSnapshot['owner']): void {
  if (current?.owner === owner) set(null);
}

/** Ready once anything is cached or the first pull is done; an error only while nothing is cached. */
export function catalogueStatus(count: number, state: SyncState): CatalogueSnapshot['status'] {
  if (count > 0 || state === 'synced') return 'ready';
  return state === 'error' || state === 'offline' ? 'error' : 'loading';
}

/** All replicated products with reconciled stock overlaid, sorted by name. */
export function overlaidCatalogue(products: readonly unknown[], connector: TallyConnector, overlay: Map<string, unknown> | undefined) {
  const traits = connector.traits.product;
  return products.map((doc) => withStockOverlay(doc, connector.reconcile?.stock, overlay))
    .sort((a, b) => traits.getName(a).localeCompare(traits.getName(b)));
}

/** Reconciled stock over replicated stock (ADR-060), sellable products only, sorted by name: what the Sale lists. */
export function sellableCatalogue(products: readonly unknown[], connector: TallyConnector, overlay: Map<string, unknown> | undefined) {
  return overlaidCatalogue(products, connector, overlay).filter(connector.traits.product.isSellable);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const read = () => current;

export function useCatalogueSnapshot(): CatalogueSnapshot | null {
  return useSyncExternalStore(subscribe, read, read);
}
