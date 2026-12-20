// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { BackHandler, Platform } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useHardwareBack } from './use-hardware-back';

const platform = Platform.OS;
const remove = vi.fn();

beforeEach(() => {
  Platform.OS = 'android';
  vi.spyOn(BackHandler, 'addEventListener').mockReturnValue({ remove });
});

afterEach(() => {
  cleanup();
  Platform.OS = platform;
  vi.restoreAllMocks();
  remove.mockClear();
});

it('handles hardware Back once and consumes the press on Android', () => {
  const onBack = vi.fn();
  renderHook(() => useHardwareBack(true, onBack));
  const [event, listener] = vi.mocked(BackHandler.addEventListener).mock.calls[0];
  expect(event).toBe('hardwareBackPress');
  expect(listener()).toBe(true);
  expect(onBack).toHaveBeenCalledOnce();
});

it('calls the latest callback without subscribing again', () => {
  const first = vi.fn(), next = vi.fn();
  const { rerender } = renderHook((onBack) => useHardwareBack(true, onBack), { initialProps: first });
  rerender(next);
  expect(BackHandler.addEventListener).toHaveBeenCalledOnce();
  vi.mocked(BackHandler.addEventListener).mock.calls[0][1]();
  expect(first).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledOnce();
});

it('removes the subscription when inactive and on unmount', () => {
  const { rerender, unmount } = renderHook((active) => useHardwareBack(active, vi.fn()), { initialProps: true });
  rerender(false);
  expect(remove).toHaveBeenCalledOnce();
  rerender(true);
  unmount();
  expect(remove).toHaveBeenCalledTimes(2);
});

it.each(['ios', 'web'] as const)('does not subscribe on %s', (os) => {
  Platform.OS = os;
  renderHook(() => useHardwareBack(true, vi.fn()));
  expect(BackHandler.addEventListener).not.toHaveBeenCalled();
});
