import { describe, expect, it } from 'vitest';
import { sheetEdge, sheetEdgeClass } from '../lib/sheet-edge';

describe('sheetEdge', () => {
  it('opens opposite the cart on a wide till', () => {
    expect(sheetEdge('right', false)).toBe('left');
    expect(sheetEdge('left', false)).toBe('right');
  });

  it('keeps the right edge on a phone', () => {
    expect(sheetEdge('right', true)).toBe('right');
    expect(sheetEdge('left', true)).toBe('right');
  });
});

describe('sheetEdgeClass', () => {
  it('moves a left sheet beside the nav rail where the frame draws it, else to the window edge; never a right sheet', () => {
    expect(sheetEdgeClass('left', true)).toBe('left-16 right-auto border-l-0 border-r');
    expect(sheetEdgeClass('left', false)).toBe('left-0 right-auto border-l-0 border-r');
    expect(sheetEdgeClass('right', true)).toBe('');
    expect(sheetEdgeClass('right', false)).toBe('');
  });
});
