// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectorUnauthorizedError } from '@tallyui/core';
import {
  findCashierCustomer, forgetDeletedCashierCustomer, loadCashierCustomer, loadDefaultCustomerIsCashier,
  saveDefaultCustomerIsCashier, useCashierCustomer,
} from './cashier-customer';

const baseUrl = 'https://store.test', email = 'Admin@Store.test';
const switchKey = 'medusapos.default-customer-is-cashier.' + baseUrl;
const cacheKey = 'medusapos.cashier-customer.' + baseUrl + '.admin@store.test';
const admin = { id: 'cus_admin', name: 'Store Admin', email: 'admin@store.test' };
const fuzzy = { id: 'cus_x', name: 'X Admin', email: 'xadmin@store.test' };
function fakeStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
}
const session = { baseUrl, email };
const failing = () => Promise.reject(new Error('offline'));
afterEach(cleanup);

describe('cashier-customer', () => {
  it('is off by default, saves per store, and turning it off removes the key', () => {
    const storage = fakeStorage();
    expect(loadDefaultCustomerIsCashier(storage, baseUrl)).toBe(false);
    expect(loadDefaultCustomerIsCashier(null, baseUrl)).toBe(false);
    saveDefaultCustomerIsCashier(storage, baseUrl, true);
    expect(loadDefaultCustomerIsCashier(storage, baseUrl)).toBe(true);
    expect(loadDefaultCustomerIsCashier(storage, 'https://other.test')).toBe(false);
    saveDefaultCustomerIsCashier(storage, baseUrl, false);
    expect(storage.store.has(switchKey)).toBe(false);
    expect(loadDefaultCustomerIsCashier(storage, baseUrl)).toBe(false);
  });

  it('finds the exact email match case-insensitively, skipping a fuzzy hit listed first', async () => {
    const search = vi.fn().mockResolvedValue([fuzzy, { ...admin, email: 'ADMIN@store.test' }]);
    expect(await findCashierCustomer(search, ' admin@Store.test ')).toEqual({ ...admin, email: 'ADMIN@store.test' });
    expect(search).toHaveBeenCalledWith('admin@Store.test');
  });

  it('finds nothing when no result has that email', async () => {
    expect(await findCashierCustomer(vi.fn().mockResolvedValue([fuzzy, { id: 'cus_n', name: 'No email' }]), email)).toBeNull();
  });

  it('resolves through the search, caches the customer, and every hook sees the switch turned off', async () => {
    const storage = fakeStorage({ [switchKey]: 'true' });
    const search = vi.fn().mockResolvedValue([fuzzy, admin]);
    const first = renderHook(() => useCashierCustomer(storage, session, search));
    expect(first.result.current.status).toBe('resolving');
    await waitFor(() => expect(first.result.current.status).toBe('found'));
    expect(first.result.current.customer).toEqual(admin);
    expect(loadCashierCustomer(storage, baseUrl, email)).toEqual(admin);
    const second = renderHook(() => useCashierCustomer(storage, session, search));
    await waitFor(() => expect(second.result.current.status).toBe('found'));
    first.rerender();
    expect(search).toHaveBeenCalledTimes(2);
    act(() => second.result.current.setOn(false));
    expect(first.result.current).toMatchObject({ on: false, customer: null, status: 'off' });
    expect(storage.store.has(switchKey)).toBe(false);
  });

  it('clears a stale cached customer when the search finds no match', async () => {
    const storage = fakeStorage({ [switchKey]: 'true', [cacheKey]: JSON.stringify(admin) });
    const { result } = renderHook(() => useCashierCustomer(storage, session, vi.fn().mockResolvedValue([fuzzy])));
    expect(result.current).toMatchObject({ status: 'resolving', customer: admin });
    await waitFor(() => expect(result.current.status).toBe('none'));
    expect(result.current.customer).toBeNull();
    expect(storage.store.has(cacheKey)).toBe(false);
  });

  it('keeps the cached customer when the search fails, and reports the error', async () => {
    const storage = fakeStorage({ [switchKey]: 'true', [cacheKey]: JSON.stringify(admin) });
    const failure = new Error('offline'), onError = vi.fn();
    const { result } = renderHook(() => useCashierCustomer(storage, session, vi.fn().mockRejectedValue(failure), onError));
    await waitFor(() => expect(result.current.status).toBe('offline'));
    expect(result.current.customer).toEqual(admin);
    expect(onError).toHaveBeenCalledWith(failure);
    expect(storage.getItem(cacheKey)).toBe(JSON.stringify(admin));
  });

  it('says offline, not none, when the search fails and no customer was found earlier', async () => {
    const { result } = renderHook(() => useCashierCustomer(fakeStorage({ [switchKey]: 'true' }), session, failing));
    await waitFor(() => expect(result.current.status).not.toBe('resolving'));
    expect(result.current).toMatchObject({ status: 'offline', customer: null });
  });

  describe('when the connection returns', () => {
    const send = (type: 'online' | 'offline') => act(async () => { window.dispatchEvent(new Event(type)); });
    const reconnect = async () => { await send('offline'); await send('online'); };
    async function mount(search: (query: string) => Promise<(typeof admin)[]>, initial: Record<string, string> = {}) {
      const storage = fakeStorage({ [switchKey]: 'true', ...initial });
      const statuses: string[] = [], onError = vi.fn();
      const view = renderHook((props: typeof session) => {
        const cashier = useCashierCustomer(storage, props, search, onError);
        statuses.push(cashier.status);
        return cashier;
      }, { initialProps: session });
      await act(async () => {});
      return { ...view, storage, statuses, onError };
    }

    it('searches again after a failure, stays offline meanwhile, and takes over the customer found', async () => {
      let answer!: (customers: (typeof admin)[]) => void;
      const search = vi.fn().mockRejectedValueOnce(new Error('offline'))
        .mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
      const { result, storage, statuses } = await mount(search);
      expect(result.current.status).toBe('offline');
      const before = statuses.length;
      await send('offline');
      expect(search).toHaveBeenCalledOnce();
      await send('online');
      expect(search).toHaveBeenCalledTimes(2);
      await reconnect(); // One still under way isn't sent a second time.
      expect(search).toHaveBeenCalledTimes(2);
      expect(result.current.status).toBe('offline');
      await act(async () => answer([fuzzy, admin]));
      expect(result.current).toMatchObject({ status: 'found', customer: admin });
      expect(statuses.slice(before)).not.toContain('resolving');
      expect(loadCashierCustomer(storage, baseUrl, email)).toEqual(admin);
      await reconnect();
      expect(search).toHaveBeenCalledTimes(2);
    });

    it('reports each failure, and a later answer without a match clears the customer found earlier', async () => {
      const first = new Error('first'), second = new Error('second');
      const search = vi.fn().mockRejectedValueOnce(first).mockRejectedValueOnce(second).mockResolvedValue([fuzzy]);
      const { result, storage, onError } = await mount(search, { [cacheKey]: JSON.stringify(admin) });
      await reconnect();
      expect(result.current).toMatchObject({ status: 'offline', customer: admin });
      expect(onError.mock.calls).toEqual([[first], [second]]);
      await reconnect();
      expect(result.current).toMatchObject({ status: 'none', customer: null });
      expect(storage.store.has(cacheKey)).toBe(false);
    });

    it.each([
      ['a customer found', () => Promise.resolve([admin]), 1],
      ['no customer found', () => Promise.resolve([fuzzy]), 1],
      ['a refused sign-in', () => Promise.reject(new ConnectorUnauthorizedError('refused', 401)), 1],
      ['a missing permission', () => Promise.reject(new ConnectorUnauthorizedError('forbidden', 403)), 2],
    ])('after %s', async (_case, answer, calls) => {
      const search = vi.fn(answer);
      await mount(search);
      await reconnect();
      expect(search).toHaveBeenCalledTimes(calls);
    });

    it('sends nothing once the switch is off, and drops a second answer that comes after that', async () => {
      let answer!: (customers: (typeof admin)[]) => void;
      const search = vi.fn().mockRejectedValueOnce(new Error('offline'))
        .mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; })).mockRejectedValue(new Error('offline'));
      const { result, storage } = await mount(search);
      await reconnect();
      act(() => result.current.setOn(false));
      await act(async () => answer([admin]));
      expect(storage.store.has(cacheKey)).toBe(false);
      await act(async () => result.current.setOn(true));
      expect(result.current.status).toBe('offline');
      expect(search).toHaveBeenCalledTimes(3);
      act(() => result.current.setOn(false));
      await reconnect();
      expect(search).toHaveBeenCalledTimes(3);
    });

    it('drops a second answer for the email signed in before', async () => {
      let answer!: (customers: (typeof admin)[]) => void;
      const search = vi.fn().mockRejectedValueOnce(new Error('offline'))
        .mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; })).mockResolvedValue([]);
      const { result, rerender, storage } = await mount(search);
      await reconnect();
      await act(async () => rerender({ baseUrl, email: 'other@store.test' }));
      await act(async () => answer([admin]));
      expect(result.current).toMatchObject({ status: 'none', customer: null });
      expect(storage.store.has(cacheKey)).toBe(false);
    });
  });

  it.each([['found', null, admin], ['found', { ...admin, id: 'cus_old' }, admin], ['none', admin, null]] as const)(
    'gives the search answer (%s) when this device refuses to store it', async (status, held, customer) => {
      const storage = fakeStorage({ [switchKey]: 'true', ...(held && { [cacheKey]: JSON.stringify(held) }) });
      const refuse = vi.fn(() => { throw new Error('denied'); }), onError = vi.fn();
      const full = { ...storage, setItem: refuse, removeItem: refuse };
      const { result } = renderHook(() => useCashierCustomer(full, session, vi.fn().mockResolvedValue(customer ? [customer] : [fuzzy]), onError));
      await waitFor(() => expect(result.current).toMatchObject({ status, customer }));
      expect(refuse).toHaveBeenCalledOnce();
      expect(onError).not.toHaveBeenCalled();
      expect(loadCashierCustomer(full, baseUrl, email)).toEqual(held);
    });

  it('keeps the found customer in both of two hooks when every write is refused, and a stored one reaches both', async () => {
    const storage = fakeStorage({ [switchKey]: 'true' });
    const full = { ...storage, setItem: () => { throw new Error('denied'); } };
    const answers: ((customers: (typeof admin)[]) => void)[] = [];
    const search = () => new Promise<(typeof admin)[]>((resolve) => { answers.push(resolve); });
    const first = renderHook(() => useCashierCustomer(full, session, search));
    const second = renderHook(() => useCashierCustomer(full, session, search));
    await act(async () => answers[0]([admin]));
    expect(first.result.current).toMatchObject({ status: 'found', customer: admin });
    expect(second.result.current).toMatchObject({ status: 'resolving', customer: null });
    await act(async () => answers[1]([admin]));
    for (const { result } of [first, second]) expect(result.current).toMatchObject({ status: 'found', customer: admin });

    const renamed = { ...admin, name: 'Renamed Admin' };
    renderHook(() => useCashierCustomer(storage, session, search));
    await act(async () => answers[2]([renamed]));
    for (const { result } of [first, second]) expect(result.current.customer).toEqual(renamed);
  });

  it('forgets the cached customer only for a customer_ignored warning naming it', () => {
    const storage = fakeStorage({ [cacheKey]: JSON.stringify(admin) });
    expect(forgetDeletedCashierCustomer(storage, baseUrl, email, [
      { code: 'customer_ignored', customerId: 'cus_other' },
      { code: 'insufficient_stock', variantId: 'blue', quantity: 2 },
    ])).toBe(false);
    expect(forgetDeletedCashierCustomer(storage, baseUrl, email, undefined)).toBe(false);
    expect(storage.store.has(cacheKey)).toBe(true);
    expect(forgetDeletedCashierCustomer(storage, baseUrl, email, [{ code: 'customer_ignored', customerId: 'cus_admin' }])).toBe(true);
    expect(storage.store.has(cacheKey)).toBe(false);
  });
});
