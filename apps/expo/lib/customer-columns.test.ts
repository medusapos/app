// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { CUSTOMER_COLUMNS, DEFAULT_CUSTOMER_COLUMNS, DEFAULT_CUSTOMER_COLUMN_ORDER, loadCustomerColumns, saveCustomerColumns, useCustomerColumns } from './customer-columns';

function fakeStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
}

const KEY = 'medusapos.customer-columns.https://a.test';

describe('customer-columns', () => {
  it('round-trips a saved value with Billing address hidden', () => {
    const storage = fakeStorage();
    const settings = { avatar: false, id: false, firstName: true, lastName: false, email: true, billing: false, shipping: false, createdAt: true, actions: false };
    saveCustomerColumns(storage, 'https://a.test', settings);
    expect(loadCustomerColumns(storage, 'https://a.test')).toEqual(settings);
  });

  it('starts with every column shown', () => {
    expect(DEFAULT_CUSTOMER_COLUMNS).toEqual({ avatar: true, id: false, firstName: true, lastName: true, email: true, billing: true, shipping: false, createdAt: true, actions: true });
  });

  it.each([true, false])('keeps the stored Date created choice of %s', (createdAt) => {
    const storage = fakeStorage({ [KEY]: JSON.stringify({ createdAt }) });
    expect(loadCustomerColumns(storage, 'https://a.test').createdAt).toBe(createdAt);
  });

  it('loads a value saved before Date created existed with Date created hidden', () => {
    const storage = fakeStorage({ [KEY]: JSON.stringify({ avatar: false, firstName: true, lastName: true, email: true }) });
    expect(loadCustomerColumns(storage, 'https://a.test')).toEqual({ avatar: false, id: false, firstName: true, lastName: true, email: true, billing: true, shipping: false, createdAt: false, actions: true });
  });

  it('shows Billing address for older settings without changing the saved choices', () => {
    const older = { avatar: false, firstName: true, lastName: false, email: false, createdAt: true };
    const storage = fakeStorage({ [KEY]: JSON.stringify(older) });
    expect(loadCustomerColumns(storage, 'https://a.test')).toEqual({ ...older, billing: true, id: false, shipping: false, actions: true });
  });

  it('returns the defaults when nothing is stored', () => {
    expect(loadCustomerColumns(fakeStorage(), 'https://a.test')).toEqual(DEFAULT_CUSTOMER_COLUMNS);
    expect(loadCustomerColumns(null, 'https://a.test')).toEqual(DEFAULT_CUSTOMER_COLUMNS);
  });

  it('returns the defaults on corrupt JSON', () => {
    expect(loadCustomerColumns(fakeStorage({ [KEY]: '{not json' }), 'https://a.test')).toEqual(DEFAULT_CUSTOMER_COLUMNS);
  });

  it.each([
    ['a non-boolean value', { email: 'no' }],
    ['an unknown column', { phone: true }],
    ['an array', []],
    ['every column off', { avatar: false, firstName: false, lastName: false, email: false, billing: false }],
  ])('returns the defaults on %s', (_, value) => {
    expect(loadCustomerColumns(fakeStorage({ [KEY]: JSON.stringify(value) }), 'https://a.test')).toEqual(DEFAULT_CUSTOMER_COLUMNS);
  });

  it('shows only Billing when every pre-Billing column was stored off', () => {
    const stored = { avatar: false, firstName: false, lastName: false, email: false };
    expect(loadCustomerColumns(fakeStorage({ [KEY]: JSON.stringify(stored) }), 'https://a.test'))
      .toEqual({ ...stored, billing: true, createdAt: false, id: false, shipping: false, actions: true });
  });

  it('keeps the other defaults for a partial stored value', () => {
    expect(loadCustomerColumns(fakeStorage({ [KEY]: JSON.stringify({ email: false }) }), 'https://a.test'))
      .toEqual({ ...DEFAULT_CUSTOMER_COLUMNS, email: false, createdAt: false });
  });

  it('keeps each store its own choice', () => {
    const storage = fakeStorage();
    saveCustomerColumns(storage, 'https://a.test', { ...DEFAULT_CUSTOMER_COLUMNS, avatar: false });
    expect(loadCustomerColumns(storage, 'https://b.test')).toEqual(DEFAULT_CUSTOMER_COLUMNS);
    expect(loadCustomerColumns(storage, 'https://a.test')).toEqual({ ...DEFAULT_CUSTOMER_COLUMNS, avatar: false });
  });

  it('refuses to save with every column off', () => {
    const storage = fakeStorage();
    expect(() => saveCustomerColumns(storage, 'https://a.test', { avatar: false, id: false, firstName: false, lastName: false, email: false, billing: false, shipping: false, createdAt: false, actions: false }))
      .toThrow('At least one column must show.');
    expect(storage.getItem(KEY)).toBeNull();
  });

  it('rejects a layout with only Actions on when loading or saving', () => {
    const settings = { avatar: false, id: false, firstName: false, lastName: false, email: false, billing: false, shipping: false, createdAt: false, actions: true };
    const storage = fakeStorage({ [KEY]: JSON.stringify(settings) });
    expect(loadCustomerColumns(storage, 'https://a.test')).toEqual(DEFAULT_CUSTOMER_COLUMNS);
    expect(() => saveCustomerColumns(storage, 'https://a.test', settings)).toThrow('At least one column must show.');
  });

  it('lists the nine column ids and labels in display order', () => {
    expect(CUSTOMER_COLUMNS.map(({ id, label }) => [id, label])).toEqual([
      ['avatar', 'Image'], ['id', 'ID'], ['firstName', 'First Name'], ['lastName', 'Last Name'], ['email', 'Email'],
      ['billing', 'Billing Address'], ['shipping', 'Shipping Address'], ['createdAt', 'Date Created'], ['actions', 'Actions'],
    ]);
  });

  it('leaves ID, Shipping Address and Date Created off for a stored five-column layout', () => {
    const saved = { avatar: true, firstName: true, lastName: true, email: true, billing: true };
    expect(loadCustomerColumns(fakeStorage({ [KEY]: JSON.stringify(saved) }), 'https://a.test'))
      .toEqual({ ...saved, id: false, shipping: false, createdAt: false, actions: true });
  });

  it.each([
    ['["email","avatar","email","bogus"]', ['email', 'id', 'firstName', 'lastName', 'avatar', 'billing', 'shipping', 'createdAt', 'actions']],
    ['{}', DEFAULT_CUSTOMER_COLUMN_ORDER],
  ] as const)('loads the stored column order %s', (value, expected) => {
    const storage = fakeStorage({ 'medusapos.customer-column-order.https://a.test': value });
    const hook = renderHook(() => useCustomerColumns(storage, 'https://a.test'));
    expect(hook.result.current.order).toEqual(expected);
    hook.unmount();
  });

  it('round-trips the order per store and resets both order and switches', () => {
    const storage = fakeStorage();
    const mount = (url: string) => renderHook(() => useCustomerColumns(storage, url));
    const first = mount('https://a.test');
    const order = [...DEFAULT_CUSTOMER_COLUMN_ORDER].reverse();
    act(() => { first.result.current.saveOrder(order); first.result.current.save({ ...DEFAULT_CUSTOMER_COLUMNS, shipping: true }); });
    first.unmount();
    const other = mount('https://b.test');
    expect(other.result.current.order).toEqual(DEFAULT_CUSTOMER_COLUMN_ORDER);
    other.unmount();
    const again = mount('https://a.test');
    expect(again.result.current.order).toEqual(order);
    expect(again.result.current.settings.shipping).toBe(true);
    act(() => again.result.current.reset());
    expect(again.result.current.order).toEqual(DEFAULT_CUSTOMER_COLUMN_ORDER);
    expect(again.result.current.settings).toEqual(DEFAULT_CUSTOMER_COLUMNS);
    again.unmount();
  });
});
