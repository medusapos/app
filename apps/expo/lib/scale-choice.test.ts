import { describe, expect, it, vi } from 'vitest';
import { chooseScale, DEFAULT_SCALE_CHOICE, isScaleChoice, loadScaleChoice, saveScaleChoice, subscribeScaleChoice, SCALE_CHOICES } from './scale-choice';

function fakeStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
}

describe('scale-choice', () => {
  it.each([
    [fakeStorage(), true],
    [null, false],
    [{ ...fakeStorage(), setItem: () => { throw new Error('denied'); } }, false],
  ] as const)('reports the write result and notifies on choice (case %#)', (storage, written) => {
    expect(saveScaleChoice(storage, 'regular')).toBe(written);
    const listener = vi.fn(), unsubscribe = subscribeScaleChoice(listener);
    try {
      expect(chooseScale(storage, 'regular')).toBe(written);
      expect(listener).toHaveBeenCalledExactlyOnceWith('regular');
    } finally { unsubscribe(); }
  });

  it('offers four choices in v2 order and defaults to Auto', () => {
    expect(SCALE_CHOICES).toEqual(['auto', 'compact', 'regular', 'spacious']);
    expect(DEFAULT_SCALE_CHOICE).toBe('auto');
  });

  it('gives Auto for missing, null, throwing or unknown storage', () => {
    expect(loadScaleChoice(fakeStorage())).toBe('auto');
    expect(loadScaleChoice(null)).toBe('auto');
    const throwing = { ...fakeStorage(), getItem: () => { throw new Error('denied'); } };
    expect(loadScaleChoice(throwing)).toBe('auto');
    for (const value of ['Compact', '', 'huge']) {
      expect(loadScaleChoice(fakeStorage({ 'medusapos.scale': value }))).toBe('auto');
      expect(isScaleChoice(value)).toBe(false);
    }
  });

  it('round-trips every choice under medusapos.scale', () => {
    const storage = fakeStorage();
    for (const choice of SCALE_CHOICES) {
      saveScaleChoice(storage, choice);
      expect(storage.store.get('medusapos.scale')).toBe(choice);
      expect(loadScaleChoice(storage)).toBe(choice);
      expect(isScaleChoice(choice)).toBe(true);
      expect(storage.store.size).toBe(1);
    }
  });

  it('a save into a throwing storage does not throw', () => {
    const throwing = { ...fakeStorage(), setItem: () => { throw new Error('denied'); } };
    expect(() => saveScaleChoice(throwing, 'regular')).not.toThrow();
    expect(() => chooseScale(throwing, 'regular')).not.toThrow();
  });

  it('chooseScale saves before notifying once, and stops notifying after unsubscribe', () => {
    const storage = fakeStorage();
    const listener = vi.fn(() => { expect(storage.store.get('medusapos.scale')).toBe('regular'); });
    const unsubscribe = subscribeScaleChoice(listener);
    try {
      chooseScale(storage, 'regular');
      expect(listener).toHaveBeenCalledExactlyOnceWith('regular');
      unsubscribe();
      chooseScale(storage, 'spacious');
      expect(listener).toHaveBeenCalledTimes(1);
    } finally { unsubscribe(); }
  });
});
