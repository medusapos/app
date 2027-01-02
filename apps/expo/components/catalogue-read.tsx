import { useEffect, useMemo } from 'react';
import { medusaTaxClassLabels } from '@tallyui/connector-medusa';
import { catalogueStatus, publishCatalogue, sellableCatalogue, withdrawCatalogue } from '../lib/catalogue-snapshot';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import type { TillCatalogueLeafProps } from './till-catalogue-gate';

// The area's own catalogue read, while no Sale holds one: the Sale's replication over the same cache, read-only.
// It publishes what it reads and renders nothing.
export function CatalogueRead({ session, connector, syncContext, onUnauthorized, pricing, owner, retry }: TillCatalogueLeafProps & { owner: 'products' | 'reports' | 'health'; retry: () => void }) {
  const { products, state, error, lastSyncedAt, stockOverlay, unlisted, syncNow, clearAndRefresh, refreshStock } = useReplicatedProducts(connector, syncContext, onUnauthorized);
  const catalogue = useMemo(() => sellableCatalogue(products, connector, stockOverlay), [products, connector, stockOverlay]);
  const status = catalogueStatus(products.length, state);
  const syncing = state === 'syncing' || state === 'connecting';
  const taxClasses = useMemo(() => medusaTaxClassLabels(pricing), [pricing]);
  useEffect(() => {
    publishCatalogue({ owner, baseUrl: session.baseUrl, products: catalogue, traits: connector.traits.product,
      currency: pricing.currency, pricing, taxClasses, status, error: error ?? undefined, retry, sync: syncNow, clearAndRefresh, refreshStock, syncing,
      lastSyncedAt, pullState: state, syncContext, productEdit: connector.productEdit, unlisted });
  }, [owner, session.baseUrl, catalogue, connector, pricing, taxClasses, status, error, retry, syncNow, clearAndRefresh, refreshStock, syncing, lastSyncedAt, state, syncContext, connector.productEdit, unlisted?.count, unlisted?.stale]);
  useEffect(() => () => withdrawCatalogue(owner), [owner]);
  return null;
}
