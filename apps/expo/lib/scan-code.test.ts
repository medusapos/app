import { describe, expect, it } from 'vitest';
import { medusaConnector } from '@tallyui/connector-medusa';
import { catalogueEntries } from '@tallyui/pos';
import { countScanMatches, findEntryByScannedCode, findScanTarget } from './scan-code';

const upc = '036000291452';
const ean = '0036000291452';
const entries = catalogueEntries([{ id: 'shirt', title: 'Shirt', status: 'published', variants: [
  { id: 'short', barcode: upc, prices: [] },
  { id: 'long', barcode: ean, prices: [] },
  { id: 'sku', sku: ean, prices: [] },
  { id: 'padded', barcode: ` ${upc} `, prices: [] },
  { id: 'letters', barcode: 'A36000291452', prices: [] },
] }], medusaConnector.traits.product);
const [short, long, sku, padded] = entries;

describe('findEntryByScannedCode', () => {
  it('prefers a direct barcode or SKU to an earlier twin', () => {
    expect(findEntryByScannedCode([short, long], ean)).toBe(long);
    expect(findEntryByScannedCode([short, sku], ean)).toBe(sku);
  });
  it('matches either printing against the other barcode', () => {
    expect(findEntryByScannedCode([short], ean)).toBe(short);
    expect(findEntryByScannedCode([long], upc)).toBe(long);
  });
  it('does not match a twin on the SKU alone', () => {
    expect(findEntryByScannedCode([sku], upc)).toBeUndefined();
  });
  it.each(['1036000291452', '36000291452', '00036000291452', '0A36000291452'])('has no twin for %s', (code) => {
    expect(findEntryByScannedCode(entries, code)).toBeUndefined();
  });
  it('matches the first barcode equal to the twin after trimming', () => {
    expect(findEntryByScannedCode([padded, short], ean)).toBe(padded);
  });
});

describe('UPC-E scan matches', () => {
  const withBarcode = (barcode: string) => ({ ...short, variant: { ...short.variant, barcode } });
  const compressed = withBarcode('01234565');
  const full = withBarcode('012345000065');
  const zeroPadded = withBarcode('0012345000065');

  it.each(['upc_e', 'UPC-E'])('tries UPC-A before its padded form for %s', (label) => {
    expect(findEntryByScannedCode([zeroPadded, full], '01234565', label)).toBe(full);
    expect(findEntryByScannedCode([zeroPadded], '01234565', label)).toBe(zeroPadded);
  });

  it.each([undefined, 'ean_8'])('does not expand a short code with label %s', (label) => {
    expect(findEntryByScannedCode([full, zeroPadded], '01234565', label)).toBeUndefined();
    expect(findEntryByScannedCode([compressed], '01234565', label)).toBe(compressed);
  });

  it.each([
    ['11234520', '112200003450'],
    ['01234531', '012300000451'],
    ['01234543', '012340000053'],
    ['01234565', '012345000065'],
  ])('matches %s and %s in both directions', (upce, upca) => {
    const printed = withBarcode(upce), expanded = withBarcode(upca);
    expect(findEntryByScannedCode([expanded], upce, 'upc_e')).toBe(expanded);
    expect(findEntryByScannedCode([printed], upca)).toBe(printed);
    expect(findEntryByScannedCode([printed], '0' + upca)).toBe(printed);
  });

  it.each([['01234564', '012345000064'], ['96385074', '963850000074']])(
    'rejects equivalent forms for an invalid check digit or number system in %s', (upce, upca) => {
      expect(findEntryByScannedCode([full, withBarcode(upca)], upce, 'upc_e')).toBeUndefined();
      expect(findEntryByScannedCode([withBarcode(upce)], upca)).toBeUndefined();
    });

  it('prefers direct matches, then the retail twin, and never matches an equivalent SKU', () => {
    const directSku = { ...sku, variant: { ...sku.variant, sku: '01234565' } };
    expect(findEntryByScannedCode([full, compressed], '01234565', 'upc_e')).toBe(compressed);
    expect(findEntryByScannedCode([full, directSku], '01234565', 'upc_e')).toBe(directSku);
    expect(findEntryByScannedCode([compressed, zeroPadded], '012345000065')).toBe(zeroPadded);
    expect(findEntryByScannedCode([directSku], '012345000065')).toBeUndefined();
  });
});

describe('countScanMatches', () => {
  it('counts exact barcodes before SKUs, then SKUs before twin barcodes', () => {
    const upcSku = { ...sku, variant: { ...sku.variant, sku: upc } };
    expect(countScanMatches([short, padded, upcSku, long], ` ${upc} `)).toBe(2);
    expect(countScanMatches([short, padded, sku], ean)).toBe(1);
    expect(countScanMatches([short, padded], ean)).toBe(2);
    expect(countScanMatches([sku], upc)).toBe(0);
  });

  it('ignores case and surrounding spaces but excludes partial SKUs', () => {
    expect(countScanMatches(entries, ' a36000291452 ')).toBe(1);
    expect(countScanMatches([sku], ean.slice(0, 5))).toBe(0);
  });
});

describe('findScanTarget', () => {
  const all = catalogueEntries([
    { id: 'draft', title: 'Draft', status: 'draft', variants: [{ id: 'draft-size', sku: 'shared', barcode: ean, prices: [] }] },
    { id: 'live', title: 'Live', status: 'published', variants: [{ id: 'live-size', sku: 'shared', prices: [] }] },
  ], medusaConnector.traits.product);
  const [draft, live] = all;
  const sellable = [live];

  it('S1a prefers a sellable match to an earlier draft with the same code', () => {
    expect(findScanTarget(sellable, all, 'shared')).toEqual({ entry: live, sellable: true });
  });

  it('S1b finds a draft by its barcode or its retail twin', () => {
    expect(findScanTarget(sellable, all, ean)).toEqual({ entry: draft, sellable: false });
    expect(findScanTarget(sellable, all, upc)).toEqual({ entry: draft, sellable: false });
  });

  it('S1c returns undefined for an unknown code', () => {
    expect(findScanTarget(sellable, all, 'unknown')).toBeUndefined();
  });
});
