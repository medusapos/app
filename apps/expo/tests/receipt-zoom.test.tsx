// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ReceiptZoom } from '../components/receipt-zoom';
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
  [200, true, 200, 190], [50, true, 60, 50],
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
  for (let count = 0; count < 4; count++) fireEvent.click(zoomOut());
  expect(percent()).toBe('50%');
  expect(zoomOut().getAttribute('aria-disabled')).toBe('true');
  expect(zoomIn().getAttribute('aria-disabled')).not.toBe('true');
  for (let count = 0; count < 15; count++) fireEvent.click(zoomIn());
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
