import { useEffect } from 'react';
import { Platform } from 'react-native';
import { RECEIPT_ZOOM_PRINT_RULES } from './receipt-zoom';

export const PAID_PANE_PRINT_MARK = 'paid';
const pane = `[data-print="${PAID_PANE_PRINT_MARK}"]`;

// The paid receipt scrolls on screen above the pinned footer bar; a print unclips that pane so the page holds the whole receipt.
export const PAID_PRINT_CSS = `@media print {
  [data-print="scroll"] { overflow: visible !important; height: auto !important; max-height: none !important; flex: none !important;
    border: 0 !important; background: none !important; padding: 0 !important; margin: 0 !important }
  body:has(${pane}):not(:has([data-print="receipt"])) *:not(:has(${pane})):not(${pane}):not(${pane} *) { display: none !important }
  /* The split's fractional flex-grow would leave the receipt at its screen share even with the summary hidden. */
  [data-testid="paid-layout-start"] { flex-grow: 1 !important }
  /* The paper has its own margins: the preview's wrapper and its scroller's content drop their screen padding, as in the Orders reprint. */
  ${pane} > :has(> [data-print="scroll"]) { padding: 0 !important }
  ${pane} [data-print="scroll"] > * { padding: 0 !important }
  ${RECEIPT_ZOOM_PRINT_RULES}
}`;

export function injectPaidPrintStyle(): void {
  if (Platform.OS !== 'web' || typeof document === 'undefined' || document.getElementById('paid-scroll-print-style')) return;
  const style = document.createElement('style');
  style.id = 'paid-scroll-print-style';
  style.textContent = PAID_PRINT_CSS;
  document.head.appendChild(style);
}

export function removePaidPrintStyle(): void {
  if (Platform.OS !== 'web' || typeof document === 'undefined') return;
  document.getElementById('paid-scroll-print-style')?.remove();
}

// Sale stays mounted under other areas, so the print rule must not outlive the focused paid screen.
export function usePaidPrintStyle(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    injectPaidPrintStyle();
    return removePaidPrintStyle;
  }, [active]);
}
