import { describe, expect, it, vi } from 'vitest';
import type { Customer } from '@tallyui/core';
import { saveNewCustomer } from './save-new-customer';

const values = { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', phone: '', address: '' };
const customer: Customer = { id: 'cus_1', name: 'Ada Lovelace', email: 'ada@example.com', firstName: 'Ada', lastName: 'Lovelace' };
const billing = { address1: '1 Old St', city: 'London', country: 'GB' };
const shipping = { address1: '9 Dock Rd', city: 'Leeds', country: 'GB' };

describe('saveNewCustomer', () => {
  it('sends a defined shipping address in the same update patch as billing', async () => {
    const create = vi.fn(async () => customer);
    const update = vi.fn(async () => ({ ...customer, billing, shipping }));
    await saveNewCustomer({ create, update }, values, billing, shipping, { current: null });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith('cus_1', { billing, shipping });
  });
  it('updates for a shipping address alone, with no billing and no field change', async () => {
    const create = vi.fn(async () => customer);
    const update = vi.fn(async () => ({ ...customer, shipping }));
    const saved = await saveNewCustomer({ create, update }, values, undefined, shipping, { current: null });
    expect(update).toHaveBeenCalledWith('cus_1', { shipping });
    expect(saved.shipping).toEqual(shipping);
  });
  it('creates with the trimmed company', async () => {
    const create = vi.fn(async () => customer);
    await saveNewCustomer({ create }, { ...values, company: '  Acme Ltd ' }, undefined, undefined, { current: null });
    expect(create).toHaveBeenCalledExactlyOnceWith({ email: 'ada@example.com', firstName: 'Ada', lastName: 'Lovelace', company: 'Acme Ltd' });
  });
  it.each([['blank', '  '], ['undefined', undefined]])('leaves a %s company out of the create input', async (_, company) => {
    const create = vi.fn(async () => customer);
    await saveNewCustomer({ create }, { ...values, company }, undefined, undefined, { current: null });
    expect(create).toHaveBeenCalledExactlyOnceWith({ email: 'ada@example.com', firstName: 'Ada', lastName: 'Lovelace' });
  });
  it('patches only a changed company on a second Save', async () => {
    const create = vi.fn(async () => customer);
    const update = vi.fn(async () => ({ ...customer, company: 'Acme Ltd' }));
    await saveNewCustomer({ create, update }, { ...values, company: 'Acme Ltd' }, undefined, undefined,
      { current: { ...customer, company: 'Acme' } });
    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledExactlyOnceWith('cus_1', { company: 'Acme Ltd' });
  });
});
