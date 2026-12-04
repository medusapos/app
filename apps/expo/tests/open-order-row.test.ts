import { describe, expect, it } from 'vitest';
import { openOrderAge, openOrderState } from '../lib/open-order-row';

describe('openOrderAge', () => {
  const parkedAt = '2026-01-01T00:00:00Z';
  const start = Date.parse(parkedAt);

  it('distinguishes a sale without a park time from an unparseable time', () => {
    expect(openOrderAge(undefined, start)).toBe('now');
    expect(openOrderAge('invalid', start)).toBeUndefined();
  });

  it.each([
    [30, 'now'], [-60, 'now'], [60, '1 min'], [59 * 60 + 59, '59 min'],
    [3600, '1 h'], [23 * 3600 + 59 * 60, '23 h'], [24 * 3600, '1 d'], [50 * 3600, '2 d'],
  ] as const)('at %i elapsed seconds shows %s', (seconds, expected) => {
    expect(openOrderAge(parkedAt, start + seconds * 1000)).toBe(expected);
  });
});

describe('openOrderState', () => {
  it.each([
    [false, 0, 'Parked'], [false, 500, 'Partly paid'],
    [true, 0, 'On the till'], [true, 500, 'On the till'],
  ] as const)('current=%s and paid=%i shows %s', (current, paidMinor, expected) => {
    expect(openOrderState({ current, paidMinor, balanceDueMinor: 1000 })).toBe(expected);
  });
});
