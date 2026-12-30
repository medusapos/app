import { useEffect, useReducer, useState, type Dispatch, type SetStateAction } from 'react';
import { presetRange, type DatePreset, type DayRange } from '@tallyui/pos';
import { localDay } from './reports';

// A sleeping computer runs a long timer hours late, so the clock is read again at least this often.
const LOOK_MS = 60_000;

/** The device's day. The screen renders again once the day has changed; nothing is timed while `active` is false. */
export function useLocalDay(active = true): string {
  const [, render] = useReducer((count: number) => count + 1, 0);
  const day = localDay(new Date());
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout>;
    const look = () => {
      const now = new Date();
      // A calendar midnight: a day the clocks change has 23 or 25 hours.
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      timer = setTimeout(look, Math.min(LOOK_MS, midnight.getTime() - now.getTime()));
      if (localDay(now) !== day) render();
    };
    look();
    return () => clearTimeout(timer);
  }, [active, day]);
  return day;
}

/**
 * Moves a period chosen by name to `today` when the day changes; a custom range stays. It sets the filters while
 * rendering, so the new day's name never stands over the old range's figures. `onMoved` runs only when the range changed.
 */
export function usePeriodFollowsDay<F extends { preset: DatePreset | 'custom'; range: DayRange }>(
  today: string, filters: F, setFilters: Dispatch<SetStateAction<F>>, onMoved?: () => void) {
  const [periodDay, setPeriodDay] = useState(today);
  if (periodDay === today) return;
  setPeriodDay(today);
  const follow = (current: F): F => {
    if (current.preset === 'custom') return current;
    const range = presetRange(current.preset, new Date(`${today}T12:00:00`), 'device');
    return range.from === current.range.from && range.to === current.range.to ? current : { ...current, range };
  };
  setFilters(follow);
  if (follow(filters) !== filters) onMoved?.();
}
