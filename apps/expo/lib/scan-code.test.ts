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
