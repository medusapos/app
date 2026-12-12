import { describe, expect, it } from 'vitest';
import { medusaConnector } from '@tallyui/connector-medusa';
import { catalogueEntries } from '@tallyui/pos';
import { findEntryByScannedCode } from './scan-code';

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
