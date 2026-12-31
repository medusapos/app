// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeSyntheticEvent, TextInputKeyPressEventData } from 'react-native';
import { wedgeRule } from '@tallyui/pos';
import { DEFAULT_SCANNER_SETTINGS, loadScannerSettings, saveScannerSettings, type ScannerSettings } from './scanner-settings';
import { createKeyClock, stripScanAffixes, useWedgeScan, useWedgeScanField } from './use-wedge-scan';

function keydown(key: string, target: EventTarget = document.body, init?: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

// Dispatches one keydown per char, `gapMs` apart, starting at `startAt`; returns the time after the last one.
function type(chars: string[], gapMs: number, startAt: number, target?: EventTarget): number {
  vi.setSystemTime(startAt);
  chars.forEach((key, index) => { if (index) vi.advanceTimersByTime(gapMs); keydown(key, target); });
  return Date.now() + gapMs;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('wedge scan key timing', () => {
  const settings = { ...DEFAULT_SCANNER_SETTINGS, prefix: '#', suffix: '!' };
  const barcode = '2000000000011';
  const burst = (mode: 'late handler' | 'real gap', send: (event: KeyboardEvent) => void) => {
    let timeStamp = performance.now();
    Array.from(`#${barcode}!`).forEach((key, index) => {
      if (index) timeStamp += mode === 'real gap' && index === 7 ? 40 : 10;
      vi.advanceTimersByTime(Math.max(0, timeStamp - performance.now()));
      if (mode === 'late handler' && index === 7) vi.advanceTimersByTime(40);
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      Object.defineProperty(event, 'timeStamp', { value: timeStamp });
      send(event);
    });
  };
  const dispatch = (event: KeyboardEvent) => document.body.dispatchEvent(event);

  it('G1: the listener delivers the full code when a handler runs late', () => {
    const onScan = vi.fn();
    renderHook(() => useWedgeScan(true, settings, onScan));
    burst('late handler', dispatch);
    vi.advanceTimersByTime(150);
    expect(onScan).toHaveBeenCalledExactlyOnceWith(barcode);
  });

  it('G2: the listener does not deliver the tail after a real hiccup', () => {
    const onScan = vi.fn();
    renderHook(() => useWedgeScan(true, settings, onScan));
    burst('real gap', dispatch);
    vi.advanceTimersByTime(150);
    expect(onScan).not.toHaveBeenCalled();
  });

  it.each([
    ['G3', 'real gap'], ['G4', 'late handler'],
  ] as const)('%s: the field judges a %s by nativeEvent.timeStamp', (_, mode) => {
    const onScan = vi.fn();
    const { result } = renderHook(() => useWedgeScanField(settings, onScan));
    const press = (nativeEvent: TextInputKeyPressEventData) => result.current({ nativeEvent } as NativeSyntheticEvent<TextInputKeyPressEventData>);
    burst(mode, press);
    press(new KeyboardEvent('keydown', { key: 'Enter' }));
    if (mode === 'real gap') expect(onScan).not.toHaveBeenCalled();
    else expect(onScan).toHaveBeenCalledExactlyOnceWith(barcode);
  });

  it('G5: the listener delivers a clean scan after 150 ms of quiet following a hiccup', () => {
    const onScan = vi.fn();
    renderHook(() => useWedgeScan(true, settings, onScan));
    burst('real gap', dispatch);
    vi.advanceTimersByTime(150);
    type(Array.from('#12345678!'), 10, Date.now());
    vi.advanceTimersByTime(150);
    expect(onScan).toHaveBeenCalledExactlyOnceWith('12345678');
  });
});

describe('useWedgeScan', () => {
  it('G8: rejects the tail after a 40 ms gap following the first key', () => {
    const onScan = vi.fn();
    renderHook(() => useWedgeScan(true, DEFAULT_SCANNER_SETTINGS, onScan));
    keydown('2');
    vi.advanceTimersByTime(40);
    type(Array.from('000000000011'), 10, Date.now());
    vi.advanceTimersByTime(150);
    expect(onScan).not.toHaveBeenCalled();
  });

  it('G10: delivers a clean scan starting 200 ms after a single key', () => {
    const onScan = vi.fn();
    renderHook(() => useWedgeScan(true, DEFAULT_SCANNER_SETTINGS, onScan));
    keydown('a');
    vi.advanceTimersByTime(200);
    type(Array.from('2000000000011'), 10, Date.now());
    vi.advanceTimersByTime(150);
    expect(onScan).toHaveBeenCalledExactlyOnceWith('2000000000011');
  });

  it.each([
    ['#E2E-2!', 'E2E-2'],
    ['E2E-2', 'E2E-2'],
    ['A#B', 'A#B'],
  ])('W7: strips only configured edge keys from %s', (raw, code) => {
    const onScan = vi.fn();
    renderHook(() => useWedgeScan(true, { ...DEFAULT_SCANNER_SETTINGS, prefix: '#', suffix: '!' }, onScan));
    type(Array.from(raw), 10, 1_000);
    keydown('Enter');
    vi.advanceTimersByTime(150);
    expect(onScan).toHaveBeenCalledExactlyOnceWith(code);
  });

  it('checks minChars after stripping but still prevents a latched Enter', () => {
    const onScan = vi.fn();
    renderHook(() => useWedgeScan(true, { ...DEFAULT_SCANNER_SETTINGS, prefix: '#', suffix: '!', minChars: 3 }, onScan));
    type(Array.from('#AB!'), 10, 1_000);
    expect(keydown('Enter').defaultPrevented).toBe(true);
    vi.advanceTimersByTime(150);
    expect(onScan).not.toHaveBeenCalled();
  });

  it('W8: uses the new threshold for the next burst and latest affixes at settle', () => {
    const onScan = vi.fn();
    const { rerender } = renderHook(({ settings }) => useWedgeScan(true, settings, onScan), {
      initialProps: { settings: DEFAULT_SCANNER_SETTINGS },
    });
    type(Array.from('slow'), 80, 1_000);
    vi.advanceTimersByTime(150);
    expect(onScan).not.toHaveBeenCalled();
    rerender({ settings: { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 100 } });
    type(Array.from('#ABC!'), 80, 2_000);
    rerender({ settings: { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 100, prefix: '#', suffix: '!' } });
    keydown('Enter');
    vi.advanceTimersByTime(150);
    expect(onScan).toHaveBeenCalledExactlyOnceWith('ABC');
  });

  it('W1: prevents a latched Enter and delivers its scan only once', () => {
    const onScan = vi.fn();
    renderHook(() => useWedgeScan(true, DEFAULT_SCANNER_SETTINGS, onScan));
    const t = type(['E', '2', 'E', '-', '2'], 10, 1_000);
    vi.setSystemTime(t);
    expect(keydown('Enter').defaultPrevented).toBe(true);
    vi.advanceTimersByTime(300);
    expect(onScan).toHaveBeenCalledExactlyOnceWith('E2E-2');
  });

  it('W3: neither prevents nor scans slow keys', () => {
    const onScan = vi.fn();
    renderHook(() => useWedgeScan(true, DEFAULT_SCANNER_SETTINGS, onScan));
    for (const key of ['A', 'B', 'C', 'D', 'Enter']) {
      expect(keydown(key).defaultPrevented).toBe(false);
      vi.advanceTimersByTime(150);
    }
    expect(onScan).not.toHaveBeenCalled();
  });

  it('takes avgKeyMs from settings: a 50 ms average does not fire at avgKeyMs 30', () => {
    const onScan = vi.fn();
    const settings: ScannerSettings = { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 30, minChars: 3 };
    renderHook(() => useWedgeScan(true, settings, onScan));
    const t = type(['A', 'B', 'C', 'D'], 50, 1_000);
    vi.setSystemTime(t);
    keydown('Enter');
    vi.advanceTimersByTime(150);
    expect(onScan).not.toHaveBeenCalled();
  });

  it('takes minChars from settings: 3 characters do not fire at minChars 6', () => {
    const onScan = vi.fn();
    const settings: ScannerSettings = { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 100, minChars: 6 };
    renderHook(() => useWedgeScan(true, settings, onScan));
    const t = type(['A', 'B', 'C'], 5, 1_000);
    vi.setSystemTime(t);
    keydown('Enter');
    vi.advanceTimersByTime(150);
    expect(onScan).not.toHaveBeenCalled();
  });

  it('W5: ignores keys targeting an editable element', () => {
    const onScan = vi.fn();
    renderHook(() => useWedgeScan(true, DEFAULT_SCANNER_SETTINGS, onScan));
    const input = document.createElement('input');
    document.body.appendChild(input);
    const t = type(['E', '2', 'E'], 5, 1_000, input);
    vi.setSystemTime(t);
    keydown('Enter', input);
    vi.advanceTimersByTime(150);
    expect(onScan).not.toHaveBeenCalled();
    input.remove();
  });

  it('W4: does not fire with fewer than 3 characters', () => {
    const onScan = vi.fn();
    renderHook(() => useWedgeScan(true, DEFAULT_SCANNER_SETTINGS, onScan));
    const t = type(['A', 'B'], 5, 1_000);
    vi.setSystemTime(t);
    keydown('Enter');
    vi.advanceTimersByTime(150);
    expect(onScan).not.toHaveBeenCalled();
  });

  it('W2: delivers without Enter only after 150 ms of quiet', () => {
    const onScan = vi.fn();
    renderHook(() => useWedgeScan(true, DEFAULT_SCANNER_SETTINGS, onScan));
    type(Array.from('E2E-2'), 10, 1_000);
    vi.advanceTimersByTime(149);
    expect(onScan).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onScan).toHaveBeenCalledExactlyOnceWith('E2E-2');
  });

  it('ends the burst on a slow gap and lets C and Tab reach the target', () => {
    const onScan = vi.fn(), targetKey = vi.fn();
    renderHook(() => useWedgeScan(true, DEFAULT_SCANNER_SETTINGS, onScan));
    type(['A', 'B'], 10, 1_000);
    vi.advanceTimersByTime(100);
    document.body.addEventListener('keydown', targetKey);
    try {
      for (const key of ['C', 'Tab']) expect(keydown(key).defaultPrevented).toBe(false);
      expect(targetKey.mock.calls.map(([event]) => event.key)).toEqual(['C', 'Tab']);
      vi.advanceTimersByTime(150);
      expect(onScan).not.toHaveBeenCalled();
    } finally { document.body.removeEventListener('keydown', targetKey); }
  });

  it('R1: does not scan hello typed with one rollover gap', () => {
    const onScan = vi.fn();
    renderHook(() => useWedgeScan(true, DEFAULT_SCANNER_SETTINGS, onScan));
    [0, 110, 15, 100, 100].forEach((gap, index) => {
      vi.advanceTimersByTime(gap);
      keydown('hello'[index]);
    });
    vi.advanceTimersByTime(150);
    expect(onScan).not.toHaveBeenCalled();
  });

  it('R3: delivers the whole uneven scanner burst after settle', () => {
    const onScan = vi.fn();
    renderHook(() => useWedgeScan(true, DEFAULT_SCANNER_SETTINGS, onScan));
    [0, 5, 12, 8, 15, 6, 10, 9].forEach((gap, index) => {
      vi.advanceTimersByTime(gap);
      keydown('12345678'[index]);
    });
    vi.advanceTimersByTime(149);
    expect(onScan).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onScan).toHaveBeenCalledExactlyOnceWith('12345678');
  });

  it('R4: drops a rollover pair below minChars on Enter', () => {
    const onScan = vi.fn();
    renderHook(() => useWedgeScan(true, DEFAULT_SCANNER_SETTINGS, onScan));
    type(['a', 'b', 'Enter'], 15, 1_000);
    vi.advanceTimersByTime(150);
    expect(onScan).not.toHaveBeenCalled();
  });

  it.each([24, 60])('R5: judges the same jittery scan at a store threshold of %i ms', threshold => {
    const onScan = vi.fn(), store = `https://jitter-${threshold}.test`;
    if (threshold === 60) saveScannerSettings(sessionStorage, store, { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 60 });
    renderHook(() => useWedgeScan(true, loadScannerSettings(sessionStorage, store), onScan));
    [0, 20, 55, 30, 45].forEach((gap, index) => {
      vi.advanceTimersByTime(gap);
      keydown('12345'[index]);
    });
    vi.advanceTimersByTime(150);
    if (threshold === 60) expect(onScan).toHaveBeenCalledExactlyOnceWith('12345');
    else expect(onScan).not.toHaveBeenCalled();
  });

  it('R6: includes an AltGraph character reported with Ctrl and Alt', () => {
    const onScan = vi.fn();
    renderHook(() => useWedgeScan(true, DEFAULT_SCANNER_SETTINGS, onScan));
    keydown('A');
    vi.advanceTimersByTime(10);
    keydown('@', document.body, { ctrlKey: true, altKey: true, modifierAltGraph: true });
    vi.advanceTimersByTime(10);
    keydown('B');
    vi.advanceTimersByTime(150);
    expect(onScan).toHaveBeenCalledExactlyOnceWith('A@B');
  });

  it.each(['ctrlKey', 'metaKey', 'altKey', 'repeat'])('W6: skips %s before detection', flag => {
    const onScan = vi.fn();
    renderHook(() => useWedgeScan(true, DEFAULT_SCANNER_SETTINGS, onScan));
    for (const key of ['A', 'B', 'C', 'Enter']) {
      expect(keydown(key, document.body, { [flag]: true }).defaultPrevented).toBe(false);
      vi.advanceTimersByTime(10);
    }
    vi.advanceTimersByTime(150);
    expect(onScan).not.toHaveBeenCalled();
  });

  it('resets the buffer after the previous burst settles', () => {
    const onScan = vi.fn();
    renderHook(() => useWedgeScan(true, DEFAULT_SCANNER_SETTINGS, onScan));
    const stale = type(['X', 'X'], 5, 1_000);
    vi.advanceTimersByTime(600);
    const t = type(['E', '2', 'E'], 5, stale + 600);
    vi.setSystemTime(t);
    keydown('Enter');
    vi.advanceTimersByTime(150);
    expect(onScan).toHaveBeenCalledWith('E2E');
  });

  it.each(['inactive', 'unmount'])('W9: removes the listener and cancels pending delivery on %s', teardown => {
    const onScan = vi.fn();
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    const { rerender, unmount } = renderHook(({ active }) => useWedgeScan(active, DEFAULT_SCANNER_SETTINGS, onScan), { initialProps: { active: true } });
    type(Array.from('ABC'), 5, 500);
    if (teardown === 'unmount') unmount(); else rerender({ active: false });
    expect(removeSpy).toHaveBeenCalledWith('keydown', expect.any(Function), true);
    const t = type(['E', '2', 'E'], 5, 1_000);
    vi.setSystemTime(t);
    keydown('Enter');
    vi.advanceTimersByTime(150);
    expect(onScan).not.toHaveBeenCalled();
    removeSpy.mockRestore();
  });

  it.each([['W10', 24], ['W11', 100]] as const)('%s: judges 50 ms typing at the loaded threshold %i', (_, threshold) => {
    const onScan = vi.fn(), store = `https://store-${threshold}.test`;
    expect(DEFAULT_SCANNER_SETTINGS.avgKeyMs).toBe(24);
    if (threshold === 100) saveScannerSettings(sessionStorage, store, { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 100 });
    const settings = loadScannerSettings(sessionStorage, store);
    expect(settings.avgKeyMs).toBe(threshold);
    renderHook(() => useWedgeScan(true, settings, onScan));
    type(Array.from('abcd'), 50, 1_000);
    vi.advanceTimersByTime(150);
    if (threshold === 100) expect(onScan).toHaveBeenCalledExactlyOnceWith('abcd');
    else expect(onScan).not.toHaveBeenCalled();
  });

  it('W12: lets a stored 300 ms threshold extend the settle', () => {
    const onScan = vi.fn(), store = 'https://store-300.test';
    saveScannerSettings(sessionStorage, store, { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 300 });
    renderHook(() => useWedgeScan(true, loadScannerSettings(sessionStorage, store), onScan));
    type(Array.from('ABC'), 10, 1_000);
    vi.advanceTimersByTime(200);
    expect(onScan).not.toHaveBeenCalled();
    vi.advanceTimersByTime(250);
    expect(onScan).toHaveBeenCalledExactlyOnceWith('ABC');
  });
});

describe('useWedgeScan on window, with the TallyUI wedge rule', () => {
  const settings: ScannerSettings = { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 40, minChars: 4 };
  const rule = { threshold: 40, gapRule: 'every', minChars: 4 };
  const mount = (active = true) => {
    const onScan = vi.fn();
    const hook = renderHook((props: { active: boolean; settings: ScannerSettings }) => useWedgeScan(props.active, props.settings, onScan),
      { initialProps: { active, settings } });
    return { onScan, ...hook };
  };
  const scan = (target?: EventTarget) => {
    type([...Array.from('E2E-2'), 'Enter'], 10, 1_000, target);
    vi.advanceTimersByTime(150);
  };

  it('spec W1: takes the Enter of a scan before a focused row that stops its own Enter', () => {
    const row = document.createElement('div'), rowKeys = vi.fn();
    row.tabIndex = 0;
    row.addEventListener('keydown', event => { rowKeys(event.key); if (event.key === 'Enter') event.stopPropagation(); });
    document.body.appendChild(row);
    try {
      row.focus();
      const { onScan } = mount();
      scan(row);
      expect(onScan).toHaveBeenCalledExactlyOnceWith('E2E-2');
      expect(rowKeys).toHaveBeenCalledWith('E');
      expect(rowKeys).not.toHaveBeenCalledWith('Enter');
    } finally { row.remove(); }
  });

  it('spec W2: hears a scan that an earlier capture listener on document stops', () => {
    const stop = vi.fn((event: Event) => event.stopImmediatePropagation());
    document.addEventListener('keydown', stop, true);
    try {
      const { onScan } = mount();
      scan();
      expect(stop).toHaveBeenCalled();
      expect(onScan).toHaveBeenCalledExactlyOnceWith('E2E-2');
    } finally { document.removeEventListener('keydown', stop, true); }
  });

  it('without a short-code callback a short code says nothing and starts no wait', () => {
    const onScan = vi.fn(), onTooShort = vi.fn();
    const { rerender } = renderHook((props: { warn?: (code: string) => void }) => useWedgeScan(true, settings, onScan, props.warn), { initialProps: {} });
    type(['1', '2', 'Enter'], 10, Date.now());
    vi.advanceTimersByTime(150);
    rerender({ warn: onTooShort });
    type(['3', '4', 'Enter'], 10, Date.now());
    vi.advanceTimersByTime(150);
    expect(onTooShort).toHaveBeenCalledExactlyOnceWith('34');
    expect(onScan).not.toHaveBeenCalled();
  });

  it('spec W3: states its settings as the wedge rule', () => {
    mount();
    expect(wedgeRule()).toEqual(rule);
  });

  it('spec W4: keeps the rule while inactive, without reporting a scan', () => {
    const { onScan, rerender } = mount(false);
    expect(wedgeRule()).toEqual(rule);
    scan();
    expect(onScan).not.toHaveBeenCalled();
    rerender({ active: true, settings });
    rerender({ active: false, settings });
    expect(wedgeRule()).toEqual(rule);
  });

  it('spec W5: a changed minChars counts at once', () => {
    const { rerender } = mount();
    rerender({ active: true, settings: { ...settings, minChars: 6 } });
    expect(wedgeRule()).toEqual({ ...rule, minChars: 6 });
  });

  it('spec W6: leaves the TallyUI defaults after unmount', () => {
    const { unmount } = mount();
    expect(wedgeRule()).toEqual(rule);
    unmount();
    expect(wedgeRule()).toEqual({ threshold: 24, gapRule: undefined, minChars: 8 });
  });
});

// Firefox on Windows rounds a key's own time down to a step of about 17 ms.
describe('key times in steps of 17 ms', () => {
  const CODE = '2000000000011', STEP = 17;
  // Sends one key per char, made `gaps(index)` after the one before and handled `late(index)` after it was made.
  const send = (code: string, { gaps, step = 1, late = () => 0 }: { gaps: (index: number) => number; step?: number; late?: (index: number) => number },
    dispatch: (event: KeyboardEvent) => void = event => { document.body.dispatchEvent(event); }) => {
    let made = Math.ceil(performance.now() / STEP) * STEP + 10; // starts inside a step, so one gap reads 34 ms
    Array.from(code).forEach((key, index) => {
      if (index) made += gaps(index);
      vi.advanceTimersByTime(Math.max(0, made + late(index) - performance.now()));
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      Object.defineProperty(event, 'timeStamp', { value: Math.floor(made / step) * step });
      dispatch(event);
    });
  };
  const mount = (onTimedScan?: (code: string, startedAtMs: number) => void) => {
    const onScan = vi.fn();
    renderHook(() => useWedgeScan(true, DEFAULT_SCANNER_SETTINGS, onScan, undefined, onTimedScan));
    return onScan;
  };
  const settle = () => vi.advanceTimersByTime(300);
  beforeEach(() => { vi.advanceTimersByTime(2_000); });

  it('C1: the listener hears a scanner that sends a key every 18 ms', () => {
    const onScan = mount();
    send(CODE, { gaps: () => 18, step: STEP });
    settle();
    expect(onScan.mock.calls).toEqual([[CODE]]);
  });

  it('C2: the text field hears it with Enter', () => {
    const onScan = vi.fn();
    const { result } = renderHook(() => useWedgeScanField(DEFAULT_SCANNER_SETTINGS, onScan));
    send(CODE, { gaps: () => 18, step: STEP }, nativeEvent => result.current({ nativeEvent }));
    result.current({ nativeEvent: new KeyboardEvent('keydown', { key: 'Enter' }) });
    expect(onScan.mock.calls).toEqual([[CODE]]);
  });

  it.each([['C4', 120], ['C5', 60]])('%s: keys typed %i ms apart and handled all at once are no scan', (_, gapMs) => {
    const onScan = mount();
    send('12345678', { gaps: () => gapMs, late: index => (7 - index) * gapMs });
    settle();
    expect(onScan).not.toHaveBeenCalled();
  });

  it('C6: hears a scan with exact times handled late and unevenly', () => {
    const onScan = mount();
    send(CODE, { gaps: () => 18, late: index => [0, 45, 3, 60, 20][index % 5] });
    settle();
    expect(onScan.mock.calls).toEqual([[CODE]]);
  });

  it('C7: a real 45 ms hiccup still breaks the scan', () => {
    const onScan = mount();
    send(CODE, { gaps: index => (index === 6 ? 45 : 18), step: STEP });
    settle();
    expect(onScan).not.toHaveBeenCalled();
  });

  it('C8: hears two scans 200 ms apart, each whole', () => {
    const onScan = mount();
    send(CODE + '87654321', { gaps: index => (index === CODE.length ? 200 : 18), step: STEP });
    settle();
    expect(onScan.mock.calls).toEqual([[CODE], ['87654321']]);
  });

  it('gives a key the made time again after 150 ms, whatever the burst before took off', () => {
    const keyClock = createKeyClock(), times: number[] = [];
    send('abcd', { gaps: index => (index === 3 ? 150 : 40), late: index => [80, 40, 0, 0][index] },
      event => { times.push(keyClock(event) - (Date.now() - performance.now()) - event.timeStamp); });
    expect(times.map(Math.round)).toEqual([0, -17, -34, 0]);
  });

  it('C9: tells onTimedScan when the first key was handled', () => {
    const onTimedScan = vi.fn();
    let firstMs = 0;
    mount(onTimedScan);
    send(CODE, { gaps: () => 18, step: STEP }, event => { firstMs ||= Date.now(); document.body.dispatchEvent(event); });
    settle();
    expect(onTimedScan).toHaveBeenCalledExactlyOnceWith(CODE, expect.any(Number));
    const startedAtMs = onTimedScan.mock.calls[0][1];
    expect(startedAtMs).toBeLessThanOrEqual(firstMs);
    expect(startedAtMs).toBeGreaterThanOrEqual(firstMs - 20);
  });
});

describe('stripScanAffixes', () => {
  it.each([
    ['#ABC!', '#', '!', 'ABC'],
    ['ABC', '#', '!', 'ABC'],
    ['A#B!C', '#', '!', 'A#B!C'],
    ['#ABC!', '', '', '#ABC!'],
    ['##ABC!!', '#', '!', '#ABC!'],
    ['📦ABC🔎', '📦', '🔎', 'ABC'],
    ['', '#', '!', ''],
  ])('strips %s with prefix %s and suffix %s to %s', (raw, prefix, suffix, code) => {
    expect(stripScanAffixes(raw, { ...DEFAULT_SCANNER_SETTINGS, prefix, suffix })).toBe(code);
  });
});

describe('useWedgeScanField', () => {
  const settings: ScannerSettings = { ...DEFAULT_SCANNER_SETTINGS, prefix: '#', suffix: '!' };
  const field = (onScan: (code: string) => void) => {
    const { result } = renderHook(() => useWedgeScanField(settings, onScan));
    return (key: string) => result.current({ nativeEvent: { key } } as NativeSyntheticEvent<TextInputKeyPressEventData>);
  };
  // Presses each key `gapMs` apart from `startAt`; returns the time after the last one.
  const press = (keyPress: (key: string) => void, keys: string[], gapMs: number, startAt: number) => {
    let t = startAt;
    for (const key of keys) { vi.setSystemTime(t); keyPress(key); t += gapMs; }
    return t;
  };

  it('F1: calls onScan once with the stripped code for a fast buffer and Enter', () => {
    const onScan = vi.fn();
    const keyPress = field(onScan);
    press(keyPress, [...Array.from('#E2E-2!'), 'Enter'], 10, 1_000);
    expect(onScan).toHaveBeenCalledExactlyOnceWith('E2E-2');
  });

  it('F2: does not call onScan for keys slower than avgKeyMs', () => {
    const onScan = vi.fn();
    const keyPress = field(onScan);
    press(keyPress, [...Array.from('#E2E-2!'), 'Enter'], 200, 1_000);
    expect(onScan).not.toHaveBeenCalled();
  });

  it('breaks a field scan when a later gap exceeds the threshold', () => {
    const onScan = vi.fn(), keyPress = field(onScan);
    press(keyPress, ['A', 'B'], 10, 1_000);
    press(keyPress, ['C', 'Enter'], 10, 1_110);
    expect(onScan).not.toHaveBeenCalled();
  });

  it('R2: does not scan shirt typed with one rollover gap before Enter', () => {
    const onScan = vi.fn(), keyPress = field(onScan);
    [0, 100, 100, 15, 100].forEach((gap, index) => {
      vi.advanceTimersByTime(gap);
      keyPress('shirt'[index]);
    });
    vi.advanceTimersByTime(100);
    keyPress('Enter');
    expect(onScan).not.toHaveBeenCalled();
  });

  it('R3: delivers the whole uneven scanner burst on Enter', () => {
    const onScan = vi.fn(), keyPress = field(onScan);
    [0, 5, 12, 8, 15, 6, 10, 9].forEach((gap, index) => {
      vi.advanceTimersByTime(gap);
      keyPress('12345678'[index]);
    });
    expect(onScan).not.toHaveBeenCalled();
    keyPress('Enter');
    expect(onScan).toHaveBeenCalledExactlyOnceWith('12345678');
  });

  it('R4: drops a field rollover pair below minChars on Enter', () => {
    const onScan = vi.fn();
    press(field(onScan), ['a', 'b', 'Enter'], 15, 1_000);
    expect(onScan).not.toHaveBeenCalled();
  });

  it('ignores Shift between the characters', () => {
    const onScan = vi.fn();
    const keyPress = field(onScan);
    press(keyPress, ['#', 'Shift', 'E', '2', 'Shift', 'E', '-', '2', '!', 'Enter'], 10, 1_000);
    expect(onScan).toHaveBeenCalledExactlyOnceWith('E2E-2');
  });

  it('F3: empties the buffer on Backspace, so an edit never turns into a scan', () => {
    const onScan = vi.fn();
    const keyPress = field(onScan);
    press(keyPress, [...Array.from('shirx'), 'Backspace', 't', 'Enter'], 10, 1_000);
    expect(onScan).not.toHaveBeenCalled();
  });

  it('does not emit a stripped code below minChars (F4)', () => {
    const onScan = vi.fn();
    press(field(onScan), [...Array.from('#AB!'), 'Enter'], 10, 1_000);
    expect(onScan).not.toHaveBeenCalled();
  });

  it('drops earlier slow keys before a fast burst', () => {
    const onScan = vi.fn();
    const keyPress = field(onScan);
    const stale = press(keyPress, ['a', 'b'], 300, 1_000);
    press(keyPress, [...Array.from('E2E-2'), 'Enter'], 10, stale + 600);
    expect(onScan).toHaveBeenCalledExactlyOnceWith('E2E-2');
  });

  it('G6: delivers a clean scan starting 200 ms after a fast pair', () => {
    const onScan = vi.fn(), keyPress = field(onScan);
    press(keyPress, ['a', 'b'], 10, 1_000);
    press(keyPress, [...Array.from('12345678'), 'Enter'], 10, 1_210);
    expect(onScan).toHaveBeenCalledExactlyOnceWith('12345678');
  });

  it('G7: rejects the tail after a 40 ms gap following the first two keys', () => {
    const onScan = vi.fn(), keyPress = field(onScan);
    press(keyPress, ['#', '2'], 10, 1_000);
    press(keyPress, [...Array.from('000000000011!'), 'Enter'], 10, 1_050);
    expect(onScan).not.toHaveBeenCalled();
  });

  it('G9: rejects the tail after a 40 ms gap following the first key', () => {
    const onScan = vi.fn(), keyPress = field(onScan);
    press(keyPress, ['2'], 10, 1_000);
    press(keyPress, [...Array.from('000000000011'), 'Enter'], 10, 1_040);
    expect(onScan).not.toHaveBeenCalled();
  });
});

// In a browser a key's own time has a fraction and lies before its handler's, so no two clocks ever read the same.
describe('useWedgeScan: the rest of a scan broken by a slow key', () => {
  const FIRST = '200000', REST = '000012', CLEAN = '87654321', LATE = 3.4, VERY_LATE = 20.4;
  let made = 0;
  // Keys made 10 ms apart, the first `gapMs` after the key before; the last one's handler can run later than the rest.
  const send = (code: string, gapMs: number, lastLate = LATE) => Array.from(code).forEach((key, index, all) => {
    made += index ? 10 : gapMs;
    vi.advanceTimersByTime(Math.round(made + (index === all.length - 1 ? lastLate : LATE) - performance.now()));
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    Object.defineProperty(event, 'timeStamp', { value: made });
    document.body.dispatchEvent(event);
  });
  const broken = (gapMs: number, rest = REST, lastLate = LATE) => { send(FIRST, gapMs); send(rest, 40, lastLate); };
  const mount = (onTooShort?: (code: string) => void, onTimedScan?: (code: string, startedAtMs: number) => void) => {
    const onScan = vi.fn();
    renderHook(() => useWedgeScan(true, DEFAULT_SCANNER_SETTINGS, onScan, onTooShort, onTimedScan));
    return onScan;
  };
  beforeEach(() => { made = performance.now() + 0.6; });

  it('T1: reports nothing', () => {
    const onScan = mount();
    broken(200);
    vi.advanceTimersByTime(300);
    expect(onScan).not.toHaveBeenCalled();
  });

  it('T2: reports only the clean scan 200 ms later', () => {
    const onScan = mount();
    broken(200);
    send(CLEAN, 200);
    vi.advanceTimersByTime(300);
    expect(onScan.mock.calls).toEqual([[CLEAN]]);
  });

  it('T3: reports a clean scan once when the first key of a broken one ends it', () => {
    const onScan = mount();
    send(CLEAN, 200, VERY_LATE);
    expect(onScan).not.toHaveBeenCalled();
    send(FIRST[0], 160);
    expect(onScan.mock.calls).toEqual([[CLEAN]]);
    send(FIRST.slice(1), 10);
    send(REST, 40);
    vi.advanceTimersByTime(300);
    expect(onScan.mock.calls).toEqual([[CLEAN]]);
  });

  it('T4: reports only the clean scan whose first key ends a broken one', () => {
    const onScan = mount();
    broken(200, REST, VERY_LATE);
    send(CLEAN, 160);
    vi.advanceTimersByTime(300);
    expect(onScan.mock.calls).toEqual([[CLEAN]]);
  });

  it('T5: tells onTimedScan nothing, and the start of the next clean scan by the handler clock', () => {
    const onTimedScan = vi.fn(), onScan = mount(undefined, onTimedScan);
    broken(200);
    vi.advanceTimersByTime(300);
    expect(onTimedScan).not.toHaveBeenCalled();
    send(CLEAN[0], 500);
    const startedAtMs = Date.now();
    send(CLEAN.slice(1), 10);
    vi.advanceTimersByTime(300);
    expect(onTimedScan.mock.calls).toEqual([[CLEAN, startedAtMs]]);
    expect(onScan).not.toHaveBeenCalled();
  });

  it('T5: a rest of 2 digits is not called too short and starts no wait', () => {
    const onTooShort = vi.fn(), onScan = mount(onTooShort);
    broken(31_000, '12'); // past the wait an earlier test may have started
    vi.advanceTimersByTime(300);
    expect(onTooShort).not.toHaveBeenCalled();
    send('34', 500);
    vi.advanceTimersByTime(300);
    expect(onTooShort.mock.calls).toEqual([['34']]);
    expect(onScan).not.toHaveBeenCalled();
  });
});
