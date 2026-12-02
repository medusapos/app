import { expect, it } from 'vitest';
import { recordJson } from './record-json';

it('pretty-prints a plain record without changing its values', () => {
  const record = { id: 'sale', nested: { count: 2 } };
  const json = recordJson(record);
  expect(json).toBe('{\n  "id": "sale",\n  "nested": {\n    "count": 2\n  }\n}');
  expect(JSON.parse(json)).toEqual(record);
});

it('drops internal and credential keys from the record and nested array entries', () => {
  const privateFields = { _rev: '1', _meta: {}, token: 'a', accessToken: 'b', approver_token: 'c', clientSecret: 'd', password: 'e' };
  const record = { ...privateFields, id: 'sale', lines: [{ ...privateFields, name: 'Blue shirt' }] };
  expect(JSON.parse(recordJson(record))).toEqual({ id: 'sale', lines: [{ name: 'Blue shirt' }] });
});

it('serialises the record returned by toJSON', () => {
  const record = { id: 'document', toJSON: () => ({ id: 'sale', token: 'private' }) };
  expect(JSON.parse(recordJson(record))).toEqual({ id: 'sale' });
});
