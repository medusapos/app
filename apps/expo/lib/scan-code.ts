import { findEntryByCode, retailCodeTwin, type CatalogueEntry } from '@tallyui/pos';

/** As in v2's barcodeMatchCandidates, match the twin against barcodes only, never SKUs. */
export function findEntryByScannedCode<Doc>(entries: CatalogueEntry<Doc>[], code: string): CatalogueEntry<Doc> | undefined {
  const direct = findEntryByCode(entries, code);
  if (direct) return direct;
  const twin = retailCodeTwin(code);
  return twin === undefined ? undefined : entries.find(({ variant }) => variant.barcode?.trim() === twin);
}
