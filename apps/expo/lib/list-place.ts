import { useLayoutEffect, useState } from 'react';
import type { LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent, ScrollView } from 'react-native';
import { areaFields, type Owner } from './area-state';

const MAX_PAGES = 10;
const SETTLE_MS = 100; // A page's rows are in the list before its new height is reported.

export type ListPlace = {
  /** `wait`: the right list isn't on screen. `more`: a page can be asked for. `stop`: failed, refused or empty. */
  state: 'wait' | 'loading' | 'more' | 'end' | 'stop';
  /** The rows. Still the same ones after a page was asked for: that page failed. */
  list?: unknown;
  loadMore?: () => void;
};

function createListPlace() {
  let now: ListPlace & { fields?: Map<string, unknown>; slot: string; key: string };
  let node: ScrollView | null = null;
  let back: { y: number; pages: number; asked?: unknown } | null | undefined; // undefined: not looked up yet.
  let [moved, content, viewport] = [NaN, 0, 0];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stop = () => { clearTimeout(timer); back = null; };
  const userWins = () => {
    if (back) now.fields?.delete(now.slot);
    stop();
  };
  const scrollBack = (y: number) => {
    stop();
    if (y <= 0) return;
    moved = y;
    node?.scrollTo({ y, animated: false });
  };
  const advance = (settled = false) => {
    clearTimeout(timer);
    if (back && now.state === 'stop') stop();
    if (!back || now.state === 'wait' || !content || !viewport) return;
    const end = content - viewport;
    if (back.y <= end + 1) return scrollBack(back.y);
    if (now.state === 'loading') return;
    if (!settled) { timer = setTimeout(() => advance(true), SETTLE_MS); return; }
    if (now.state === 'more' && back.pages > 0 && back.asked === now.list) return stop();
    if (now.state === 'end' || back.pages >= MAX_PAGES) return scrollBack(end);
    back = { y: back.y, pages: back.pages + 1, asked: now.list };
    now.loadMore?.();
  };
  const update = (next: typeof now) => {
    const kept = next.fields?.get(next.slot) as { key: string; y: number } | undefined;
    if (kept?.key !== next.key) next.fields?.delete(next.slot);
    if (now && (now.fields !== next.fields || now.key !== next.key)) stop();
    now = next;
    if (node && back === undefined) back = kept?.key === next.key && kept.y > 0 ? { y: kept.y, pages: 0 } : null;
    advance();
  };
  const scroller = {
    ref: (next: ScrollView | null) => { stop(); [node, back, content, viewport] = [next, undefined, 0, 0]; },
    onLayout: (event: LayoutChangeEvent) => { viewport = event.nativeEvent.layout.height; advance(); },
    onContentSizeChange: (_width: number, height: number) => { content = height; advance(); },
    onTouchStart: userWins,
    onScrollBeginDrag: userWins,
    onWheel: userWins,
    /** True for the scroll made here: it must not load another page. */
    onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { y } = event.nativeEvent.contentOffset;
      const own = Math.abs(y - moved) < 2;
      moved = NaN;
      if (y > 0) userWins();
      // react-native-web reports a last 0 once the scroller is gone.
      if (node && !back && now.state !== 'wait') now.fields?.set(now.slot, { key: now.key, y });
      return own;
    },
  };
  return { update, scroller };
}

/** Brings a list back to where this login left it. `key` names which list: its search, filters, view or tab. */
export function useListPlace(session: Owner | null, slot: string, key: string, source: ListPlace) {
  const fields = areaFields(session);
  const [place] = useState(createListPlace);
  useLayoutEffect(() => place.update({ ...source, fields, slot, key }));
  return place.scroller;
}
