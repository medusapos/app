// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { Platform } from 'react-native';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chordLabel, runShortcut, SHORTCUTS, shortcutFor, stepSale, useAvailableShortcuts, useShortcut, useShortcutKeys } from './shortcuts';

const press = (over: Partial<Parameters<typeof shortcutFor>[0]>) => shortcutFor({
  code: '', key: '', altKey: false, ctrlKey: false, metaKey: false, editable: false, ...over,
});
const fire = (init: KeyboardEventInit) => {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => { document.body.dispatchEvent(event); });
  return event;
};

afterEach(() => { cleanup(); document.body.innerHTML = ''; vi.useRealTimers(); });

describe('shortcutFor', () => {
  it('maps each chord to its id', () => {
    expect(SHORTCUTS.map(({ code }) => press({ code, altKey: true }))).toEqual(['search.focus', 'checkout.open', 'sale.new',
      'cart.previous', 'cart.next', 'discount.open', 'sale.void', 'orders.open', 'help.open']);
  });
  it('maps Alt+ArrowLeft and Alt+ArrowRight outside a field to previous and next sale', () => {
    expect(press({ code: 'ArrowLeft', key: 'ArrowLeft', altKey: true })).toBe('cart.previous');
    expect(press({ code: 'ArrowRight', key: 'ArrowRight', altKey: true })).toBe('cart.next');
  });
  it('leaves Alt+ArrowLeft and Alt+ArrowRight to the editable field', () => {
    for (const code of ['ArrowLeft', 'ArrowRight']) expect(press({ code, key: code, altKey: true, editable: true })).toBeNull();
  });
  it('maps Alt+D and Alt+V outside a field to discount and void', () => {
    expect(press({ code: 'KeyD', altKey: true })).toBe('discount.open');
    expect(press({ code: 'KeyV', altKey: true })).toBe('sale.void');
  });
  it('maps Ctrl+Alt and Meta+Alt to null', () => {
    expect(press({ code: 'KeyP', altKey: true, ctrlKey: true })).toBeNull();
    expect(press({ code: 'KeyP', altKey: true, metaKey: true })).toBeNull();
    expect(press({ code: 'KeyP' })).toBeNull();
  });
  it('maps ? while editable to null', () => {
    expect(press({ code: 'Slash', key: '?', editable: true })).toBeNull();
  });
  it('maps ? while not editable to help.open', () => {
    expect(press({ code: 'Slash', key: '?' })).toBe('help.open');
    expect(press({ code: 'Slash', key: '?', ctrlKey: true })).toBeNull();
  });
  it('maps Alt+F while editable to search.focus', () => {
    expect(press({ code: 'KeyF', key: 'f', altKey: true, editable: true })).toBe('search.focus');
  });
  it('still matches a key of ƒ with code KeyF', () => {
    expect(press({ code: 'KeyF', key: 'ƒ', altKey: true })).toBe('search.focus');
  });
  it.each([['KeyN', 'Dead'], ['KeyN', 'ñ'], ['KeyN', 'ń'], ['KeyD', '\u1e0b'], ['KeyO', 'ó'], ['KeyO', 'ø']])(
    'in a text field, a Mac Option chord that types a letter or is a dead key is left to the field: %s %s', (code, key) => {
      expect(press({ code, key, altKey: true, editable: true })).toBeNull();
    });
  it.each([['KeyP', 'π', 'checkout.open'], ['KeyD', '∂', 'discount.open'], ['KeyV', '√', 'sale.void']])(
    'in a text field, a Mac Option chord that types a symbol maps: %s %s', (code, key, id) => {
      expect(press({ code, key, altKey: true, editable: true })).toBe(id);
    });
  it('in a text field, Alt+F and Alt+/ still map whatever they type', () => {
    expect(press({ code: 'KeyF', key: 'ƒ', altKey: true, editable: true })).toBe('search.focus');
    expect(press({ code: 'Slash', key: '÷', altKey: true, editable: true })).toBe('help.open');
  });
  it('in a text field, an Alt chord that types nothing still maps (Windows, Linux)', () => {
    expect(press({ code: 'KeyN', key: 'n', altKey: true, editable: true })).toBe('sale.new');
    expect(press({ code: 'KeyP', key: 'P', altKey: true, editable: true })).toBe('checkout.open');
  });
  it('outside a text field, Option chords map by code', () => {
    expect(press({ code: 'KeyN', key: 'Dead', altKey: true })).toBe('sale.new');
  });
});

describe('chordLabel', () => {
  it('shows ⌥ on a Mac and Alt elsewhere', () => {
    expect(chordLabel('search.focus', true)).toEqual(['⌥', 'F']);
    expect(chordLabel('search.focus', false)).toEqual(['Alt', 'F']);
    expect(chordLabel('help.open', false)).toEqual(['Alt', '/']);
    expect(chordLabel('orders.open', true)).toEqual(['⌥', 'O']);
  });
  it('shows arrow caps with Option on Mac and Alt elsewhere', () => {
    expect(chordLabel('cart.previous', true)).toEqual(['⌥', '←']);
    expect(chordLabel('cart.next', false)).toEqual(['Alt', '→']);
  });
});

describe('stepSale', () => {
  const ids = ['a', 'b', 'c'];
  it('returns null with no sales or only the current sale', () => {
    for (const step of [-1, 1] as const) {
      expect(stepSale([], 'a', step)).toBeNull();
      expect(stepSale(['a'], 'a', step)).toBeNull();
    }
  });
  it('steps both ways from the middle', () => {
    expect(stepSale(ids, 'b', -1)).toBe('a');
    expect(stepSale(ids, 'b', 1)).toBe('c');
  });
  it('wraps at both ends', () => {
    expect(stepSale(ids, 'a', -1)).toBe('c');
    expect(stepSale(ids, 'c', 1)).toBe('a');
  });
  it('steps to the first or last sale from a blank cart', () => {
    expect(stepSale(ids, 'blank', 1)).toBe('a');
    expect(stepSale(ids, 'blank', -1)).toBe('c');
  });
});

describe('the registry', () => {
  it('runShortcut is false with no handler and true with one', () => {
    expect(runShortcut('sale.new')).toBe(false);
    const run = vi.fn();
    renderHook(() => useShortcut('sale.new', run));
    expect(runShortcut('sale.new')).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('an unmounted useShortcut unregisters', () => {
    const { unmount } = renderHook(() => useShortcut('orders.open', () => {}));
    const available = renderHook(() => useAvailableShortcuts());
    expect(available.result.current.has('orders.open')).toBe(true);
    unmount();
    expect(available.result.current.has('orders.open')).toBe(false);
    expect(runShortcut('orders.open')).toBe(false);
  });
  it('null makes the id unavailable, and the latest run is the one that runs', () => {
    const first = vi.fn(), second = vi.fn();
    const hook = renderHook(({ run }: { run: (() => void) | null }) => useShortcut('checkout.open', run), { initialProps: { run: null } as { run: (() => void) | null } });
    const available = renderHook(() => useAvailableShortcuts());
    expect(available.result.current.has('checkout.open')).toBe(false);
    expect(runShortcut('checkout.open')).toBe(false);
    hook.rerender({ run: first });
    expect(available.result.current.has('checkout.open')).toBe(true);
    hook.rerender({ run: second });
    runShortcut('checkout.open');
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    hook.rerender({ run: null });
    expect(available.result.current.has('checkout.open')).toBe(false);
  });
});

describe('useShortcutKeys on web', () => {
  const keys = (helpOpen = false) => {
    const onHelp = vi.fn(), closeHelp = vi.fn(), checkout = vi.fn();
    renderHook(() => { useShortcut('checkout.open', checkout); useShortcutKeys(true, onHelp, helpOpen, closeHelp); });
    return { onHelp, closeHelp, checkout };
  };

  it('Alt+P runs checkout, and with an open [role="alertdialog"] does not', () => {
    const { checkout, onHelp } = keys();
    fire({ code: 'KeyP', key: 'π', altKey: true });
    expect(checkout).toHaveBeenCalledTimes(1);
    document.body.innerHTML = '<div role="alertdialog"></div>';
    fire({ code: 'KeyP', key: 'π', altKey: true });
    fire({ code: 'Slash', key: '?' });
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(onHelp).not.toHaveBeenCalled();
  });

  it('an open dialog lets through only the help chord', () => {
    const { checkout, onHelp } = keys();
    document.body.innerHTML = '<div role="dialog"></div>';
    fire({ code: 'KeyP', altKey: true });
    expect(checkout).not.toHaveBeenCalled();
    fire({ code: 'Slash', altKey: true });
    expect(onHelp).toHaveBeenCalledTimes(1);
  });

  it('an open dialog blocks cart.previous and prevents Alt+ArrowLeft, but not Alt+P, by default', () => {
    const previous = vi.fn();
    renderHook(() => useShortcut('cart.previous', previous));
    const { checkout } = keys();
    document.body.innerHTML = '<div role="dialog"></div>';
    expect(fire({ code: 'ArrowLeft', key: 'ArrowLeft', altKey: true }).defaultPrevented).toBe(true);
    expect(previous).not.toHaveBeenCalled();
    expect(fire({ code: 'KeyP', altKey: true }).defaultPrevented).toBe(false);
    expect(checkout).not.toHaveBeenCalled();
  });

  it('Alt+ArrowRight runs cart.next without a dialog', () => {
    const next = vi.fn();
    renderHook(() => useShortcut('cart.next', next));
    keys();
    expect(fire({ code: 'ArrowRight', key: 'ArrowRight', altKey: true }).defaultPrevented).toBe(true);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('a held Alt+ArrowRight (repeat) runs nothing but is still prevented', () => {
    const next = vi.fn();
    renderHook(() => useShortcut('cart.next', next));
    keys();
    expect(fire({ code: 'ArrowRight', key: 'ArrowRight', altKey: true, repeat: true }).defaultPrevented).toBe(true);
    expect(next).not.toHaveBeenCalled();
  });

  it('a held Alt+KeyN (repeat) still runs sale.new', () => {
    const newSale = vi.fn();
    renderHook(() => useShortcut('sale.new', newSale));
    keys();
    fire({ code: 'KeyN', key: 'n', altKey: true, repeat: true });
    expect(newSale).toHaveBeenCalledTimes(1);
  });

  // As TallyUI's Dialog renders the sheet: its scrim holding the aria-modal overlay, then the content.
  const sheetHtml = '<div><div aria-modal="true"></div></div><div role="dialog" data-testid="shortcuts-sheet"></div>';

  it('with the sheet open and no other dialog, a chord still closes it and runs', () => {
    vi.useFakeTimers();
    document.body.innerHTML = sheetHtml;
    const { checkout, closeHelp } = keys(true);
    fire({ code: 'KeyP', altKey: true });
    expect(closeHelp).toHaveBeenCalledTimes(1);
    expect(checkout).not.toHaveBeenCalled();
    act(() => { vi.runAllTimers(); });
    expect(checkout).toHaveBeenCalledTimes(1);
    fire({ code: 'Slash', altKey: true });
    expect(closeHelp).toHaveBeenCalledTimes(2);
  });

  it('with the sheet open over another dialog, a chord closes the sheet and runs nothing', () => {
    vi.useFakeTimers();
    document.body.innerHTML = `<div role="dialog" data-testid="new-customer"></div>${sheetHtml}`;
    const newSale = vi.fn();
    renderHook(() => useShortcut('sale.new', newSale));
    const { closeHelp } = keys(true);
    fire({ code: 'KeyN', key: 'n', altKey: true });
    expect(closeHelp).toHaveBeenCalledTimes(1);
    act(() => { vi.runAllTimers(); });
    expect(newSale).not.toHaveBeenCalled();
  });

  it('? opens the help, but not from inside a text field; a chord in a field that stops the key still runs', () => {
    const { onHelp, checkout } = keys();
    const input = document.createElement('input');
    // As react-native-web's TextInput does.
    input.addEventListener('keydown', (event) => event.stopPropagation());
    document.body.appendChild(input);
    input.focus();
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: '?', code: 'Slash', bubbles: true })); });
    expect(onHelp).not.toHaveBeenCalled();
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', code: 'KeyP', altKey: true, bubbles: true })); });
    expect(checkout).toHaveBeenCalledTimes(1);
    input.blur();
    fire({ key: '?', code: 'Slash' });
    expect(onHelp).toHaveBeenCalledTimes(1);
  });

  it('in a focused field, ⌥P runs checkout and types no π; ⌥N is left to type ñ', () => {
    const newSale = vi.fn();
    renderHook(() => useShortcut('sale.new', newSale));
    const { checkout } = keys();
    const input = document.body.appendChild(document.createElement('input'));
    input.focus();
    const type = (init: KeyboardEventInit) => {
      const event = new KeyboardEvent('keydown', { altKey: true, bubbles: true, cancelable: true, ...init });
      act(() => { input.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    expect(type({ code: 'KeyP', key: 'π' })).toBe(true);
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(type({ code: 'KeyN', key: 'ñ' })).toBe(false);
    expect(newSale).not.toHaveBeenCalled();
  });

  it('a keydown already claimed by a document capture listener (the wedge scanner) does not run', () => {
    const { checkout } = keys();
    const claim = (event: KeyboardEvent) => event.preventDefault();
    document.addEventListener('keydown', claim, true);
    try {
      fire({ code: 'KeyP', key: 'π', altKey: true });
      expect(checkout).not.toHaveBeenCalled();
    } finally { document.removeEventListener('keydown', claim, true); }
    fire({ code: 'KeyP', key: 'π', altKey: true });
    expect(checkout).toHaveBeenCalledTimes(1);
  });

  it('native adds no listener', () => {
    const original = Platform.OS;
    Platform.OS = 'ios';
    const add = vi.spyOn(document.body, 'addEventListener');
    try {
      keys();
      expect(add.mock.calls.filter(([type]) => type === 'keydown')).toEqual([]);
    } finally { Platform.OS = original; add.mockRestore(); }
  });
});
