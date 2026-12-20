// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import * as web from '../lib/paid-haptic';
import { vibratePaid } from '../lib/paid-haptic.native';
import { usePaidHaptic } from '../lib/use-paid-haptic';

const notificationAsync = vi.hoisted(() => vi.fn<(type: string) => Promise<void>>());
vi.mock('expo-haptics', () => ({ notificationAsync, NotificationFeedbackType: { Success: 'success' } }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  notificationAsync.mockReset();
});

it('T1 requests one native success notification', () => {
  notificationAsync.mockResolvedValue(undefined);
  vibratePaid();
  expect(notificationAsync).toHaveBeenCalledTimes(1);
  expect(notificationAsync).toHaveBeenCalledWith('success');
});

it('T2 swallows rejected notifications and synchronous failures', () => {
  // vi.fn handles a returned promise's rejection itself, so look for our own handler.
  const rejected = Promise.reject(new Error('Rejected'));
  const handled = vi.spyOn(rejected, 'catch');
  notificationAsync.mockReturnValueOnce(rejected);
  expect(vibratePaid).not.toThrow();
  expect(handled).toHaveBeenCalledTimes(1);
  notificationAsync.mockImplementationOnce(() => { throw new Error('Unavailable'); });
  expect(vibratePaid).not.toThrow();
});

it('T3 vibrates only when entering a paid sale or changing to another one', () => {
  const vibrate = vi.spyOn(web, 'vibratePaid');
  const { rerender } = renderHook(usePaidHaptic);
  expect(vibrate).not.toHaveBeenCalled();
  rerender('a');
  expect(vibrate).toHaveBeenCalledTimes(1);
  rerender('a');
  expect(vibrate).toHaveBeenCalledTimes(1);
  rerender('b');
  expect(vibrate).toHaveBeenCalledTimes(2);
  rerender(undefined);
  expect(vibrate).toHaveBeenCalledTimes(2);
  rerender('b');
  expect(vibrate).toHaveBeenCalledTimes(3);
});

it('T4 does nothing on web and does not import expo-haptics', () => {
  expect(web.vibratePaid()).toBeUndefined();
  expect(notificationAsync).not.toHaveBeenCalled();
  expect(readFileSync(resolve(__dirname, '../lib/paid-haptic.ts'), 'utf8')).not.toContain('expo-haptics');
});
