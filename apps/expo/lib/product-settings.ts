import { useCallback, useEffect, useState } from 'react';
import {
  DEFAULT_CATALOGUE_TABLE_COLUMNS, DEFAULT_TILE_FIELDS, normalizeCatalogueTableColumns, normalizeTileFields, type CatalogueTableColumns, type TileFields,
} from '@tallyui/pos';
import type { SessionStorage } from './session';

// browse: v2's "Browse by". 'tiles' (category tiles) is v2's default and a new device's start; a device with
// stored settings keeps 'chips' (product tiles under the category chips) unless it saved 'tiles'.
// tableColumns: v2's Product settings › Columns for the table view, fed to TallyUI's posProductColumns.
// filterBar: v2's Hide from bar (AUDIT 3): the Sale's bar filters taken off the bar on this device.
export const FILTER_BAR_IDS = ['inStock', 'onSale', 'tag', 'collection'] as const;
export type FilterBarId = typeof FILTER_BAR_IDS[number];
export type ProductSettings = {
  variations: 'list' | 'popover'; tileFields: TileFields; browse: 'chips' | 'tiles'; tableColumns: CatalogueTableColumns; filterBar: { hidden: FilterBarId[] };
};
export const DEFAULT_PRODUCT_SETTINGS: ProductSettings = {
  variations: 'list', tileFields: DEFAULT_TILE_FIELDS, browse: 'tiles', tableColumns: DEFAULT_CATALOGUE_TABLE_COLUMNS, filterBar: { hidden: [] },
};
const PREFIX = 'medusapos.product-settings.';

export function loadProductSettings(storage: SessionStorage | null, baseUrl: string): ProductSettings {
  try {
    const value = JSON.parse(storage?.getItem(PREFIX + baseUrl) ?? 'null');
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return DEFAULT_PRODUCT_SETTINGS;
    // Each field on its own: a value saved before Tile Fields ({"variations":"popover"}) keeps its variations,
    // and one saved before Browse by keeps the chips start it always had.
    return {
      variations: value.variations === 'popover' ? 'popover' : 'list',
      tileFields: normalizeTileFields(value.tileFields) ?? DEFAULT_TILE_FIELDS,
      browse: value.browse === 'tiles' ? 'tiles' : 'chips',
      tableColumns: normalizeCatalogueTableColumns(value.tableColumns) ?? DEFAULT_CATALOGUE_TABLE_COLUMNS,
      // Known ids only, each once, in the bar's order.
      filterBar: { hidden: Array.isArray(value.filterBar?.hidden) ? FILTER_BAR_IDS.filter((id) => value.filterBar.hidden.includes(id)) : [] },
    };
  } catch { return DEFAULT_PRODUCT_SETTINGS; }
}

export function saveProductSettings(storage: SessionStorage | null, baseUrl: string, settings: ProductSettings): void {
  storage?.setItem(PREFIX + baseUrl, JSON.stringify(settings));
}

const listeners = new Set<() => void>();
export function useProductSettings(storage: SessionStorage | null, baseUrl: string): {
  settings: ProductSettings; save: (next: ProductSettings) => void; reset: () => void;
} {
  const [settings, setSettings] = useState(() => loadProductSettings(storage, baseUrl));
  useEffect(() => {
    const reload = () => setSettings(loadProductSettings(storage, baseUrl));
    reload(); listeners.add(reload);
    return () => { listeners.delete(reload); };
  }, [storage, baseUrl]);
  const save = useCallback((next: ProductSettings) => {
    saveProductSettings(storage, baseUrl, next); listeners.forEach((listener) => listener());
  }, [storage, baseUrl]);
  return { settings, save, reset: useCallback(() => save(DEFAULT_PRODUCT_SETTINGS), [save]) };
}
