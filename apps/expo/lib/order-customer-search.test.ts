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
  it('matches name fragments in any order and email without returning the email key', () => {
    const loaded = [{ ...ada, email: 'ada@example.test' }, bob];
    expect(customerPillOptions(loaded, 'love ada', undefined, undefined)).toEqual([ada]);
    expect(customerPillOptions(loaded, '@example', undefined, undefined)).toStrictEqual([ada]);
    const remote = { ...ada, label: 'Countess of Lovelace' };
    expect(customerPillOptions(loaded, '@example', [remote], undefined)).toEqual([remote]);
  });
  it('appends a missing selection but never duplicates a listed one', () => {
    expect(customerPillOptions(local, '', undefined, grace)).toEqual([...local, grace]);
    expect(customerPillOptions(local, 'ada', undefined, grace)).toEqual([ada, grace]);
    expect(customerPillOptions(local, 'ada', undefined, { ...ada })).toEqual([ada]);
  });
});
