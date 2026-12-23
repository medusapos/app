import { expect, it, vi } from 'vitest';
import { orderTaxNamesFetch, withoutClashingTaxNames } from './order-tax-names';

type Line = { code?: string | null; rate?: unknown; description?: string | null };
const line = (description: string | null | undefined, code?: string | null, rate: unknown = 25): Line => ({ description, code, rate });
const order = (first: Line, second: Line, owner: 'items' | 'shipping_methods' = 'items') => {
  const shirt = { id: 'i1', total: 12.5, tax_lines: [{ id: 't1', total: 2.5, ...first }] };
  const book = { id: 'i2', total: 12.9375, tax_lines: [{ id: 't2', total: 2.5875, ...second }] };
  return { id: 'o1', tax_total: 5.0875, metadata: { a: 1 }, items: owner === 'items' ? [shirt, book] : [shirt], shipping_methods: owner === 'items' ? [] : [book] };
};

it.each([
  ['two names, one code', order(line('Danish VAT', 'VAT'), line('Books', 'VAT')), order(line(null, 'VAT'), line(null, 'VAT'))],
  ['two names, no code', order(line('Danish VAT'), line('Books')), order(line(null), line(null))],
  ['a null and an empty code are one group', order(line('Danish VAT', null), line('Books', '')), order(line(null, null), line(null, ''))],
  ['a name and none', order(line('Danish VAT', 'VAT'), line(null, 'VAT')), order(line(null, 'VAT'), line(null, 'VAT'))],
  ['a name and an empty one', order(line('', 'VAT'), line('Books', 'VAT')), order(line(null, 'VAT'), line(null, 'VAT'))],
  ['an item and a shipping method', order(line('Danish VAT', 'VAT'), line('Books', 'VAT'), 'shipping_methods'), order(line(null, 'VAT'), line(null, 'VAT'), 'shipping_methods')],
])('takes the names out of a clash: %s', (_, raw, expected) => {
  const before = structuredClone(raw);
  expect(withoutClashingTaxNames(raw)).toStrictEqual(expected);
  expect(raw).toStrictEqual(before);
});

it('leaves the other groups of an order with a clash alone', () => {
  const raw = order(line('Danish VAT', 'VAT'), line('Books', 'VAT'));
  raw.items[0].tax_lines.push({ id: 't3', total: 1, ...line('Food', 'VAT', 12) });
  expect(withoutClashingTaxNames(raw)).toMatchObject({ items: [{ tax_lines: [{ description: null }, { description: 'Food' }] }, { tax_lines: [{ description: null }] }] });
});

it('counts a clash although the first name comes back', () => {
  const raw = order(line('Danish VAT', 'VAT'), line('Books', 'VAT'));
  raw.items[1].tax_lines.push({ id: 't3', total: 1, ...line('Danish VAT', 'VAT') });
  expect(withoutClashingTaxNames(raw)).toMatchObject({ items: [{ tax_lines: [{ description: null }] }, { tax_lines: [{ description: null }, { description: null }] }] });
});

it.each([
  ['one name', order(line('Danish VAT', 'VAT'), line('Danish VAT', 'VAT'))],
  ['two codes', order(line('Danish VAT', 'A'), line('Books', 'B'))],
  ['two rates', order(line('Danish VAT', 'VAT'), line('Food', 'VAT', 12))],
  ['no name in two spellings', order(line('', 'VAT'), line(undefined, 'VAT'))],
  ['a rate that is text', order(line('Danish VAT', 'VAT', '25'), line('Books', 'VAT'))],
  ['null', null], ['text', 'order'], ['a list', []], ['no items', { id: 'o1' }], ['items not a list', { items: {} }],
  ['a null item', { items: [null] }], ['no tax lines', { items: [{ id: 'i1' }] }], ['tax lines not a list', { items: [{ tax_lines: 'x' }] }],
  ['a null tax line', { items: [{ tax_lines: [null, line('Danish VAT')] }], shipping_methods: null }],
])('passes an order through: %s', (_, raw) => {
  const before = structuredClone(raw);
  expect(withoutClashingTaxNames(raw)).toBe(raw);
  expect(raw).toStrictEqual(before);
});

it('keeps odd rows beside a clash', () => {
  const clash = order(line('Danish VAT'), line('Books')).items;
  expect(withoutClashingTaxNames({ items: [null, { id: 'i3' }, { tax_lines: [null] }, ...clash] })).toStrictEqual(
    { items: [null, { id: 'i3' }, { tax_lines: [null] }, ...order(line(null), line(null)).items] });
});

const raw = order(line('Danish VAT', 'VAT'), line('Books', 'VAT'));
const clean = order(line(null, 'VAT'), line(null, 'VAT'));
it.each([
  ['/admin/orders?limit=1', 'GET', true, true], ['/shop/admin/orders/o1?fields=id', 'GET', true, true],
  ['/admin/orders/o1', 'POST', true, false], ['/admin/orders', 'GET', false, false], ['/admin/orders/o1/changes', 'GET', true, false],
  ['/tally/v1/orders', 'GET', true, false], ['/admin/products?q=/admin/orders', 'GET', true, false],
])('%s %s, ok %s: cleaned %s', async (path, method, ok, cleaned) => {
  const headers = new Headers({ a: 'b' });
  const answer = { ok, status: ok ? 200 : 500, headers, json: async () => ({ orders: [raw, null], order: raw, count: 2 }) };
  const response = await orderTaxNamesFetch(vi.fn().mockResolvedValue(answer))(`https://shop.test${path}`, { method });
  expect(response).toMatchObject({ ok, status: ok ? 200 : 500 });
  expect(response.headers).toBe(headers);
  expect(await response.json()).toStrictEqual(cleaned ? { orders: [clean, null], order: clean, count: 2 } : { orders: [raw, null], order: raw, count: 2 });
});
