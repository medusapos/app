// Smallest size a cashier can pick, in percent.
export const RECEIPT_ZOOM_MIN = 10;
// Largest size a cashier can pick, in percent.
export const RECEIPT_ZOOM_MAX = 200;
// Distance between manual zoom stops, in percentage points.
export const RECEIPT_ZOOM_STEP = 10;

// `enlarge` also grows a receipt narrower than the pane, as v2's previews do; rounded down so it never overflows.
export function fittedZoomPercent(available: number, natural: number, enlarge = false): number {
  if (!(available > 0 && natural > 0)) return 100;
  return enlarge ? Math.min(RECEIPT_ZOOM_MAX, Math.floor(100 * available / natural)) : Math.round(100 * Math.min(1, available / natural));
}

export function stepReceiptZoom(shown: number, picked: boolean, direction: 1 | -1): number {
  const round = direction === 1 ? Math.floor : Math.ceil;
  const base = picked ? shown : round(shown / RECEIPT_ZOOM_STEP) * RECEIPT_ZOOM_STEP;
  return Math.max(RECEIPT_ZOOM_MIN, Math.min(RECEIPT_ZOOM_MAX, base + direction * RECEIPT_ZOOM_STEP));
}

export const canZoomIn = (shown: number) => shown < RECEIPT_ZOOM_MAX;
export const canZoomOut = (shown: number) => shown > RECEIPT_ZOOM_MIN;

export const RECEIPT_ZOOM_CONTROL = 'zoom-control';
export const RECEIPT_ZOOM_BOX = 'zoom-box';
export const RECEIPT_ZOOM_SCALE = 'zoom-scale';
export const RECEIPT_ZOOM_PRINT_RULES = `
  [data-print="${RECEIPT_ZOOM_CONTROL}"] { display: none !important }
  [data-print="${RECEIPT_ZOOM_BOX}"], [data-print="${RECEIPT_ZOOM_SCALE}"] {
    transform: none !important; width: auto !important; height: auto !important; overflow: visible !important;
    min-width: 0 !important; max-width: none !important; align-self: stretch !important;
  }`;
