// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { enqueueReceiptEmail, useReceiptEmailQueueDrain } from '../lib/receipt-email-queue';

const baseUrl = 'https://store.test';
const email = 'buyer@example.com';
function fixture() {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const [row] = enqueueReceiptEmail(storage, baseUrl, 'sale', email, Date.now());
  const resolveOrderId = vi.fn(async (): Promise<string | undefined> => undefined);
  const args = { baseUrl, storage, now: Date.now, resolveOrderId, send: vi.fn(async () => {}), onSent: vi.fn() };
  return { args, row };
}
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('H1: drains on mount, on a new resolved count and on enabling, but never while disabled', async () => {
  const { args } = fixture();
  const hook = renderHook(({ enabled, count }) => useReceiptEmailQueueDrain(enabled, count, true, args),
    { initialProps: { enabled: true, count: 0 } });
  await act(async () => {});
  expect(args.resolveOrderId).toHaveBeenCalledTimes(1);
  hook.rerender({ enabled: true, count: 1 });
  await act(async () => {});
  expect(args.resolveOrderId).toHaveBeenCalledTimes(2);
  hook.rerender({ enabled: false, count: 2 });
  await act(async () => hook.result.current());
  expect(args.resolveOrderId).toHaveBeenCalledTimes(2);
  hook.rerender({ enabled: true, count: 2 });
  await act(async () => {});
  expect(args.resolveOrderId).toHaveBeenCalledTimes(3);
});

it('H2: concurrent mounts and explicit triggers send once and notify both mounted callers', async () => {
  const { args, row } = fixture();
  args.resolveOrderId.mockResolvedValue('order_123');
  const other = { ...args, onSent: vi.fn() };
  const first = renderHook(() => useReceiptEmailQueueDrain(true, 1, true, args));
  const second = renderHook(() => useReceiptEmailQueueDrain(true, 1, true, other));
  await act(async () => { first.result.current(); second.result.current(); });
  expect(args.send).toHaveBeenCalledExactlyOnceWith('order_123', email, undefined);
  expect(args.onSent).toHaveBeenCalledExactlyOnceWith(row);
  expect(other.onSent).toHaveBeenCalledExactlyOnceWith(row);
});

it('H3: one minute timer drains an unresolved row and survives the first caller unmounting', async () => {
  vi.useFakeTimers();
  const { args } = fixture();
  const first = renderHook(() => useReceiptEmailQueueDrain(true, 0, true, args));
  renderHook(() => useReceiptEmailQueueDrain(true, 0, true, args));
  await act(async () => {});
  args.resolveOrderId.mockClear();
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(args.resolveOrderId).toHaveBeenCalledExactlyOnceWith('sale');
  first.unmount();
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(args.resolveOrderId).toHaveBeenCalledTimes(2);
});
