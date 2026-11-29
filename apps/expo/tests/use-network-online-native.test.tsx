// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useNetworkOnline } from '../lib/use-network-online.native';

let listener: (state: { isConnected: boolean | null }) => void;
const unsubscribe = vi.fn();
const configure = vi.hoisted(() => vi.fn());

vi.mock('@react-native-community/netinfo', () => ({
  default: {
    configure,
    addEventListener(callback: typeof listener) {
      listener = callback;
      return unsubscribe;
    },
  },
}));

afterEach(() => {
  cleanup();
  unsubscribe.mockClear();
});

describe('useNetworkOnline on native', () => {
  it('N1 starts online before NetInfo reports', () => {
    const { result } = renderHook(useNetworkOnline);
    expect(result.current).toBe(true);
  });

  it('N2 follows isConnected false then true', () => {
    const { result } = renderHook(useNetworkOnline);
    act(() => listener({ isConnected: false }));
    expect(result.current).toBe(false);
    act(() => listener({ isConnected: true }));
    expect(result.current).toBe(true);
  });

  it('N3 treats an unknown connection as online', () => {
    const { result } = renderHook(useNetworkOnline);
    act(() => listener({ isConnected: false }));
    expect(result.current).toBe(false);
    act(() => listener({ isConnected: null }));
    expect(result.current).toBe(true);
  });

  it('N4 unsubscribes on unmount', () => {
    const { unmount } = renderHook(useNetworkOnline);
    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("N5 turns NetInfo's internet probe off", () => {
    expect(configure).toHaveBeenCalledTimes(1);
    expect(configure.mock.calls[0][0].reachabilityShouldRun()).toBe(false);
  });
});
