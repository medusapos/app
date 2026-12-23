import { useRef, type ReactNode } from 'react';
import { View, type GestureResponderEvent, type NativeTouchEvent } from 'react-native';
import { usePointer } from '@tallyui/components';

// v2's edge zone, and the distance that makes a swipe (its level-back.tsx).
const EDGE = 24;
type Swipe = { x: number; y: number; left: number | null; swiping: boolean };

// On a touch screen, a swipe to the right from this view's own left edge goes back. It only listens to touches, so the
// lists and buttons inside keep theirs, until a swipe is under way: that touch is taken, or the row under it would open as well.
export function EdgeSwipeBack({ testID, enabled, onBack, children }: {
  testID?: string; enabled: boolean; onBack: () => void; children: ReactNode;
}) {
  const active = usePointer() === 'coarse' && enabled;
  const view = useRef<View>(null);
  const swipe = useRef<Swipe | null>(null);
  const fromEdge = ({ x, left }: Swipe) => left !== null && x >= left && x - left <= EDGE;
  const start = ({ nativeEvent: { touches } }: GestureResponderEvent) => {
    swipe.current = null;
    if (!active || touches.length !== 1) return;
    const next: Swipe = { x: touches[0].pageX, y: touches[0].pageY, left: null, swiping: false };
    swipe.current = next;
    // The answer comes later; the edge is judged when the finger lifts.
    view.current?.measureInWindow((left) => { next.left = left; });
  };
  const follow = (touch: NativeTouchEvent) => {
    const current = swipe.current;
    if (!current || current.swiping) return;
    if (Math.abs(touch.pageY - current.y) > EDGE) swipe.current = null;
    else current.swiping = touch.pageX - current.x > EDGE;
  };
  const move = ({ nativeEvent: { touches } }: GestureResponderEvent) =>
    touches.length === 1 ? follow(touches[0]) : void (swipe.current = null);
  const end = ({ nativeEvent: { touches, changedTouches } }: GestureResponderEvent) => {
    follow(changedTouches[0]);
    const done = swipe.current;
    swipe.current = null;
    if (!active || touches.length || !done?.swiping) return;
    if (fromEdge(done) && changedTouches[0].pageX - done.x > EDGE) onBack();
  };
  return <View ref={view} testID={testID} className="flex-1" onTouchStart={start} onTouchMove={move} onTouchEnd={end}
    onMoveShouldSetResponderCapture={() => !!swipe.current?.swiping && fromEdge(swipe.current)}
    onTouchCancel={() => { swipe.current = null; }}>{children}</View>;
}
