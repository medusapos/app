import { useEffect, useRef, useState } from 'react';
import { Platform, type ViewProps } from 'react-native';
import { Circle } from 'react-native-svg';
import { createSvgIcon } from '@tallyui/components';
import { columnDropIndex, moveColumn } from '../lib/column-order';

// v2's six-dot handle (Tabler grip-vertical); TallyUI's GripIcon is two lines.
export const GripVerticalIcon = createSvgIcon('GripVerticalIcon', () => <>
  <Circle cx={9} cy={5} r={1} /><Circle cx={15} cy={5} r={1} />
  <Circle cx={9} cy={12} r={1} /><Circle cx={15} cy={12} r={1} />
  <Circle cx={9} cy={19} r={1} /><Circle cx={15} cy={19} r={1} />
</>);

// v2 lifts the moving row above its neighbours during a drag.
export const DRAG_ROW_SHADOW = '0 4px 12px rgba(0, 0, 0, 0.15)';

// The row follows the web pointer or native touch. Release uses row boxes unaffected by transforms.
// Closing the sheet, unmounting or losing the native responder cancels without saving.
export function useColumnDrag<Id extends string>(open: boolean, order: Id[], saveOrder: (next: Id[]) => void) {
  const boxes = useRef<Partial<Record<Id, { y: number; height: number }>>>({});
  const [drag, setDrag] = useState<{ id: Id; dy: number } | null>(null);
  const active = useRef<{ move: (y: number) => void; end: () => void; cancel: () => void } | null>(null);
  useEffect(() => () => active.current?.cancel(), [open]);
  const web = Platform.OS === 'web';
  const startDrag = (id: Id, startY: number) => {
    if (web && typeof window === 'undefined') return;
    active.current?.cancel();
    let dy = 0;
    setDrag({ id, dy });
    const move = (y: number) => { dy = y - startY; setDrag({ id, dy }); };
    const cancel = () => { active.current = null; setDrag(null); };
    const end = () => {
      active.current?.cancel();
      const from = order.indexOf(id);
      const target = columnDropIndex(order.map((other) => boxes.current[other] ?? { y: 0, height: 0 }), from, dy);
      if (target !== from) saveOrder(moveColumn(order, id, target));
    };
    active.current = { move, end, cancel };
    if (!web) return;
    const pointerMove = (event: PointerEvent) => move(event.clientY);
    window.addEventListener('pointermove', pointerMove);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    active.current.cancel = () => {
      window.removeEventListener('pointermove', pointerMove);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      cancel();
    };
  };
  const gripProps = (id: Id): ViewProps => web ? {
    onPointerDown: (event) => { event.preventDefault(); startDrag(id, event.nativeEvent.clientY); },
  } : {
    hitSlop: 12,
    onStartShouldSetResponder: () => true,
    // As PanResponder does: true keeps the sheet's native ScrollView from taking the touch.
    onResponderGrant: (event) => { startDrag(id, event.nativeEvent.pageY); return true; },
    onResponderMove: (event) => active.current?.move(event.nativeEvent.pageY),
    onResponderRelease: () => active.current?.end(),
    onResponderTerminationRequest: () => false,
    onResponderTerminate: () => active.current?.cancel(),
  };
  return { boxes, drag, gripProps };
}
