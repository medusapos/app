// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, expect, it, vi } from 'vitest';
import { CouponColumnsButton } from '../components/coupon-columns-settings';
import { DEFAULT_COUPON_COLUMNS, DEFAULT_COUPON_COLUMN_ORDER, type CouponColumn } from '../lib/coupon-columns';

afterEach(cleanup);

it('shows Coupon Settings on hover and opens the sheet on press', async () => {
  const props = { settings: DEFAULT_COUPON_COLUMNS, save: vi.fn(), saveOrder: vi.fn(), reset: vi.fn() };
  render(<><CouponColumnsButton {...props} order={DEFAULT_COUPON_COLUMN_ORDER} /><PortalHost /></>);
  const button = screen.getByTestId('coupons-settings-button');
  vi.useFakeTimers();
  try {
    fireEvent.pointerEnter(button, { pointerType: 'mouse' });
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    expect(screen.getByRole('tooltip').textContent).toBe('Coupon Settings');
    fireEvent.click(button);
    expect(screen.getByTestId('coupons-settings-sheet')).toBeTruthy();
  } finally { vi.useRealTimers(); }
});

it('labels each grip and orders the grips and switches together after dragging Code first', async () => {
  const props = { settings: DEFAULT_COUPON_COLUMNS, save: vi.fn(), saveOrder: vi.fn(), reset: vi.fn() };
  const sheet = (order: CouponColumn[]) => <><CouponColumnsButton {...props} order={order} /><PortalHost /></>;
  const { rerender } = render(sheet(DEFAULT_COUPON_COLUMN_ORDER));
  fireEvent.click(screen.getByTestId('coupons-settings-button'));
  const content = within(await screen.findByTestId('coupons-settings-sheet'));
  const labels = ['Active', 'Code', 'Amount', 'Type', 'Description', 'Usage', 'Expires'];
  expect(content.getAllByTestId(/^coupons-settings-drag-/).map((grip) => grip.getAttribute('aria-label')))
    .toEqual(labels.map((label) => `Drag to move ${label}`));

  const codeFirst: CouponColumn[] = ['code', 'active', 'amount', 'type', 'description', 'usage', 'expires'];
  fireEvent.pointerDown(content.getByTestId('coupons-settings-drag-code'), { clientY: 100 });
  fireEvent.pointerMove(window, { clientY: 10 });
  expect(props.saveOrder).not.toHaveBeenCalled();
  fireEvent.pointerUp(window);
  expect(props.saveOrder).toHaveBeenCalledExactlyOnceWith(codeFirst);

  rerender(sheet(codeFirst));
  expect(content.getAllByTestId(/^coupons-settings-drag-/).map((grip) => grip.dataset.testid))
    .toEqual(codeFirst.map((id) => `coupons-settings-drag-${id}`));
  expect(content.getAllByRole('switch').map((toggle) => toggle.dataset.testid))
    .toEqual(codeFirst.map((id) => `coupons-settings-column-${id}`));
});
