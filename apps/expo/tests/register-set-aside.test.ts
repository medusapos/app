import { expect, it, vi } from 'vitest';
import { readSetAside, setAside, shownRegisterRows } from '../lib/register-set-aside';

const scope = { baseUrl: 'https://store-a.test', registerId: 'reg-1' };
function fakeStorage() {
  const data = new Map<string, string>();
  return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key) };
}

it('merges ids only within their store and register', () => {
  const storage = fakeStorage();
  setAside(scope, ['first'], storage);
  setAside(scope, ['first', 'second'], storage);
  expect(readSetAside(scope, storage)).toEqual(new Set(['first', 'second']));
  expect(readSetAside({ ...scope, baseUrl: 'https://store-b.test' }, storage)).toEqual(new Set());
  expect(readSetAside({ ...scope, registerId: 'reg-2' }, storage)).toEqual(new Set());
});

it.each(['{', '{}', '["first",2]'])('treats malformed storage (%s) as empty', (raw) => {
  const storage = fakeStorage();
  storage.setItem('medusapos.register-set-aside.https://store-a.test|reg-1', raw);
  expect(readSetAside(scope, storage)).toEqual(new Set());
});

it('tolerates storage read and write failures', () => {
  const storage = fakeStorage();
  vi.spyOn(storage, 'getItem').mockImplementation(() => { throw Error(); });
  expect(readSetAside(scope, storage)).toEqual(new Set());
  expect(() => setAside(scope, ['first'], storage)).not.toThrow();
  vi.mocked(storage.getItem).mockRestore();
  vi.spyOn(storage, 'setItem').mockImplementation(() => { throw Error(); });
  expect(() => setAside(scope, ['first'], storage)).not.toThrow();
});

it('hides only set-aside rows that are still not requeueable', () => {
  const hidden = { commandId: 'hidden', label: { text: 'Pay in' }, requeueable: false };
  const fresh = { ...hidden, commandId: 'fresh' };
  const retryable = { ...hidden, commandId: 'retry', requeueable: true };
  expect(shownRegisterRows([hidden, fresh, retryable], new Set(['hidden', 'retry']))).toEqual([fresh, retryable]);
});
