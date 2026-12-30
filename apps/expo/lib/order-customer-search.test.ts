import { describe, expect, it } from 'vitest';
import { customerPillOptions } from './order-customer-search';

const ada = { value: 'ada', label: 'Ada Lovelace' };
const bob = { value: 'bob', label: 'Bob' };
const grace = { value: 'grace', label: 'Grace Hopper' };
const local = [ada, bob];

describe('customerPillOptions', () => {
  it('keeps the local entries in order for a blank query', () => {
    expect(customerPillOptions(local, ' ', [grace], undefined)).toEqual(local);
  });
  it('lists store answers first, then local case-insensitive matches', () => {
    expect(customerPillOptions(local, ' ada ', [grace], undefined)).toEqual([grace, ada]);
  });
  it('uses the store label when a local match has the same id', () => {
    const remote = { ...ada, label: 'Countess of Lovelace' };
    expect(customerPillOptions(local, 'ada', [remote], undefined)).toEqual([remote]);
  });
  it('shows only local matches without a store answer', () => {
    expect(customerPillOptions(local, 'ada', undefined, undefined)).toEqual([ada]);
  });
  it('matches name fragments in any order and email, and shows the email as the second line', () => {
    const loaded = [{ ...ada, email: 'ada@example.test' }, bob];
    const listed = { ...ada, secondaryLabel: 'ada@example.test' };
    expect(customerPillOptions(loaded, 'love ada', undefined, undefined)).toEqual([listed]);
    expect(customerPillOptions(loaded, '@example', undefined, undefined)).toStrictEqual([listed]);
    const remote = { ...ada, label: 'Countess of Lovelace' };
    expect(customerPillOptions(loaded, '@example', [remote], undefined)).toEqual([{ ...listed, label: remote.label }]);
    expect(customerPillOptions(loaded, 'ada', [{ ...remote, email: 'c@example.test' }], undefined)).toEqual([{ ...remote, secondaryLabel: 'c@example.test' }]);
  });
  it('has no second line without an email or when the label is the email', () => {
    const nameless = { value: 'x', label: 'x@example.test' };
    expect(customerPillOptions([{ ...nameless, email: nameless.label }, bob], '', undefined, undefined)).toStrictEqual([nameless, bob]);
  });
  it('adds later pages after the listed customers without repeats', () => {
    expect(customerPillOptions(local, '', undefined, grace, [bob, grace])).toEqual([ada, bob, grace]);
    expect(customerPillOptions(local, 'ada', [grace], undefined, [ada, bob, grace])).toEqual([grace, ada, bob]);
  });
  it('lists Guest first for a blank query and a matching text, once when picked', () => {
    const guest = { value: 'guest', label: 'Guest' };
    const options = (query: string, picked?: typeof guest, canFilter = true) =>
      customerPillOptions(local, query, undefined, picked, [grace], canFilter).map(({ value }) => value);
    expect(options(' ')).toEqual(['guest', 'ada', 'bob', 'grace']);
    expect(options('', guest)).toEqual(['guest', 'ada', 'bob', 'grace']);
    expect(options(' gue ')).toEqual(['guest', 'grace']);
    expect(options('gue', guest)).toEqual(['guest', 'grace']);
    expect(options('ada')).toEqual(['ada', 'grace']);
    expect(options('', undefined, false)).toEqual(['ada', 'bob', 'grace']);
  });
  it('appends a missing selection but never duplicates a listed one', () => {
    expect(customerPillOptions(local, '', undefined, grace)).toEqual([...local, grace]);
    expect(customerPillOptions(local, 'ada', undefined, grace)).toEqual([ada, grace]);
    expect(customerPillOptions(local, 'ada', undefined, { ...ada })).toEqual([ada]);
  });
});
