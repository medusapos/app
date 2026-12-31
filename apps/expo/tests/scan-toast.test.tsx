// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VariantSummary } from '@tallyui/core';
import { SCAN_ADDED_TOAST_MS, SCAN_ALERT_TOAST_MS, ScanToast, scanAddedDescription, useScanToast } from '../components/scan-toast';
import { PRODUCTS_SCAN_MATCHES } from '../lib/products-area';

const variant = (fields: Partial<VariantSummary>): VariantSummary => ({ id: 'v', prices: [], ...fields } as VariantSummary);
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

describe('scanAddedDescription', () => {
  it('a single-variant product shows its name only', () => {
    expect(scanAddedDescription('Shirt', variant({ title: 'Blue' }), 1)).toBe('Shirt');
  });

  it('a product with several variants adds the trimmed variant title', () => {
    expect(scanAddedDescription('Shirt', variant({ title: 'S / White' }), 3)).toBe('Shirt · S / White');
    expect(scanAddedDescription('Shirt', variant({ title: '  S / White ' }), 3)).toBe('Shirt · S / White');
  });

  it('option values join with ", " as v2 shows them', () => {
    expect(scanAddedDescription('Jacket', variant({ options: { Size: 'XS', Color: 'Gray' } }), 1)).toBe('Jacket · XS, Gray');
  });

  it('options take precedence over the title', () => {
    expect(scanAddedDescription('Jacket', variant({ title: 'XS / Gray', options: { Size: 'XS', Color: 'Gray' } }), 3))
      .toBe('Jacket · XS, Gray');
  });

  it('an empty options object falls back to the title rule', () => {
    expect(scanAddedDescription('Shirt', variant({ title: 'S / White', options: {} }), 3)).toBe('Shirt · S / White');
    expect(scanAddedDescription('Shirt', variant({ title: 'Blue', options: {} }), 1)).toBe('Shirt');
  });
});

describe('ScanToast', () => {
  afterEach(() => { cleanup(); });

  it('describes zero, one and several Products matches', () => {
    expect(PRODUCTS_SCAN_MATCHES(0)).toBe('No products match');
    expect(PRODUCTS_SCAN_MATCHES(1)).toBe('1 product matches');
    expect(PRODUCTS_SCAN_MATCHES(3)).toBe('3 products match');
    expect(PRODUCTS_SCAN_MATCHES(12345)).toBe('12,345 products match');
  });

  it('announces a matching Products scan politely', () => {
    render(<ScanToast toast={{ kind: 'scanned', code: 'ABC123', count: 2 }} />);
    const toast = screen.getByTestId('scan-toast');
    expect(toast.textContent).toContain('Barcode scanned: ABC123');
    expect(toast.textContent).toContain('2 products match');
    expect(toast.getAttribute('aria-live')).toBe('polite');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('announces a Products scan with no matches as an alert', () => {
    render(<ScanToast toast={{ kind: 'scanned', code: 'ABC123', count: 0 }} />);
    const toast = screen.getByRole('alert');
    expect(toast.textContent).toContain('Barcode scanned: ABC123');
    expect(toast.textContent).toContain('No products match');
  });

  it('warns with the scanned code and the minimum length', () => {
    render(<ScanToast toast={{ kind: 'too-short', code: 'AB', minChars: 5 }} />);
    const toast = screen.getByRole('alert');
    expect(toast.textContent).toBe('Barcode scanned: ABBarcode must be at least 5 characters long');
  });

  it('reads Added to cart with the description', () => {
    render(<ScanToast toast={{ kind: 'added', description: 'Jacket · XS, Gray' }} />);
    const toast = screen.getByTestId('scan-toast');
    expect(toast.textContent).toContain('Added to cart');
    expect(toast.textContent).toContain('Jacket · XS, Gray');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('names the product on the first tap without an alert', () => {
    render(<ScanToast toast={{ kind: 'tapped', name: 'Jacket', count: 1 }} />);
    expect(screen.getByTestId('scan-toast').textContent).toBe('Jacket added to cart');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows only the count after further taps', () => {
    render(<ScanToast toast={{ kind: 'tapped', name: 'Jacket', count: 3 }} />);
    expect(screen.getByTestId('scan-toast').textContent).toBe('3 items added to cart');
  });

  it('reads Barcode not found with the code, as an alert', () => {
    render(<ScanToast toast={{ kind: 'not-found', code: 'AB9' }} />);
    const toast = screen.getByRole('alert');
    expect(toast.getAttribute('data-testid')).toBe('scan-toast');
    expect(toast.textContent).toContain('Barcode not found');
    expect(toast.textContent).toContain('AB9 — not in this store');
  });

  it('reads Scanning unavailable with the code as an alert and offers View status', () => {
    const onViewStatus = vi.fn();
    render(<ScanToast toast={{ kind: 'unavailable', code: 'AB9' }} onViewStatus={onViewStatus} />);
    const toast = screen.getByRole('alert');
    expect(toast.textContent).toContain('Scanning unavailable');
    expect(toast.textContent).toContain('AB9 — Not on this device, and the store can’t be searched while offline');
    const button = screen.getByTestId('scan-toast-view-status');
    expect(button.textContent).toBe('View status');
    fireEvent.click(button);
    expect(onViewStatus).toHaveBeenCalledTimes(1);
  });

  it('omits View status when Scanning unavailable has no handler', () => {
    render(<ScanToast toast={{ kind: 'unavailable', code: 'AB9' }} />);
    expect(screen.queryByTestId('scan-toast-view-status')).toBeNull();
  });

  it('omits View status for Barcode not found even with a handler', () => {
    render(<ScanToast toast={{ kind: 'not-found', code: 'AB9' }} onViewStatus={vi.fn()} />);
    expect(screen.queryByTestId('scan-toast-view-status')).toBeNull();
  });

  it.each([
    ['loading', 'Products are still loading', 'AB9 — not on this device yet. Scan it again in a moment', false],
    ['update-failed', 'Scanning unavailable', 'AB9 — Not on this device, and the last product update failed', true],
  ] as const)('reads a %s miss as an alert, with View status: %4$s', (kind, title, text, button) => {
    const onViewStatus = vi.fn();
    render(<ScanToast toast={{ kind, code: 'AB9' }} onViewStatus={onViewStatus} />);
    expect(screen.getByRole('alert').textContent).toBe(`${title}${text}${button ? 'View status' : ''}`);
    if (button) fireEvent.click(screen.getByTestId('scan-toast-view-status'));
    else expect(screen.queryByTestId('scan-toast-view-status')).toBeNull();
    expect(onViewStatus).toHaveBeenCalledTimes(button ? 1 : 0);
  });

  it('announces counting politely with just the drawer notice', () => {
    render(<ScanToast toast={{ kind: 'counting' }} />);
    const toast = screen.getByTestId('scan-toast');
    expect(toast.textContent).toBe('Counting the drawer. Items can be added after the count.');
    expect(toast.getAttribute('aria-live')).toBe('polite');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('announces a paid scan as an alert with just the refund notice', () => {
    render(<ScanToast toast={{ kind: 'paid' }} />);
    expect(screen.getByRole('alert').textContent).toBe('This sale is already paid. Refund it to change its items.');
  });

  it('announces a scan during payment as an alert with just the payment notice', () => {
    render(<ScanToast toast={{ kind: 'paying' }} />);
    expect(screen.getByRole('alert').textContent).toBe('Finish or cancel the payment to add items.');
  });

  it('shows just the product name when a refused add has no reason', () => {
    render(<ScanToast toast={{ kind: 'add-failed', name: 'Shirt' }} />);
    expect(screen.getByRole('alert').textContent).toBe("Couldn't add to cartShirt");
  });

  it('announces the sold-out product and bare code as an alert', () => {
    render(<ScanToast toast={{ kind: 'out-of-stock', name: 'Zebra', code: 'ZEB-1' }} />);
    const toast = screen.getByRole('alert');
    expect(toast.textContent).toBe('Zebra out of stockZEB-1');
    expect(toast.textContent).not.toContain('Added to cart');
  });
});

describe('useScanToast', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    [{ kind: 'too-short', code: 'AB', minChars: 5 }, SCAN_ALERT_TOAST_MS, 6_000],
    [{ kind: 'not-found', code: 'AB9' }, SCAN_ALERT_TOAST_MS, 6_000],
    [{ kind: 'unavailable', code: 'AB9' }, SCAN_ALERT_TOAST_MS, 6_000],
    [{ kind: 'loading', code: 'AB9' }, SCAN_ALERT_TOAST_MS, 6_000],
    [{ kind: 'update-failed', code: 'AB9' }, SCAN_ALERT_TOAST_MS, 6_000],
    [{ kind: 'add-failed', name: 'Shirt' }, SCAN_ALERT_TOAST_MS, 6_000],
    [{ kind: 'out-of-stock', name: 'Zebra', code: 'ZEB-1' }, SCAN_ALERT_TOAST_MS, 6_000],
    [{ kind: 'added', description: 'Shirt' }, SCAN_ADDED_TOAST_MS, 2_500],
  ] as const)('%j stays visible until its timeout', (toast, duration, expectedMs) => {
    expect(duration).toBe(expectedMs);
    const { result } = renderHook(() => useScanToast());
    expect(result.current.toast).toBeNull();
    act(() => { result.current.show(toast); });
    expect(result.current.toast).toEqual(toast);
    advance(duration - 1);
    expect(result.current.toast).toEqual(toast);
    advance(1);
    expect(result.current.toast).toBeNull();
  });

  it('a second show replaces the toast and restarts the wait', () => {
    const { result } = renderHook(() => useScanToast());
    act(() => { result.current.show({ kind: 'not-found', code: 'AB9' }); });
    advance(SCAN_ALERT_TOAST_MS - 1);
    act(() => { result.current.show({ kind: 'added', description: 'Shirt' }); });
    advance(SCAN_ADDED_TOAST_MS - 1);
    expect(result.current.toast).toEqual({ kind: 'added', description: 'Shirt' });
    advance(1);
    expect(result.current.toast).toBeNull();
  });

  it.each(['counting', 'paid', 'paying'] as const)('keeps the %s refusal for the alert duration', (kind) => {
    const { result } = renderHook(() => useScanToast());
    act(() => { result.current.show({ kind }); });
    advance(SCAN_ALERT_TOAST_MS - 1);
    expect(result.current.toast).toEqual({ kind });
    advance(1);
    expect(result.current.toast).toBeNull();
  });

  it('clear hides it at once', () => {
    const { result } = renderHook(() => useScanToast());
    act(() => { result.current.show({ kind: 'added', description: 'Shirt' }); });
    act(() => { result.current.clear(); });
    expect(result.current.toast).toBeNull();
    advance(SCAN_ADDED_TOAST_MS);
    expect(result.current.toast).toBeNull();
  });
});
