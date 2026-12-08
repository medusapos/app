import { expect, it } from 'vitest';
import { MEDUSA_TAX_ID_TYPES } from './customer-tax-ids';

it('offers the 14 v2 types once each in picker order', () => {
  const types = MEDUSA_TAX_ID_TYPES.map(({ value }) => value);
  expect(types).toEqual(['eu_vat', 'gb_vat', 'au_abn', 'br_cpf', 'br_cnpj', 'in_gst', 'it_cf', 'it_piva',
    'es_nif', 'ar_cuit', 'sa_vat', 'ca_gst_hst', 'us_ein', 'other']);
  expect(new Set(types).size).toBe(types.length);
});
