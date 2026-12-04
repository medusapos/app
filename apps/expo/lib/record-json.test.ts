import { expect, it } from 'vitest';
import { recordJson, redactRecord } from './record-json';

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

it('redacts internal and credential keys at every depth in a fresh record', () => {
  const hidden = { _rev: '3-abc', accessToken: 'tok-123', clientSecret: 'cs-9', password: 'hunter2' };
  const record = { ...hidden, id: 'sale-1', customer: { ...hidden, name: 'Ada' }, lines: [{ ...hidden, name: 'Blue shirt' }] };
  const result = redactRecord(record);
  expect(result).toEqual({ id: 'sale-1', customer: { name: 'Ada' }, lines: [{ name: 'Blue shirt' }] });
  expect(result).not.toBe(record);
  expect(record.customer).toEqual({ ...hidden, name: 'Ada' });
});

it('redacts the value returned by toJSON', () => {
  expect(redactRecord({ toJSON: () => ({ id: 'sale', secret: 'private' }) })).toEqual({ id: 'sale' });
});

it('returns undefined for undefined', () => {
  expect(redactRecord(undefined)).toBeUndefined();
});

it('pretty-prints the same redacted record used by the tree', () => {
  const record = { id: 'sale', lines: [{ name: 'Blue shirt', _rev: '1' }] };
  expect(recordJson(record)).toBe(JSON.stringify(redactRecord(record), null, 2));
});
