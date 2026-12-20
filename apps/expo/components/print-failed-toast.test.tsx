// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useAutoPrintReceipt } from '../lib/printing-settings';
import { useFailedPrint } from './print-failed-toast';

afterEach(() => { cleanup(); vi.useRealTimers(); });

it('reports the original print once to the latest failure handler', async () => {
  vi.useFakeTimers();
  const error = new Error('offline');
  const print = vi.fn().mockRejectedValue(error);
  const first = vi.fn(), latest = vi.fn();
  const { rerender } = renderHook(({ job, report }) => useAutoPrintReceipt('finished', true, job, undefined, undefined, report),
    { initialProps: { job: print, report: first } });
  rerender({ job: vi.fn(), report: latest });
  await act(async () => { await vi.runAllTimersAsync(); });
  expect(first).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledExactlyOnceWith(error, print);
});

it('guards two presses before render and keeps a newer failure when the retry succeeds', async () => {
  const { result } = renderHook(useFailedPrint);
  const print = vi.fn().mockResolvedValue(undefined);
  act(() => result.current.report(new Error(), print));
  const retry = result.current.retry!.onPress;
  const newer = vi.fn();
  await act(async () => {
    retry();
    retry();
    result.current.report(new Error(), newer);
  });
  expect(print).toHaveBeenCalledOnce();
  await act(async () => { result.current.retry!.onPress(); });
  expect(newer).toHaveBeenCalledOnce();
});
