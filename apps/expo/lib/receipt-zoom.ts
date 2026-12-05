import { useSyncExternalStore } from 'react';

// Smallest size a cashier can pick, in percent.
export const RECEIPT_ZOOM_MIN = 50;
// Largest size a cashier can pick, in percent.
export const RECEIPT_ZOOM_MAX = 200;
// Distance between manual zoom stops, in percentage points.
export const RECEIPT_ZOOM_STEP = 10;

export function fittedZoomPercent(available: number, natural: number): number {
  return available > 0 && natural > 0 ? Math.round(100 * Math.min(1, available / natural)) : 100;
}

export function stepReceiptZoom(shown: number, picked: boolean, direction: 1 | -1): number {
  const round = direction === 1 ? Math.floor : Math.ceil;
  const base = picked ? shown : round(shown / RECEIPT_ZOOM_STEP) * RECEIPT_ZOOM_STEP;
  return Math.max(RECEIPT_ZOOM_MIN, Math.min(RECEIPT_ZOOM_MAX, base + direction * RECEIPT_ZOOM_STEP));
}

export const canZoomIn = (shown: number) => shown < RECEIPT_ZOOM_MAX;
export const canZoomOut = (shown: number) => shown > RECEIPT_ZOOM_MIN;

let picked: number | null = null;
const listeners = new Set<() => void>();
function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}
export const getReceiptZoom = () => picked;
export function setReceiptZoom(percent: number | null) {
  picked = percent;
  listeners.forEach((notify) => notify());
}
export function useReceiptZoom(): number | null {
  return useSyncExternalStore(subscribe, getReceiptZoom, getReceiptZoom);
}

export const RECEIPT_ZOOM_CONTROL = 'zoom-control';
export const RECEIPT_ZOOM_BOX = 'zoom-box';
export const RECEIPT_ZOOM_SCALE = 'zoom-scale';
export const RECEIPT_ZOOM_PRINT_RULES = `
  [data-print="${RECEIPT_ZOOM_CONTROL}"] { display: none !important }
  [data-print="${RECEIPT_ZOOM_BOX}"], [data-print="${RECEIPT_ZOOM_SCALE}"] {
    transform: none !important; width: auto !important; height: auto !important; overflow: visible !important;
    min-width: 0 !important; max-width: none !important; align-self: stretch !important;
  }`;
