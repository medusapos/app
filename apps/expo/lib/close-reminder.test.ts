// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCloseReminder, saveCloseReminder, useCloseReminder } from './close-reminder';

const baseUrl = 'https://a.test', key = 'medusapos.close-reminder.' + baseUrl;
function fakeStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
}
afterEach(cleanup);

describe('close-reminder', () => {
  it('is off when nothing is stored or storage cannot be read', () => {
    expect(loadCloseReminder(fakeStorage(), baseUrl)).toBeNull();
    expect(loadCloseReminder(null, baseUrl)).toBeNull();
    const throwing = { ...fakeStorage(), getItem: () => { throw new Error('denied'); } };
    expect(loadCloseReminder(throwing, baseUrl)).toBeNull();
  });

  it.each(['17:30', '00:00', '23:59'])('round-trips %s', (time) => {
    const storage = fakeStorage();
    saveCloseReminder(storage, baseUrl, time);
    expect(storage.getItem(key)).toBe(time);
    expect(loadCloseReminder(storage, baseUrl)).toBe(time);
  });

  it.each(['25:00', '7:30', '17:3', 'ab:cd', '17:60'])('ignores a stored invalid time %s', (time) => {
    expect(loadCloseReminder(fakeStorage({ [key]: time }), baseUrl)).toBeNull();
  });

  it('rejects an invalid save and stores nothing', () => {
    const storage = fakeStorage();
    expect(() => saveCloseReminder(storage, baseUrl, '24:00')).toThrow('Enter a time as HH:MM, for example 17:30.');
    expect(storage.getItem(key)).toBeNull();
  });

  it('removes only the selected store’s reminder when saving null', () => {
    const storage = fakeStorage();
    saveCloseReminder(storage, baseUrl, '17:30');
    saveCloseReminder(storage, 'https://b.test', '18:45');
    expect(loadCloseReminder(storage, baseUrl)).toBe('17:30');
    saveCloseReminder(storage, baseUrl, null);
    expect(storage.getItem(key)).toBeNull();
    expect(loadCloseReminder(storage, 'https://b.test')).toBe('18:45');
  });

  it('updates another mounted reader on save', () => {
    const storage = fakeStorage();
    const first = renderHook(() => useCloseReminder(storage, baseUrl));
    const second = renderHook(() => useCloseReminder(storage, baseUrl));
    act(() => first.result.current.save('18:45'));
    expect(second.result.current.closeAt).toBe('18:45');
    act(() => first.result.current.save(null));
    expect(second.result.current.closeAt).toBeNull();
  });
});
