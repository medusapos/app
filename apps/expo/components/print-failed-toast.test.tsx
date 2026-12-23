// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useAutoPrintReceipt } from '../lib/printing-settings';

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
  expect(latest).toHaveBeenCalledExactlyOnceWith(error, 'finished');
});
