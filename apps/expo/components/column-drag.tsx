import { useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';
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

// On web the row follows the pointer; release saves the order using row boxes unaffected by transforms.
// Closing the sheet or unmounting ends the drag.
export function useColumnDrag<Id extends string>(open: boolean, order: Id[], saveOrder: (next: Id[]) => void) {
  const boxes = useRef<Partial<Record<Id, { y: number; height: number }>>>({});
  const [drag, setDrag] = useState<{ id: Id; dy: number } | null>(null);
  const dragCleanup = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => dragCleanup.current?.(), [open]);
  const startDrag = (id: Id, startY: number) => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return;
    dragCleanup.current?.();
    let dy = 0;
    setDrag({ id, dy });
    const move = (event: PointerEvent) => { dy = event.clientY - startY; setDrag({ id, dy }); };
    const end = () => {
      dragCleanup.current?.();
      const from = order.indexOf(id);
      const target = columnDropIndex(order.map((other) => boxes.current[other] ?? { y: 0, height: 0 }), from, dy);
      if (target !== from) saveOrder(moveColumn(order, id, target));
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    dragCleanup.current = () => {
      dragCleanup.current = undefined;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      setDrag(null);
    };
  };
  return { boxes, drag, startDrag };
}
