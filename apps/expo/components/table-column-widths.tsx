import { cloneElement, useState, type ReactElement } from 'react';
import type { ViewProps } from 'react-native';
import { ColumnResizeHandle, useColumnWidths } from '@tallyui/components';

// v2's column resize for the tables written here, wired as TallyUI's OrderTable: drag a head's right edge, or focus it and
// press the arrow keys. `shares` holds each flexible column's share of the free width in the layout being drawn; a column
// without one is fixed. The last flexible column in `visible` takes what is left. The widths go when the table unmounts.
export function useTableColumnWidths<Id extends string>(testID: string, visible: readonly Id[], shares: Partial<Record<Id, number>>) {
  const ids = visible.filter((id) => shares[id] !== undefined);
  const widths = useColumnWidths(ids);
  const [resizing, setResizing] = useState(false);
  const style = (id: Id) => shares[id] === undefined ? undefined : widths.style(id, shares[id]);
  return {
    // A drag selects no text.
    tableClass: resizing ? 'web:select-none' : '',
    /** Props for a head. The label keeps the handle's name out of the head's own. */
    head: (id: Id, label: string) => shares[id] === undefined ? {} : { style: style(id), onLayout: widths.onHeadLayout(id), 'aria-label': label },
    /** The head's right edge; draw it beside the sort button, not in it, so that a press on it never sorts. */
    handle: (id: Id, label: string) => ids.includes(id) && id !== ids[ids.length - 1]
      ? <ColumnResizeHandle testID={`${testID}-resize-${id}`} label={`Resize ${label} column`} range={widths.range(id)}
          onResize={(width) => widths.resize(id, width)} onDragChange={setResizing} /> : null,
    /** Draws a row's cells in column order and gives each its head's width. */
    cells: (draw: (id: Id) => ReactElement<ViewProps> | null | undefined) => visible.map((id) => {
      const cell = draw(id);
      return cell && cloneElement(cell, { style: style(id) });
    }),
  };
}
