// @vitest-environment jsdom
import { View } from 'react-native';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EdgeSwipeBack } from '../components/edge-swipe-back';

type Point = [x: number, y: number];
const at = ([pageX, pageY]: Point, identifier = 0) => ({ identifier, pageX, pageY });
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
// One finger through `points`, or two when `second`; returns the number of times it went back.
function swipe(points: Point[], { enabled = true, second = false, cancelled = false } = {}) {
  const onBack = vi.fn();
  render(<EdgeSwipeBack testID="swipe" enabled={enabled} onBack={onBack}><button>Row</button></EdgeSwipeBack>);
  const [row, last] = [screen.getByText('Row'), at(points[points.length - 1])];
  fireEvent.touchStart(row, { touches: [at(points[0])], changedTouches: [at(points[0])] });
  if (second) fireEvent.touchStart(row, { touches: [at(points[0]), at([5, 200], 1)], changedTouches: [at([5, 200], 1)] });
  act(() => { vi.runAllTimers(); });
  for (const point of points.slice(1)) fireEvent.touchMove(row, { touches: [at(point)], changedTouches: [at(point)] });
  if (cancelled) fireEvent.touchCancel(row, { touches: [], changedTouches: [last] });
  fireEvent.touchEnd(row, { touches: [], changedTouches: [last] });
  return onBack.mock.calls.length;
}

it.each<[string, number, Point[], Parameters<typeof swipe>[1]?]>([
  ['a start at 23 px and a 25 px swipe', 1, [[23, 100], [48, 100]]],
  ['a drift down once the swipe has begun', 1, [[10, 100], [40, 100], [60, 140]]],
  ['a start at 25 px', 0, [[25, 100], [90, 100]]],
  ['a 24 px swipe', 0, [[10, 100], [34, 100]]],
  ['25 px down first', 0, [[10, 100], [10, 125], [90, 125]]],
  ['a finger that comes back to its start', 0, [[10, 100], [90, 100], [10, 100]]],
  ['two fingers', 0, [[10, 100], [90, 100]], { second: true }],
  ['a cancelled touch', 0, [[10, 100], [90, 100]], { cancelled: true }],
  ['enabled false', 0, [[10, 100], [90, 100]], { enabled: false }],
])('%s goes back %i times', (_, times, points, options) => {
  expect(swipe(points, options)).toBe(times);
});

it('does nothing with a mouse', () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  expect(swipe([[10, 100], [90, 100]])).toBe(0);
});

it.each([[90, 1], [10, 0]])('with its own left edge at 80 px, a start at %i px goes back %i times', (x, times) => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(80, 0, 900, 700));
  expect(swipe([[x, 100], [x + 60, 100]])).toBe(times);
});

// A native row still opens when the finger lifts inside it, unless the touch was taken from it.
it.each([[10, 1], [60, 0]])('a swipe that starts at %i px takes the touch from the row under it %i times', (x, times) => {
  const taken = vi.fn();
  render(<EdgeSwipeBack enabled onBack={vi.fn()}><View testID="row" onStartShouldSetResponder={() => true} onResponderTerminate={taken} /></EdgeSwipeBack>);
  const row = screen.getByTestId('row');
  const touch = (pageX: number) => ({ touches: [{ ...at([pageX, 100]), target: row }], changedTouches: [{ ...at([pageX, 100]), target: row }] });
  fireEvent.touchStart(row, touch(x));
  act(() => { vi.runAllTimers(); });
  for (const moved of [12, 40, 60]) fireEvent.touchMove(row, touch(x + moved));
  expect(taken).toHaveBeenCalledTimes(times);
});
