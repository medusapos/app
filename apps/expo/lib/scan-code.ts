import { findEntryByCode, retailCodeTwin, type CatalogueEntry } from '@tallyui/pos';

/** As in v2's barcodeMatchCandidates, match the twin against barcodes only, never SKUs. */
export function findEntryByScannedCode<Doc>(entries: CatalogueEntry<Doc>[], code: string): CatalogueEntry<Doc> | undefined {
  const direct = findEntryByCode(entries, code);
  if (direct) return direct;
  const twin = retailCodeTwin(code);
  return twin === undefined ? undefined : entries.find(({ variant }) => variant.barcode?.trim() === twin);
}

export function countScanMatches<Doc>(entries: CatalogueEntry<Doc>[], code: string): number {
  const normalized = code.trim().toLowerCase();
  if (!normalized) return 0;
  const direct = entries.filter(({ variant }) => variant.barcode?.trim().toLowerCase() === normalized).length
    || entries.filter(({ variant }) => variant.sku?.trim().toLowerCase() === normalized).length;
  if (direct) return direct;
  const twin = retailCodeTwin(code);
  return twin === undefined ? 0 : entries.filter(({ variant }) => variant.barcode?.trim() === twin).length;
}

/** Prefer a sellable scan match before reporting a product as not for sale (TallyUI#2366). */
export function findScanTarget<Doc>(sellable: CatalogueEntry<Doc>[], all: CatalogueEntry<Doc>[], code: string): { entry: CatalogueEntry<Doc>; sellable: boolean } | undefined {
  const listed = findEntryByScannedCode(sellable, code);
  if (listed) return { entry: listed, sellable: true };
  const entry = findEntryByScannedCode(all, code);
  return entry ? { entry, sellable: false } : undefined;
}
