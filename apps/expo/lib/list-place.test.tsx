// @vitest-environment jsdom
import { useImperativeHandle, type Ref } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import type { ScrollView } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearAreaState } from './area-state';
import { useListPlace, type ListPlace } from './list-place';

const owner = { baseUrl: 'https://store.test', email: 'admin@store.test' };
const scrollTo = vi.fn();
const loadMore = vi.fn();
let place: ReturnType<typeof useListPlace>;
let renders = 0;
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

function Scroller({ ref }: { ref: Ref<ScrollView> }) {
  useImperativeHandle(ref, () => ({ scrollTo }) as unknown as ScrollView, []);
  return null;
}
type Props = Partial<ListPlace> & { listKey?: string; session?: typeof owner; shown?: boolean };
function List({ listKey = 'all', session = owner, shown = true, ...source }: Props) {
  renders += 1;
  place = useListPlace(session, 'orders.place', listKey, { state: 'end', loadMore, ...source });
  return shown ? <Scroller ref={place.ref} /> : null;
}
const scrolled = (y: number) => place.onScroll({ nativeEvent: { contentOffset: { x: 0, y } } } as Parameters<typeof place.onScroll>[0]);
const grow = (height: number) => act(() => { place.onContentSizeChange(800, height); vi.advanceTimersByTime(100); });
const layOut = (height: number) => { act(() => place.onLayout({ nativeEvent: { layout: { height: 400 } } } as never)); grow(height); };
/** Scrolls a list to 700 and leaves it. */
function leave() {
  const view = render(<List />);
  layOut(2000);
  scrolled(700);
  view.unmount();
}
const restoredOnce = (y = 700) => expect(scrollTo.mock.calls).toEqual([[{ y, animated: false }]]);

it('scrolls back once, without a page, when the first page is tall enough', () => {
  leave();
  render(<List state="more" list={[]} />);
  layOut(1100);
  restoredOnce();
  expect(scrolled(700)).toBe(true); // Its own scroll, which must not load a page.
  grow(3000);
  restoredOnce();
  expect(loadMore).not.toHaveBeenCalled();
});

it('asks for one page at a time until the place fits', () => {
  leave();
  const view = render(<List state="more" list={[1]} />);
  layOut(500);
  view.rerender(<List state="loading" list={[1]} />);
  grow(520);
  expect(loadMore).toHaveBeenCalledTimes(1);
  view.rerender(<List state="more" list={[1, 2]} />);
  grow(800);
  expect(loadMore).toHaveBeenCalledTimes(2);
  expect(scrollTo).not.toHaveBeenCalled();
  view.rerender(<List state="more" list={[1, 2, 3]} />);
  grow(1200);
  restoredOnce();
  expect(loadMore).toHaveBeenCalledTimes(2);
});

it('stops asking after 10 pages, at the end of what is loaded', () => {
  leave();
  const view = render(<List state="more" list={[0]} />);
  layOut(500);
  for (let page = 1; page <= 12; page += 1) {
    view.rerender(<List state="more" list={[page]} />);
    grow(500 + page);
  }
  expect(loadMore).toHaveBeenCalledTimes(10);
  restoredOnce(110);
});

it.each([['a failed page', 'stop'], ['a page that brought nothing', 'more']] as const)('stops for good after %s', (_name, state) => {
  leave();
  const list = [1];
  const view = render(<List state="more" list={list} />);
  layOut(500);
  view.rerender(<List state={state} list={list} />);
  grow(510);
  view.rerender(<List state="more" list={[1, 2]} />);
  grow(2000);
  expect(loadMore).toHaveBeenCalledTimes(1);
  expect(scrollTo).not.toHaveBeenCalled();
});

it.each([
  ['touches', () => place.onTouchStart()], ['drags', () => place.onScrollBeginDrag()],
  ['turns the wheel', () => place.onWheel()], ['scrolls', () => scrolled(40)],
])('stops when the cashier %s first', (_name, move) => {
  leave();
  const view = render(<List state="more" list={[1]} />);
  layOut(500);
  move();
  view.rerender(<List state="more" list={[1, 2]} />);
  grow(600);
  grow(2000);
  expect(loadMore).toHaveBeenCalledTimes(1);
  expect(scrollTo).not.toHaveBeenCalled();
});

it.each<[string, Props, (() => void)?]>([['key', { listKey: 'paid' }], ['login', { session: { ...owner, email: 'other@store.test' } }],
  ['store', { session: { ...owner, baseUrl: 'https://other.test' } }], ['sign-in', {}, clearAreaState],
])('starts another %s at the top, also after coming back', (_name, other, signOut) => {
  leave();
  signOut?.();
  const view = render(<List {...other} state="more" list={[1]} />);
  layOut(500);
  view.unmount();
  render(<List />);
  layOut(2000);
  expect(scrollTo).not.toHaveBeenCalled();
  expect(loadMore).not.toHaveBeenCalled();
});

it('keeps the place through the 0 a new list reports, and does not render for a scroll', () => {
  leave();
  const view = render(<List state="loading" />);
  scrolled(0);
  view.unmount();
  scrolled(0); // react-native-web's last report, after the list is gone.
  render(<List />);
  layOut(2000);
  restoredOnce();
  const before = renders;
  for (const y of [710, 720, 730]) act(() => { scrolled(y); });
  expect(renders).toBe(before);
});

it('keeps the place through a 0 reported while another list is on screen', () => {
  const view = render(<List />);
  layOut(2000);
  scrolled(700);
  view.rerender(<List state="wait" />);
  scrolled(0);
  view.unmount();
  render(<List />);
  layOut(2000);
  restoredOnce();
});

it('waits for a list that is not on screen, and restores a scroller that mounts later', () => {
  leave();
  const view = render(<List shown={false} state="wait" />);
  view.rerender(<List state="wait" />);
  layOut(2000);
  scrolled(0);
  expect(scrollTo).not.toHaveBeenCalled();
  view.rerender(<List />);
  restoredOnce();
});
