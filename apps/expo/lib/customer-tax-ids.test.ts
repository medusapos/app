import { expect, it } from 'vitest';
import { MEDUSA_TAX_ID_TYPES, receiptTaxIdLines } from './customer-tax-ids';

it('prints complete IDs in order, preferring the ID label, then a known label, then the type', () => {
  expect(receiptTaxIdLines([
    { type: 'eu_vat', value: 'DE123456789' }, { type: 'eu_vat', label: 'Registration', value: '123' },
    { type: '', value: '123' }, { type: 'eu_vat', value: '' },
    { type: 'unknown', value: '456' }, { type: 'toString', value: '789' },
  ])).toEqual(['VAT ID: DE123456789', 'Registration: 123', 'unknown: 456', 'toString: 789']);
});

it('prints no lines without IDs', () => {
  expect(receiptTaxIdLines(undefined)).toEqual([]);
  expect(receiptTaxIdLines([])).toEqual([]);
});

it('offers the 14 v2 types once each in picker order', () => {
  const types = MEDUSA_TAX_ID_TYPES.map(({ value }) => value);
  expect(types).toEqual(['eu_vat', 'gb_vat', 'au_abn', 'br_cpf', 'br_cnpj', 'in_gst', 'it_cf', 'it_piva',
    'es_nif', 'ar_cuit', 'sa_vat', 'ca_gst_hst', 'us_ein', 'other']);
  expect(new Set(types).size).toBe(types.length);
});
