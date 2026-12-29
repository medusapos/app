import { describe, expect, it, vi } from 'vitest';
import { ICON_SETS } from '@tallyui/components';
import { chooseIcons, DEFAULT_ICON_CHOICE, ICON_CHOICES, ICON_LABELS, iconSetFor, isIconChoice, loadIconChoice, subscribeIconChoice } from './icon-choice';

function fakeStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
}

describe('icon-choice', () => {
  it('offers the four choices and labels in v2 order', () => {
    expect(ICON_CHOICES).toEqual(['auto', 'tabler', 'hugeicons', 'phosphor']);
    expect(ICON_LABELS).toEqual({ auto: 'Match theme', tabler: 'Tabler 1.5', hugeicons: 'Hugeicons', phosphor: 'Phosphor' });
    for (const choice of ICON_CHOICES) expect(isIconChoice(choice)).toBe(true);
  });

  it('defaults to Match theme for missing, throwing or unknown storage and reads phosphor', () => {
    expect(DEFAULT_ICON_CHOICE).toBe('auto');
    expect(loadIconChoice(fakeStorage())).toBe('auto');
    expect(loadIconChoice(null)).toBe('auto');
    expect(loadIconChoice({ ...fakeStorage(), getItem: () => { throw new Error('denied'); } })).toBe('auto');
    for (const value of ['Tabler', '', 'lucide']) {
      expect(loadIconChoice(fakeStorage({ 'medusapos.icons': value }))).toBe('auto');
      expect(isIconChoice(value)).toBe(false);
    }
    expect(loadIconChoice(fakeStorage({ 'medusapos.icons': 'phosphor' }))).toBe('phosphor');
  });

  it('saves then notifies subscribers once, even if saving throws, and supports unsubscribe', () => {
    const storage = fakeStorage();
    const listener = vi.fn(() => { expect(storage.store.get('medusapos.icons')).toBe('hugeicons'); });
    const unsubscribe = subscribeIconChoice(listener);
    try {
      chooseIcons(storage, 'hugeicons');
      expect(storage.store.size).toBe(1);
      expect(listener).toHaveBeenCalledExactlyOnceWith('hugeicons');
      listener.mockClear();
      expect(() => chooseIcons({ ...storage, setItem: () => { throw new Error('denied'); } }, 'phosphor')).not.toThrow();
      expect(listener).toHaveBeenCalledExactlyOnceWith('phosphor');
    } finally { unsubscribe(); }
    listener.mockClear();
    chooseIcons(storage, 'auto');
    expect(listener).not.toHaveBeenCalled();
  });

  it('says whether the choice was stored', () => {
    const storage = fakeStorage();
    expect(chooseIcons(storage, 'hugeicons')).toBe(true);
    expect(chooseIcons({ ...storage, setItem: () => { throw new Error('denied'); } }, 'phosphor')).toBe(false);
    expect(loadIconChoice(storage)).toBe('hugeicons');
    expect(chooseIcons(null, 'phosphor')).toBe(false);
  });

  it('draws Match theme from Tabler and each family from its own set', () => {
    expect(iconSetFor('auto')).toBe(ICON_SETS.tabler);
    expect(iconSetFor('tabler')).toBe(ICON_SETS.tabler);
    expect(iconSetFor('hugeicons')).toBe(ICON_SETS.hugeicons);
    expect(iconSetFor('phosphor')).toBe(ICON_SETS.phosphor);
  });
});
