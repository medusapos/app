import { describe, expect, it, vi } from 'vitest';
import { unsentSalesNote } from '../components/register';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));

describe('unsentSalesNote', () => {
  it.each([0, -1])('has no note for %i sales', (count) => {
    expect(unsentSalesNote(count)).toBeNull();
  });
  it('uses the singular for one sale', () => {
    expect(unsentSalesNote(1)).toBe('1 sale not yet on the server — the closure will record it');
  });
  it.each([2, 12])('uses the plural for %i sales', (count) => {
    expect(unsentSalesNote(count)).toBe(`${count} sales not yet on the server — the closure will record them`);
  });
});
