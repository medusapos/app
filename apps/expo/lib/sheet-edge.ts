// v2's side sheets cover the products, never the cart; a phone keeps the right edge.
export function sheetEdge(cartSide: 'left' | 'right', phone: boolean): 'left' | 'right' {
  return phone ? 'right' : cartSide === 'left' ? 'right' : 'left';
}

// side="right" plus these classes moves a sheet to the left edge (kept over TU's side="left": same testIDs, dataSet.side, border).
// As in v2, a left sheet starts beside the nav rail: left-16 is TallyUI NavRail's own w-16 (components/app-frame.tsx).
export function sheetEdgeClass(edge: 'left' | 'right'): string {
  return edge === 'left' ? 'left-16 right-auto border-l-0 border-r' : '';
}
