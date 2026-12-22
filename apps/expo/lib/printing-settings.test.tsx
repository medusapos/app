// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PRINTING_SETTINGS, loadPrintingSettings, savePrintingSettings, useAutoPrintReceipt, usePrintingSettings,
} from './printing-settings';

function fakeStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
}

const KEY = 'medusapos.printing.https://a.test';

describe('printing-settings storage', () => {
  it('uses the till until a cashier saves a valid value of their own', () => {
    const url = 'https://a.test';
    const till = { autoPrintReceipt: true };
    const text = JSON.stringify(till, null, 2);
    const storage = fakeStorage({ [KEY]: text });
    const write = vi.spyOn(storage, 'setItem');
    expect(loadPrintingSettings(storage, url, 'ada@test')).toEqual(till);
    savePrintingSettings(storage, url, DEFAULT_PRINTING_SETTINGS, ' Ada@Test ');
    expect(write).toHaveBeenCalledExactlyOnceWith(KEY + '|ada@test', JSON.stringify(DEFAULT_PRINTING_SETTINGS));
    expect(loadPrintingSettings(storage, url, 'ada@test')).toEqual(DEFAULT_PRINTING_SETTINGS);
    expect(loadPrintingSettings(storage, url, 'ben@test')).toEqual(till);
    expect(storage.getItem(KEY)).toBe(text);
    for (const broken of ['not json', '{"autoPrintReceipt":"yes"}']) {
      storage.setItem(KEY + '|ada@test', broken);
      expect(loadPrintingSettings(storage, url, 'ada@test')).toEqual(till);
    }
  });

  it.each([
    ['empty storage', {}],
    ['invalid JSON', { [KEY]: 'not json' }],
    ['a non-boolean autoPrintReceipt', { [KEY]: JSON.stringify({ autoPrintReceipt: 'yes' }) }],
  ])('falls back to the defaults on %s', (_name, initial) => {
    expect(loadPrintingSettings(fakeStorage(initial), 'https://a.test')).toEqual({ autoPrintReceipt: false });
  });

  it('round-trips a save, keyed per baseUrl', () => {
    const storage = fakeStorage();
    savePrintingSettings(storage, 'https://a.test', { autoPrintReceipt: true });
    expect(loadPrintingSettings(storage, 'https://a.test')).toEqual({ autoPrintReceipt: true });
    expect(loadPrintingSettings(storage, 'https://b.test')).toEqual(DEFAULT_PRINTING_SETTINGS);
  });
});

describe('usePrintingSettings', () => {
  afterEach(() => { cleanup(); });

  it('updates a second mounted reader on a save', () => {
    const storage = fakeStorage();
    let save!: ReturnType<typeof usePrintingSettings>['save'];
    function Reader({ label }: { label: string }) {
      const printing = usePrintingSettings(storage, 'https://a.test', 'ada@test');
      if (label === 'first') save = printing.save;
      return <span aria-label={label}>{String(printing.settings.autoPrintReceipt)}</span>;
    }
    render(<><Reader label="first" /><Reader label="second" /></>);
    expect(screen.getByLabelText('second').textContent).toBe('false');
    act(() => save({ autoPrintReceipt: true }));
    expect(screen.getByLabelText('second').textContent).toBe('true');
  });

  it('reads the new cashier on the first render after a switch', () => {
    const storage = fakeStorage();
    const url = 'https://a.test';
    savePrintingSettings(storage, url, { autoPrintReceipt: true }, 'ada@test');
    const enabled: boolean[] = [];
    const reader = renderHook((email: string) => {
      enabled.push(usePrintingSettings(storage, url, email).settings.autoPrintReceipt);
    }, { initialProps: 'ada@test' });
    expect(enabled[0]).toBe(true);
    enabled.length = 0;
    reader.rerender('ben@test');
    expect(enabled[0]).toBe(false);
  });
});

describe('useAutoPrintReceipt', () => {
  let next = 0;
  // The record is module-level, so every test uses ids no other test has seen.
  const newId = () => `order_auto_print_${++next}`;
  const print = vi.fn();
  function Probe({ saleId, enabled, after }: { saleId: string | undefined; enabled: boolean; after?: () => void }) {
    useAutoPrintReceipt(saleId, enabled, print, after);
    return null;
  }

  beforeEach(() => { vi.useFakeTimers(); print.mockClear(); });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it('shares the print promise after the delay and calls after without waiting for rejection', async () => {
    const id = newId();
    let fail!: (error: Error) => void;
    const promise = new Promise<void>((_resolve, reject) => { fail = reject; });
    const after = vi.fn();
    const { result, rerender } = renderHook(() => useAutoPrintReceipt(id, true, () => promise, after));
    expect(result.current.pending).toBe(true);
    act(() => vi.advanceTimersByTime(49));
    rerender();
    expect(result.current.pending).toBe(true);
    expect(result.current.job).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(result.current.pending).toBe(false);
    expect(result.current.job).toBe(promise);
    expect(after).toHaveBeenCalledTimes(1);
    await act(async () => { fail(new Error('no dialog')); });
    expect(after).toHaveBeenCalledTimes(1);
  });

  it('is not pending on a remount before the original timeout fires', () => {
    const id = newId();
    renderHook(() => useAutoPrintReceipt(id, true, print)).unmount();
    const { result } = renderHook(() => useAutoPrintReceipt(id, true, print));
    expect(result.current.pending).toBe(false);
    act(() => vi.advanceTimersByTime(50));
    expect(print).toHaveBeenCalledOnce();
  });

  it('returns no promise for a later sale printed with auto-print off, at the same destination', async () => {
    let fail!: (error: Error) => void;
    const promise = new Promise<void>((_resolve, reject) => { fail = reject; });
    const { result, rerender } = renderHook(({ saleId, enabled }) =>
      useAutoPrintReceipt(saleId, enabled, () => promise, undefined, 'system'),
    { initialProps: { saleId: newId(), enabled: true } });
    act(() => vi.advanceTimersByTime(50));
    expect(result.current.job).toBe(promise);
    await act(async () => { fail(new Error('no dialog')); });
    rerender({ saleId: newId(), enabled: false });
    expect(result.current.pending).toBe(false);
    act(() => vi.advanceTimersByTime(50));
    expect(result.current.job).toBeNull();
  });

  it('calls after and shares a rejected job when the print throws at once', async () => {
    const id = newId();
    const throwingPrint = vi.fn(() => { throw new Error('no printer'); });
    const after = vi.fn();
    const { result } = renderHook(() => useAutoPrintReceipt(id, true, throwingPrint, after));
    act(() => vi.advanceTimersByTime(50));
    expect(throwingPrint).toHaveBeenCalledOnce();
    expect(after).toHaveBeenCalledOnce();
    expect(result.current.job).toBeInstanceOf(Promise);
    await expect(result.current.job).rejects.toThrow('no printer');
    act(() => vi.advanceTimersByTime(100));
    expect(throwingPrint).toHaveBeenCalledOnce();
    expect(after).toHaveBeenCalledOnce();
  });

  it('shares a settled job when the print returns nothing', async () => {
    const id = newId();
    const { result } = renderHook(() => useAutoPrintReceipt(id, true, print));
    act(() => vi.advanceTimersByTime(50));
    expect(print).toHaveBeenCalledTimes(1);
    expect(result.current.job).toBeInstanceOf(Promise);
    await expect(result.current.job).resolves.toBeUndefined();
  });

  it('prints once after the settle delay, never again for the same sale', () => {
    const id = newId();
    const view = render(<Probe saleId={id} enabled />);
    act(() => vi.advanceTimersByTime(49));
    expect(print).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(print).toHaveBeenCalledTimes(1);

    view.rerender(<Probe saleId={id} enabled />);
    view.unmount();
    render(<Probe saleId={id} enabled />);
    act(() => vi.advanceTimersByTime(100));
    expect(print).toHaveBeenCalledTimes(1);

    cleanup();
    render(<Probe saleId={newId()} enabled />);
    act(() => vi.advanceTimersByTime(50));
    expect(print).toHaveBeenCalledTimes(2);
  });

  it('prints once under StrictMode', () => {
    render(<StrictMode><Probe saleId={newId()} enabled /></StrictMode>);
    act(() => vi.advanceTimersByTime(50));
    expect(print).toHaveBeenCalledTimes(1);
  });

  it('never prints a sale first seen with the switch off, even after it is turned on', () => {
    const id = newId();
    const view = render(<Probe saleId={id} enabled={false} />);
    act(() => vi.advanceTimersByTime(100));
    view.rerender(<Probe saleId={id} enabled />);
    act(() => vi.advanceTimersByTime(100));
    expect(print).not.toHaveBeenCalled();
  });

  it('never prints without a sale', () => {
    const { result } = renderHook(() => useAutoPrintReceipt(undefined, true, print));
    expect(result.current.pending).toBe(false);
    act(() => vi.advanceTimersByTime(100));
    expect(print).not.toHaveBeenCalled();
  });

  it('calls after once the print has run, once per sale', () => {
    const id = newId();
    const after = vi.fn();
    const view = render(<Probe saleId={id} enabled after={after} />);
    act(() => vi.advanceTimersByTime(49));
    expect(after).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(print).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledTimes(1);
    expect(print.mock.invocationCallOrder[0]).toBeLessThan(after.mock.invocationCallOrder[0]);

    view.rerender(<Probe saleId={id} enabled after={after} />);
    view.unmount();
    render(<Probe saleId={id} enabled after={after} />);
    act(() => vi.advanceTimersByTime(100));
    expect(print).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledTimes(1);
  });

  it('calls after at once and never prints when disabled', () => {
    const after = vi.fn();
    render(<Probe saleId={newId()} enabled={false} after={after} />);
    expect(after).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(100));
    expect(after).toHaveBeenCalledTimes(1);
    expect(print).not.toHaveBeenCalled();
  });

  it('calls after once under StrictMode when disabled', () => {
    const after = vi.fn();
    render(<StrictMode><Probe saleId={newId()} enabled={false} after={after} /></StrictMode>);
    act(() => vi.advanceTimersByTime(100));
    expect(after).toHaveBeenCalledTimes(1);
    expect(print).not.toHaveBeenCalled();
  });

  it('calls the latest after, not the one from the render that first saw the sale', () => {
    const id = newId();
    const first = vi.fn();
    const latest = vi.fn();
    const view = render(<Probe saleId={id} enabled after={first} />);
    view.rerender(<Probe saleId={id} enabled after={latest} />);
    act(() => vi.advanceTimersByTime(50));
    expect(latest).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
  });
});
