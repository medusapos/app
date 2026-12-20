// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { TextInput } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_SCANNER_SETTINGS } from '../lib/scanner-settings';
import { useWedgeScan, useWedgeScanField } from '../lib/use-wedge-scan';

const settings = { ...DEFAULT_SCANNER_SETTINGS, prefix: '#', suffix: '!' };
const onScan = vi.fn(), onTooShort = vi.fn();
let time = 0;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(time += 120_000); // past the cooldown, even after a test that runs the clock 30 seconds on
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.useRealTimers(); });

function burst(raw: string, enter = false) {
  for (const key of raw) fireEvent.keyDown(document.body, { key });
  if (enter) fireEvent.keyDown(document.body, { key: 'Enter' });
  act(() => { vi.advanceTimersByTime(150); });
}

it.each([['12', false], ['AB', true]] as const)('warns once for %s with Enter=%s', (code, enter) => {
  renderHook(() => useWedgeScan(true, settings, onScan, onTooShort));
  burst(code, enter);
  expect(onTooShort).toHaveBeenCalledExactlyOnceWith(code);
  expect(onScan).not.toHaveBeenCalled();
});

it.each([['AB', false], ['A', true], ['#A!', true]] as const)('ignores %s with Enter=%s', (raw, enter) => {
  renderHook(() => useWedgeScan(true, settings, onScan, onTooShort));
  burst(raw, enter);
  expect(onTooShort).not.toHaveBeenCalled();
  expect(onScan).not.toHaveBeenCalled();
});

it('accepts a code exactly as long as the minimum', () => {
  renderHook(() => useWedgeScan(true, settings, onScan, onTooShort));
  burst('#123!', true);
  expect(onScan).toHaveBeenCalledExactlyOnceWith('123');
  expect(onTooShort).not.toHaveBeenCalled();
});

it('ignores a short tail after a broken gap', () => {
  renderHook(() => useWedgeScan(true, settings, onScan, onTooShort));
  fireEvent.keyDown(document.body, { key: 'X' });
  vi.advanceTimersByTime(50);
  burst('12', true);
  expect(onTooShort).not.toHaveBeenCalled();
  expect(onScan).not.toHaveBeenCalled();
});

it('shares the 30 second wait across mounts and hooks, then warns without replacing field text', () => {
  const wedge = renderHook(() => useWedgeScan(true, settings, onScan, onTooShort));
  burst('12');
  burst('34');
  wedge.unmount();
  const { result } = renderHook(() => useWedgeScanField(settings, onScan, onTooShort));
  render(<TextInput defaultValue="prior" onKeyPress={result.current} />);
  const box = screen.getByRole('textbox') as HTMLInputElement;
  const scan = () => {
    for (const key of '#AB!') fireEvent.keyDown(box, { key });
    fireEvent.keyDown(box, { key: 'Enter' });
  };
  vi.advanceTimersByTime(29_849);
  scan();
  expect(onTooShort).toHaveBeenCalledExactlyOnceWith('12');
  vi.advanceTimersByTime(1);
  scan();
  expect(onTooShort.mock.calls).toEqual([['12'], ['AB']]);
  scan();
  expect(onTooShort).toHaveBeenCalledTimes(2);
  expect(onScan).not.toHaveBeenCalled();
  expect(box.value).toBe('prior');
});

it('ignores a one-character scan in a field', () => {
  const { result } = renderHook(() => useWedgeScanField(settings, onScan, onTooShort));
  render(<TextInput onKeyPress={result.current} />);
  const box = screen.getByRole('textbox');
  for (const key of [...'#A!', 'Enter']) fireEvent.keyDown(box, { key });
  expect(onTooShort).not.toHaveBeenCalled();
  expect(onScan).not.toHaveBeenCalled();
});
