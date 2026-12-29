// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useLocalDay } from '../lib/use-local-day';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
function mount(active = true) {
  const renders = vi.fn();
  const hook = renderHook(({ active }) => { renders(); return useLocalDay(active); }, { initialProps: { active } });
  return { ...hook, renders, day: () => hook.result.current };
}

beforeEach(() => {
  vi.stubEnv('TZ', 'Europe/Berlin');
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

// Berlin's clocks go forward on 29 March 2026 (23 hours) and back on 25 October 2026 (25 hours).
it.each([
  { day: '2026-06-20', next: '2026-06-21', start: '2026-06-19T22:00:00.000Z', hours: 24 },
  { day: '2026-03-29', next: '2026-03-30', start: '2026-03-28T23:00:00.000Z', hours: 23 },
  { day: '2026-10-25', next: '2026-10-26', start: '2026-10-24T22:00:00.000Z', hours: 25 },
])('moves on right at midnight, $hours hours after $day began', ({ day, next, start, hours }) => {
  // Half a minute off the minute, so only a look timed for midnight itself is on time.
  vi.setSystemTime(Date.parse(start) + 30_000);
  const hook = mount();
  advance(hours * HOUR - 30_000 - 1);
  expect(hook.day()).toBe(day);
  expect(hook.renders).toHaveBeenCalledTimes(1);
  advance(1);
  expect(hook.day()).toBe(next);
  advance(10 * MINUTE);
  expect(hook.renders).toHaveBeenCalledTimes(2);
  advance(24 * HOUR);
  expect(hook.renders).toHaveBeenCalledTimes(3);
});

it('notices a new day within a minute of waking from eight hours of sleep', () => {
  vi.setSystemTime(new Date(2026, 5, 20, 22, 0));
  const hook = mount();
  // The clock moves on, but no timer ran meanwhile.
  vi.setSystemTime(new Date(2026, 5, 21, 6, 0));
  expect(hook.day()).toBe('2026-06-20');
  advance(MINUTE);
  expect(hook.day()).toBe('2026-06-21');
});

it('times nothing once unmounted or while inactive, and is right as soon as it is active', () => {
  vi.setSystemTime(new Date(2026, 5, 20, 23, 59));
  const hook = mount(false);
  expect(vi.getTimerCount()).toBe(0);
  advance(2 * MINUTE);
  expect(hook.renders).toHaveBeenCalledTimes(1);
  hook.rerender({ active: true });
  expect(hook.day()).toBe('2026-06-21');
  expect(vi.getTimerCount()).toBe(1);
  hook.rerender({ active: false });
  expect(vi.getTimerCount()).toBe(0);
  hook.rerender({ active: true });
  hook.unmount();
  expect(vi.getTimerCount()).toBe(0);
});
