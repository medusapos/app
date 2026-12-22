// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ReceiptZoom } from '../components/receipt-zoom';
import { PAID_PRINT_CSS } from '../lib/paid-print-style';
import { fittedZoomPercent, getReceiptZoom, setReceiptZoom, stepReceiptZoom } from '../lib/receipt-zoom';

beforeEach(() => setReceiptZoom(null));
afterEach(cleanup);

it('fits measured receipts without enlarging them and waits at 100% for both widths', () => {
  expect(fittedZoomPercent(520, 800)).toBe(65);
  expect(fittedZoomPercent(600, 448)).toBe(100);
  expect(fittedZoomPercent(0, 448)).toBe(100);
  expect(fittedZoomPercent(600, 0)).toBe(100);
});

it.each([
  [65, false, 70, 60], [100, false, 110, 90], [70, true, 80, 60],
  [200, true, 200, 190], [50, true, 60, 40], [10, true, 20, 10],
] as const)('steps from %i (picked: %s) to the next stop in either direction', (shown, picked, up, down) => {
  expect(stepReceiptZoom(shown, picked, 1)).toBe(up);
  expect(stepReceiptZoom(shown, picked, -1)).toBe(down);
});

const preview = <ReceiptZoom><span>Receipt</span></ReceiptZoom>;
const percent = () => screen.getByTestId('receipt-zoom-percent').textContent;
const zoomIn = () => screen.getByTestId('receipt-zoom-in');
const zoomOut = () => screen.getByTestId('receipt-zoom-out');

it('keeps the control outside the zoom box and the outer view full width', () => {
  const { container } = render(preview);
  expect(screen.getByTestId('receipt-zoom-control').closest('[data-print="zoom-box"]')).toBeNull();
  expect(container.firstElementChild!.classList.contains('max-w-md')).toBe(false);
});

it('frames the preview: the control sits outside the scroll area named by scrollTestID, and the preview inside it', () => {
  const { container } = render(<ReceiptZoom frame={{ scrollTestID: 'preview-scroll' }}><span>Receipt</span></ReceiptZoom>);
  const scroll = screen.getByTestId('preview-scroll');
  expect(container.firstElementChild!.getAttribute('data-print')).toBe('scroll');
  expect(scroll.dataset.print).toBe('scroll');
  expect(scroll.contains(screen.getByTestId('receipt-zoom-control'))).toBe(false);
  expect(scroll.contains(screen.getByText('Receipt'))).toBe(true);
  // v2 pins the zoom pill to the frame's top right corner.
  // Read the className prop from the fiber: CI compiles classes on the DOM node (register-open-keypad.test.tsx).
  const control = screen.getByTestId('receipt-zoom-control');
  type Fiber = { memoizedProps?: { testID?: string; className?: string }; return: Fiber | null };
  let fiber: Fiber | null = (control as unknown as Record<string, Fiber>)[Object.keys(control).find(name => name.startsWith('__reactFiber$'))!];
  while (fiber && fiber.memoizedProps?.testID !== 'receipt-zoom-control') fiber = fiber.return;
  expect(fiber?.memoizedProps?.className?.split(/\s+/)).toEqual(expect.arrayContaining(['absolute', 'right-2', 'top-2']));
});

it('a print drops the frame chrome so the page shows the receipt alone', () => {
  expect(PAID_PRINT_CSS).toMatch(/\[data-print="scroll"\] \{[^}]*border: 0 !important; background: none !important/);
});

it('without frame there is no inner scroll area', () => {
  const { container } = render(preview);
  expect(screen.queryByTestId('preview-scroll')).toBeNull();
  expect(container.querySelector('[data-print="scroll"]')).toBeNull();
});

it.each([
  ['Zoom out', '90%'],
  ['Zoom in', '110%'],
])('shows %s on hover and zooms one step on press', async (name, expected) => {
  render(<>{preview}<PortalHost /></>);
  const button = screen.getByRole('button', { name });
  vi.useFakeTimers();
  try {
    fireEvent.pointerEnter(button, { pointerType: 'mouse' });
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    expect(screen.getByRole('tooltip').textContent).toBe(name);
    expect(percent()).toBe('100%');
    fireEvent.click(button);
    expect(percent()).toBe(expected);
  } finally { vi.useRealTimers(); }
});

it('starts fitted and displays successive picks', () => {
  render(preview);
  expect(percent()).toBe('100%');
  fireEvent.click(zoomIn());
  expect(percent()).toBe('110%');
  fireEvent.click(zoomIn());
  expect(percent()).toBe('120%');
});

it('steps down from fit and disables only the button at its limit', () => {
  render(preview);
  fireEvent.click(zoomOut());
  expect(percent()).toBe('90%');
  for (const stop of ['80%', '70%', '60%', '50%', '40%', '30%', '20%', '10%']) {
    fireEvent.click(zoomOut());
    expect(percent()).toBe(stop);
  }
  expect(zoomOut().getAttribute('aria-disabled')).toBe('true');
  expect(zoomIn().getAttribute('aria-disabled')).not.toBe('true');
  for (let count = 0; count < 19; count++) fireEvent.click(zoomIn());
  expect(percent()).toBe('200%');
  expect(zoomIn().getAttribute('aria-disabled')).toBe('true');
  expect(zoomOut().getAttribute('aria-disabled')).not.toBe('true');
});

it('shares a pick from either preview and resets both to fitting', () => {
  render(<>{preview}{preview}</>);
  const percents = () => screen.getAllByTestId('receipt-zoom-percent').map((label) => label.textContent);
  fireEvent.click(screen.getAllByTestId('receipt-zoom-in')[0]);
  expect(percents()).toEqual(['110%', '110%']);
  fireEvent.click(screen.getAllByTestId('receipt-zoom-in')[1]);
  expect(percents()).toEqual(['120%', '120%']);
  expect(getReceiptZoom()).toBe(120);
  act(() => setReceiptZoom(null));
  expect(percents()).toEqual(['100%', '100%']);
  expect(getReceiptZoom()).toBeNull();
});
