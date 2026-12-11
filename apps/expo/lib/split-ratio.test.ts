import { describe, expect, it } from 'vitest';
import { DEFAULT_SPLIT_RATIO, loadSplitRatio, saveSplitRatio } from './split-ratio';

function fakeStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
}

const KEY = 'medusapos.split-ratio.https://a.test';

describe('split-ratio', () => {
  it('defaults the products share to 60%', () => {
    expect(DEFAULT_SPLIT_RATIO).toBe(0.6);
  });

  it('round-trips a saved ratio for its store only', () => {
    const storage = fakeStorage();
    saveSplitRatio(storage, 'https://a.test', 0.62);
    expect(loadSplitRatio(storage, 'https://a.test')).toBe(0.62);
    expect(loadSplitRatio(storage, 'https://b.test')).toBeNull();
  });

  it('gives null when nothing usable is stored', () => {
    expect(loadSplitRatio(fakeStorage(), 'https://a.test')).toBeNull();
    for (const raw of ['not json', '"0.5"', '1.5', '-0.1', 'null']) {
      expect(loadSplitRatio(fakeStorage({ [KEY]: raw }), 'https://a.test')).toBeNull();
    }
  });

  it('ignores a ratio that is not a finite share, keeping the earlier one', () => {
    const storage = fakeStorage();
    saveSplitRatio(storage, 'https://a.test', 0.4);
    for (const ratio of [Number.NaN, 2, -1]) {
      expect(() => saveSplitRatio(storage, 'https://a.test', ratio)).not.toThrow();
      expect(loadSplitRatio(storage, 'https://a.test')).toBe(0.4);
    }
  });
});
