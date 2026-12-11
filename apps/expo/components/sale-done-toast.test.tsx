// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SALE_DONE_TOAST_MS, SALE_DONE_WATCH_MS, useSaleDoneToast } from './sale-done-toast';

const applied = { id: 'a', serverRefs: { orderId: 'order_1', displayId: '1042', totalMinor: 2400 } };
const message = 'Payment completed for order #1042';
const mount = (recent: Parameters<typeof useSaleDoneToast>[0] = []) =>
  renderHook(useSaleDoneToast, { initialProps: recent });
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('waits for the watched order to get its store number', () => {
  const { result, rerender } = mount([{ id: 'a' }]);
  act(() => result.current.watch('a'));
  expect(result.current.text).toBeNull();
  rerender([applied]);
  expect(result.current.text).toBe(message);
});

it('hides the message after three seconds and does not repeat it', () => {
  const recent = [applied];
  const { result, rerender } = mount(recent);
  act(() => result.current.watch('a'));
  act(() => { vi.advanceTimersByTime(SALE_DONE_TOAST_MS - 1); });
  expect(result.current.text).toBe(message);
  act(() => { vi.advanceTimersByTime(1); });
  expect(result.current.text).toBeNull();
  rerender(recent);
  expect(result.current.text).toBeNull();
});

it('ignores store numbers without a watch', () => {
  const { result } = mount([applied]);
  expect(result.current.text).toBeNull();
});

it('ignores a store number for a different order', () => {
  const { result, rerender } = mount();
  act(() => result.current.watch('b'));
  rerender([applied]);
  expect(result.current.text).toBeNull();
});

it('ignores a store number arriving after the watch expires', () => {
  const { result, rerender } = mount();
  act(() => result.current.watch('a'));
  act(() => { vi.advanceTimersByTime(SALE_DONE_WATCH_MS + 1); });
  rerender([applied]);
  expect(result.current.text).toBeNull();
});

it('only announces the latest watched order', () => {
  const { result, rerender } = mount();
  act(() => result.current.watch('a'));
  act(() => result.current.watch('b'));
  rerender([applied]);
  expect(result.current.text).toBeNull();
  rerender([applied, { id: 'b', serverRefs: { orderId: 'order_2', displayId: '1043', totalMinor: 2400 } }]);
  expect(result.current.text).toBe('Payment completed for order #1043');
});

it('announces an already available store number at watch time', () => {
  const { result } = mount([applied]);
  act(() => result.current.watch('a'));
  expect(result.current.text).toBe(message);
});
