import { expect, it } from 'vitest';
import { saleCustomer, withSaleTaxIds } from './sale-customer';

it('keeps the order addresses without copying other customer fields', () => {
  const billing = { city: 'København', country: 'DK' };
  const shipping = { city: 'Aarhus', country: 'DK' };
  const summary = { id: 'cus_1', name: 'Ada Lovelace', email: 'ada@example.com', billing, shipping };
  expect(saleCustomer({ ...summary, firstName: 'Ada', lastName: 'Lovelace', phone: '+4512345678', company: 'Ada Ltd',
    taxIds: [{ type: 'eu_vat', value: 'DK12345678' }], createdAt: '2026-10-06T03:10:29Z' })).toEqual(summary);
});

it('omits absent email and address keys', () => {
  const customer = { id: 'cus_1', name: 'Ada' };
  const summary = saleCustomer(customer);
  expect(summary).toEqual(customer);
  expect(Object.keys(summary).sort()).toEqual(['id', 'name']);
});

it('preserves only the same sale customer’s non-empty tax IDs on save', () => {
  const summary = { id: 'cus_1', name: 'Updated name' };
  const taxIds = [{ type: 'eu_vat', value: 'DE123456789' }];
  expect(withSaleTaxIds(summary, { ...summary, name: 'Old name', taxIds })).toEqual({ ...summary, taxIds });
  expect(withSaleTaxIds(summary, { ...summary, id: 'cus_2', taxIds })).toBe(summary);
  expect(withSaleTaxIds(summary, null)).toBe(summary);
  expect(withSaleTaxIds(summary, summary)).toBe(summary);
  expect(withSaleTaxIds(summary, { ...summary, taxIds: [] })).toBe(summary);
});
