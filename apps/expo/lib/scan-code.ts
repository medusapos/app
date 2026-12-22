import { findEntryByCode, hasValidRetailCheckDigit, retailCodeTwin, type CatalogueEntry } from '@tallyui/pos';

// The last data digit tells us where to restore the zeros. The check digit covers the expanded UPC-A.
function expandUpcE(code: string): string | undefined {
  if (!/^[01]\d{7}$/.test(code)) return;
  const [system, a, b, c, d, e, last, check] = code;
  let data: string;
  if (last <= '2') data = a + b + last + '0000' + c + d + e;
  else if (last === '3') data = a + b + c + '00000' + d + e;
  else if (last === '4') data = a + b + c + d + '00000' + e;
  else data = a + b + c + d + e + '0000' + last;
  const full = system + data + check;
  return hasValidRetailCheckDigit(full) ? full : undefined;
}

function compressUpcA(code: string): string | undefined {
  const maker = code.slice(1, 6), product = code.slice(6, 11);
  let data: string;
  if (/[012]00$/.test(maker) && product.startsWith('00')) data = maker.slice(0, 2) + product.slice(2) + maker[2];
  else if (maker.endsWith('00') && product.startsWith('000')) data = maker.slice(0, 3) + product.slice(3) + '3';
  else if (maker.endsWith('0') && product.startsWith('0000')) data = maker.slice(0, 4) + product[4] + '4';
  else if (/^0000[5-9]$/.test(product)) data = maker + product[4];
  else return;
  const short = code[0] + data + code[11];
  return expandUpcE(short) === code ? short : undefined;
}

/** As in v2's barcodeMatchCandidates, match equivalent forms against barcodes only, never SKUs. */
export function findEntryByScannedCode<Doc>(entries: CatalogueEntry<Doc>[], code: string, symbology?: string): CatalogueEntry<Doc> | undefined {
  const direct = findEntryByCode(entries, code);
  if (direct) return direct;
  const byBarcode = (form: string) => entries.find(({ variant }) => variant.barcode?.trim() === form);
  const twin = retailCodeTwin(code);
  if (twin) {
    const match = byBarcode(twin);
    if (match) return match;
    const short = compressUpcA(twin.length === 12 ? twin : code.trim());
    return short ? byBarcode(short) : undefined;
  }
  if (symbology && /^upc[_-]e$/i.test(symbology)) {
    const full = expandUpcE(code.trim());
    if (full) return byBarcode(full) ?? byBarcode('0' + full);
  }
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
export function findScanTarget<Doc>(sellable: CatalogueEntry<Doc>[], all: CatalogueEntry<Doc>[], code: string, symbology?: string): { entry: CatalogueEntry<Doc>; sellable: boolean } | undefined {
  const listed = findEntryByScannedCode(sellable, code, symbology);
  if (listed) return { entry: listed, sellable: true };
  const entry = findEntryByScannedCode(all, code, symbology);
  return entry ? { entry, sellable: false } : undefined;
}
