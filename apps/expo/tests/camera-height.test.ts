// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useCameraHeight } from '../lib/camera-height';

// Newer Node versions have their own localStorage global, which hides jsdom's.
const { localStorage, Storage } = (globalThis as unknown as { jsdom: { window: Window & typeof globalThis } }).jsdom.window;
const store = 'https://store.test';
const email = 'cashier@example.com';
const key = `medusapos.camera-height.${store}.${email}`;
const fallback = 212;
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

it('rounds and saves only to the normalized cashier key for this store', () => {
  const writes = vi.spyOn(Storage.prototype, 'setItem');
  const mount = (url: string, user: string) => renderHook(() => useCameraHeight(localStorage, url, user, fallback));
  const first = mount(store, '  CASHIER@example.com  ');
  act(() => first.result.current.save(239.6));
  expect(first.result.current.height).toBe(240);
  for (const ignored of [240.1, 95, 481]) act(() => first.result.current.save(ignored));
  expect(writes.mock.calls).toEqual([[key, '240']]);
  first.unmount();
  expect(mount(store, email).result.current.height).toBe(240);
  expect(mount(store, 'other@example.com').result.current.height).toBe(fallback);
  expect(mount('https://other.test', email).result.current.height).toBe(fallback);
});

it.each(['95', '481', '200.5', 'null', '{'])('uses the till height for invalid stored value %s', (raw) => {
  localStorage.setItem(key, raw);
  const { result } = renderHook(() => useCameraHeight(localStorage, store, email, fallback));
  expect(result.current.height).toBe(fallback);
});

it('uses the new cashier or store height on the first render after a switch', () => {
  const other = 'other@example.com';
  localStorage.setItem(key, '96');
  localStorage.setItem(`medusapos.camera-height.${store}.${other}`, '480');
  const heights: number[] = [];
  const { rerender } = renderHook(({ url, user }) => {
    heights.push(useCameraHeight(localStorage, url, user, fallback).height);
  }, { initialProps: { url: store, user: email } });
  expect(heights[0]).toBe(96);
  heights.length = 0;
  rerender({ url: store, user: other });
  expect(heights[0]).toBe(480);
  heights.length = 0;
  rerender({ url: 'https://other.test', user: other });
  expect(heights[0]).toBe(fallback);
});

it('starts at the till height and keeps the drag for the session when storage throws', () => {
  const unavailable = () => { throw new Error('Storage unavailable'); };
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(unavailable);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(unavailable);
  const { result } = renderHook(() => useCameraHeight(localStorage, store, email, fallback));
  expect(result.current.height).toBe(fallback);
  act(() => result.current.save(300));
  expect(result.current.height).toBe(300);
});
