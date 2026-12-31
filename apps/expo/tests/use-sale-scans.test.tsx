// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, renderHook } from '@testing-library/react';
import { ScanHubProvider, useScanHub } from '@tallyui/pos';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_SCANNER_SETTINGS } from '../lib/scanner-settings';
import { useSaleScans } from '../lib/use-sale-scans';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

function mount(active = true) {
  const onScan = vi.fn(), onTooShort = vi.fn();
  let warns = true;
  const { result, rerender } = renderHook((callback) => {
    useSaleScans(active, DEFAULT_SCANNER_SETTINGS, callback, warns ? onTooShort : undefined);
    return useScanHub();
  }, {
    initialProps: onScan,
    wrapper: ({ children }: { children: ReactNode }) => (
      <ScanHubProvider profiles={{ read: async () => [], save: async () => {} }} settings={DEFAULT_SCANNER_SETTINGS}>
        {children}
      </ScanHubProvider>
    ),
  });
  const device = (code: string, symbology?: string) => act(() => {
    result.current.emit({ code, symbology, source: { kind: 'hid-pos' }, timestamp: Date.now() });
  });
  const warn = (on: boolean) => { warns = on; rerender(onScan); };
  return { onScan, onTooShort, device, rerender, warn };
}

function wedge(code: string) {
  for (const key of code) fireEvent.keyDown(document.body, { key });
  fireEvent.keyDown(document.body, { key: 'Enter' });
  act(() => { vi.advanceTimersByTime(150); });
}

it('drops a device copy after a keyboard scan', () => {
  const { device, onScan } = mount();
  wedge('AB123');
  device('AB123');
  expect(onScan).toHaveBeenCalledExactlyOnceWith('AB123', undefined);
});

it('times a keyboard copy from its first key even when it settles over 500 ms after the device', () => {
  const { device, onScan } = mount();
  device('AB123');
  vi.advanceTimersByTime(400);
  wedge('AB123');
  expect(onScan).toHaveBeenCalledExactlyOnceWith('AB123', undefined);
});

it('counts the padded and unpadded UPC-A as one scan across sources', () => {
  const { device, onScan } = mount();
  wedge('0012345678905');
  device('012345678905');
  expect(onScan).toHaveBeenCalledExactlyOnceWith('0012345678905', undefined);
});

it('delivers both scans from the same source', () => {
  const { device, onScan } = mount();
  device('AB123');
  device('AB123');
  expect(onScan.mock.calls).toEqual([['AB123', undefined], ['AB123', undefined]]);
});

it('delivers scans from two sources 600 ms apart', () => {
  const { device, onScan } = mount();
  device('AB123');
  vi.advanceTimersByTime(600);
  wedge('AB123');
  expect(onScan.mock.calls).toEqual([['AB123', undefined], ['AB123', undefined]]);
});

it('keeps different codes and passes the device symbology to the latest callback', () => {
  const { device, onScan, rerender } = mount();
  wedge('AB123');
  const latest = vi.fn();
  rerender(latest);
  device('AB123');
  device('01234565', 'upc_e');
  expect(onScan).toHaveBeenCalledExactlyOnceWith('AB123', undefined);
  expect(latest).toHaveBeenCalledExactlyOnceWith('01234565', 'upc_e');
});

it('ignores both sources while inactive', () => {
  const { device, onScan } = mount(false);
  device('AB123');
  wedge('XY456');
  expect(onScan).not.toHaveBeenCalled();
});

it('still warns for a short keyboard burst', () => {
  const { onScan, onTooShort } = mount();
  wedge('12');
  expect(onTooShort).toHaveBeenCalledExactlyOnceWith('12');
  expect(onScan).not.toHaveBeenCalled();
});

it('says nothing for a short code without a callback, and the next one with a callback still warns', () => {
  vi.advanceTimersByTime(31_000); // past the wait the test above started
  const { onScan, onTooShort, warn } = mount();
  warn(false);
  wedge('12');
  warn(true);
  wedge('34');
  expect(onTooShort).toHaveBeenCalledExactlyOnceWith('34');
  expect(onScan).not.toHaveBeenCalled();
});

it('answers a device scan once when its keyboard copy settles in another stage', () => {
  const { device, onScan, rerender } = mount();
  device('AB123');
  for (const key of 'AB123') fireEvent.keyDown(document.body, { key });
  const next = vi.fn();
  rerender(next);
  act(() => { vi.advanceTimersByTime(150); });
  expect(onScan).toHaveBeenCalledExactlyOnceWith('AB123', undefined);
  expect(next).not.toHaveBeenCalled();
});

it('answers a scan by the stage in which it ends', () => {
  const { onScan, rerender } = mount();
  for (const key of 'AB1') fireEvent.keyDown(document.body, { key });
  const next = vi.fn();
  rerender(next);
  wedge('23');
  expect(onScan).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledExactlyOnceWith('AB123', undefined);
});
