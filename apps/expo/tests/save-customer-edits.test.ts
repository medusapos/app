import { describe, expect, it, vi } from 'vitest';
import { createMedusaAdminUserConnector } from '@tallyui/connector-medusa';
import { CustomerServiceError, type Customer, type CustomerPatch } from '@tallyui/core';
import { LIMIT_MESSAGE, READ_LIMIT_MS, readFetch } from '../lib/limited-fetch';
import { saveCustomerEdits } from '../lib/save-customer-edits';

const ada: Customer = { id: 'ada', name: 'Ada Lovelace', firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', phone: '+44 1' };
const same = { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', phone: '+44 1', address: '' };
const fakeUpdate = () => vi.fn(async (_id: string, patch: CustomerPatch): Promise<Customer> => ({ ...ada, ...patch }));

describe('saveCustomerEdits', () => {
  it('sends only the changed fields, trimmed', async () => {
    const update = fakeUpdate();
    await saveCustomerEdits(update, ada, { ...same, firstName: '  Augusta ', email: ' ada@example.com ' }, undefined, undefined);
    expect(update).toHaveBeenCalledExactlyOnceWith('ada', { firstName: 'Augusta' });
  });

  it('adds billing and shipping when given', async () => {
    const update = fakeUpdate();
    const billing = { address1: '1 Market St', city: 'Leeds', country: 'GB' };
    const shipping = { address1: '2 Dock Rd', city: 'Hull', country: 'GB' };
    await saveCustomerEdits(update, ada, same, billing, shipping);
    expect(update).toHaveBeenCalledExactlyOnceWith('ada', { billing, shipping });
  });

  it('returns null without calling update when nothing changed', async () => {
    const update = fakeUpdate();
    expect(await saveCustomerEdits(update, ada, same, undefined, undefined)).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  it('sends an empty phone as an empty string to clear it', async () => {
    const update = fakeUpdate();
    await saveCustomerEdits(update, ada, { ...same, phone: '  ' }, undefined, undefined);
    expect(update).toHaveBeenCalledExactlyOnceWith('ada', { phone: '' });
  });

  it('returns the updated customer', async () => {
    const updated = { ...ada, lastName: 'King', name: 'Ada King' };
    const update = vi.fn(async () => updated);
    expect(await saveCustomerEdits(update, ada, { ...same, lastName: 'King' }, undefined, undefined)).toBe(updated);
  });

  it('sends a changed company alone, trimmed', async () => {
    const update = fakeUpdate();
    await saveCustomerEdits(update, { ...ada, company: 'Acme' }, { ...same, company: ' Acme Ltd ' }, undefined, undefined);
    expect(update).toHaveBeenCalledExactlyOnceWith('ada', { company: 'Acme Ltd' });
  });

  it('sends no patch for the same company with spaces around it', async () => {
    const update = fakeUpdate();
    expect(await saveCustomerEdits(update, { ...ada, company: 'Acme' }, { ...same, company: ' Acme ' }, undefined, undefined)).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  it('sends a blanked company as an empty string to clear it', async () => {
    const update = fakeUpdate();
    await saveCustomerEdits(update, { ...ada, company: 'Acme' }, { ...same, company: '' }, undefined, undefined);
    expect(update).toHaveBeenCalledExactlyOnceWith('ada', { company: '' });
  });

  it('sends no patch when neither the values nor the customer have a company', async () => {
    const update = fakeUpdate();
    expect('company' in same).toBe(false);
    expect(await saveCustomerEdits(update, ada, same, undefined, undefined)).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    ['the opened phone put back', '+44 1', ['+44 2'], { phone: '+44 1' }],
    ['the unanswered phone again', ' +44 2 ', ['+44 2'], { phone: '+44 2' }],
    ['the opened phone after two unanswered Saves', '+44 1', ['+44 2', '+44 3'], { phone: '+44 1' }],
  ])('after an unanswered Save sends %s', async (_, phone, sent, patch) => {
    const update = fakeUpdate();
    await saveCustomerEdits(update, ada, { ...same, phone }, undefined, undefined, undefined, sent.map((phone) => ({ ...same, phone })));
    expect(update).toHaveBeenCalledExactlyOnceWith('ada', patch);
  });

  it('returns null when an unanswered Save held the opened values, spaces aside', async () => {
    const update = fakeUpdate();
    expect(await saveCustomerEdits(update, ada, same, undefined, undefined, undefined, [{ ...same, phone: ' +44 1 ' }])).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });
});

it.each([
  ['the store never answers', () => new Promise(() => {}), { code: 'network', message: LIMIT_MESSAGE }],
  ['the store answers with 200 but the body never ends', async () => ({ ok: true, status: 200, json: () => new Promise(() => {}) }),
    { code: 'server', status: 200 }],
] as const)('the installed connector reports the update error when %s', async (_, reply, expected) => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(reply));
  try {
    const connector = createMedusaAdminUserConnector();
    const context = { connectorId: 'medusa', baseUrl: 'https://store.test', headers: {}, fetch: readFetch };
    const ended = saveCustomerEdits((id, patch) => connector.updateCustomer!(context, id, patch), ada, { ...same, phone: '+44 2' },
      undefined, undefined).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(READ_LIMIT_MS);
    const error = await ended;
    expect(error).toBeInstanceOf(CustomerServiceError);
    expect(error).toMatchObject(expected);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
