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
  let listenOnly = false;
  const { result, rerender } = renderHook((callback) => {
    useSaleScans(active, DEFAULT_SCANNER_SETTINGS, callback, onTooShort, listenOnly);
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
  const listen = (only: boolean) => { listenOnly = only; rerender(onScan); };
  return { onScan, onTooShort, device, rerender, listen };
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

it('hears both sources while only listening, and no short code', () => {
  const { device, listen, onScan, onTooShort } = mount();
  listen(true);
  wedge('AB123');
  device('XY456');
  wedge('12');
  expect(onScan.mock.calls).toEqual([['AB123', undefined], ['XY456', undefined]]);
  expect(onTooShort).not.toHaveBeenCalled();
});

it.each([true, false])('answers a device scan once when its keyboard copy settles after the change to listenOnly=%s', (only) => {
  const { device, listen, onScan } = mount();
  listen(!only);
  device('AB123');
  for (const key of 'AB123') fireEvent.keyDown(document.body, { key });
  listen(only);
  act(() => { vi.advanceTimersByTime(150); });
  expect(onScan).toHaveBeenCalledExactlyOnceWith('AB123', undefined);
});

it('drops a scan that began while only listening, wherever it ends, and hears the next one', () => {
  const { listen, onScan } = mount();
  listen(true);
  for (const key of 'AB1') fireEvent.keyDown(document.body, { key });
  listen(false);
  wedge('23456');
  expect(onScan).not.toHaveBeenCalled();
  wedge('XY456');
  expect(onScan).toHaveBeenCalledExactlyOnceWith('XY456', undefined);
});
