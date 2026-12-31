// v2's scan toasts: Sale's "Added to cart" and "Barcode not found" (02f.3), and Products' "Barcode scanned" (12.13).
import { useCallback, useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { Circle, Path } from 'react-native-svg';
import { Button, createSvgIcon, InfoCircleIcon, Text, Toast, ToastDescription, ToastTitle } from '@tallyui/components';
import type { VariantSummary } from '@tallyui/core';
import { PRODUCTS_SCAN_MATCHES } from '../lib/products-area';
import type { SyncState } from '../lib/use-replicated-products';
import { WarningIcon } from './offline-toast';
import { COUNTING_DRAWER } from './price-check-banner';

// How long the Products area's Barcode scanned toast stays.
export const SCAN_TOAST_MS = 3_000;
// v2's use-scan-feedback.ts SUCCESS_DURATION for successful Sale scans.
export const SCAN_ADDED_TOAST_MS = 2_500;
// v2's use-scan-feedback.ts ALERT_DURATION for refused or unmatched Sale scans.
export const SCAN_ALERT_TOAST_MS = 6_000;
// v2 core.json: pos_products.scan_paid_refund_instead.
export const SCAN_PAID_REFUSED = 'This sale is already paid. Refund it to change its items.';
// v2's tender-scans.tsx: a scan during payment adds nothing (DEMO-PARITY K7) and says so.
export const SCAN_PAYING_REFUSED = 'Finish or cancel the payment to add items.';
// v2's ADDED_TO_CART_DURATION for product tile taps.
export const ADDED_TO_CART_TOAST_MS = 4_000;

export type ScanToastState = { kind: 'added'; description: string } | { kind: 'not-found'; code: string }
  | { kind: 'add-failed'; name: string; reason?: string }
  | { kind: 'unavailable' | 'loading' | 'update-failed'; code: string }
  | { kind: 'counting' } | { kind: 'paid' } | { kind: 'paying' }
  | { kind: 'several'; count: number; code: string }
  | { kind: 'out-of-stock'; name: string; code: string }
  | { kind: 'tapped'; name: string; count: number }
  | { kind: 'too-short'; code: string; minChars: number }
  | { kind: 'scanned'; code: string; count: number };

// What the Sale can say about a code it didn't find, by the state of its product updates.
const SCAN_MISS_KIND = { synced: 'not-found', offline: 'unavailable', connecting: 'loading', syncing: 'loading', error: 'update-failed' } as const;
export const scanMiss = (pullState: SyncState, code: string): ScanToastState => ({ kind: SCAN_MISS_KIND[pullState], code });

/**
 * The added toast's second line: the product name, then " · " and the variant's label when it has one — its option
 * values (v2's "XS, Gray"), else its title when the product has more than one variant (a Medusa product with one
 * variant has no label worth showing).
 */
export function scanAddedDescription(name: string, variant: VariantSummary, variantCount: number): string {
  const options = Object.values(variant.options ?? {});
  const label = options.length ? options.join(', ') : variantCount > 1 ? variant.title?.trim() : undefined;
  return label ? `${name} · ${label}` : name;
}

/** `show` replaces the current toast and restarts its wait; `clear` hides it at once. */
export function useScanToast() {
  const [toast, setToast] = useState<ScanToastState | null>(null);
  const tapCount = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clear = useCallback(() => { clearTimeout(timer.current); tapCount.current = 0; setToast(null); }, []);
  const show = useCallback((next: ScanToastState) => {
    clearTimeout(timer.current);
    tapCount.current = next.kind === 'tapped' ? next.count : 0;
    setToast(next);
    const wait = { tapped: ADDED_TO_CART_TOAST_MS, added: SCAN_ADDED_TOAST_MS, scanned: SCAN_TOAST_MS,
      counting: SCAN_ALERT_TOAST_MS, paid: SCAN_ALERT_TOAST_MS, paying: SCAN_ALERT_TOAST_MS,
      several: SCAN_ALERT_TOAST_MS,
      unavailable: SCAN_ALERT_TOAST_MS, loading: SCAN_ALERT_TOAST_MS, 'update-failed': SCAN_ALERT_TOAST_MS, 'add-failed': SCAN_ALERT_TOAST_MS,
      'too-short': SCAN_ALERT_TOAST_MS,
      'not-found': SCAN_ALERT_TOAST_MS, 'out-of-stock': SCAN_ALERT_TOAST_MS }[next.kind];
    timer.current = setTimeout(clear, wait);
  }, [clear]);
  const tapped = (name: string) => show({ kind: 'tapped', name, count: tapCount.current + 1 });
  useEffect(() => () => clearTimeout(timer.current), []);
  return { toast, show, clear, tapped };
}

const CheckCircleIcon = createSvgIcon('CheckCircleIcon', () => <>
  <Circle cx="12" cy="12" r="10" />
  <Path d="m9 12 2 2 4-4" />
</>);

export function ScanToast({ toast, onViewStatus }: { toast: ScanToastState; onViewStatus?: () => void }) {
  const pointerEvents = toast.kind === 'tapped' ? 'none' : undefined;
  const success = toast.kind === 'tapped' || toast.kind === 'added' || (toast.kind === 'scanned' && toast.count > 0);
  const info = toast.kind === 'counting';
  const unavailable = toast.kind === 'unavailable' || toast.kind === 'update-failed';
  const destructive = unavailable || toast.kind === 'add-failed';
  // An opaque surface with a tone layer on it, as the offline toast: it floats over the till, which must not show through.
  return <Toast testID="scan-toast" {...(success || info ? { accessibilityLiveRegion: 'polite' as const } : { accessibilityRole: 'alert' as const })}
    pointerEvents={pointerEvents} className={`max-w-md gap-3 bg-background p-3 ${info ? 'border-border' : success ? 'border-success' : destructive ? 'border-destructive' : 'border-warning'} ${toast.kind === 'tapped' ? 'pointer-events-none' : ''}`}>
    <View pointerEvents="none" className={`absolute inset-0 ${info ? 'bg-muted' : success ? 'bg-success/15' : destructive ? 'bg-destructive/15' : 'bg-warning/15'}`} />
    {success ? <View pointerEvents={pointerEvents} className="text-success"><CheckCircleIcon pointerEvents={pointerEvents} size={24} /></View>
      : info ? <View className="text-foreground"><InfoCircleIcon size={24} /></View>
      : <View className={destructive ? 'text-destructive' : 'text-warning'}><WarningIcon size={24} /></View>}
    <View pointerEvents={pointerEvents} className="flex-1">
      <ToastTitle pointerEvents={pointerEvents} className="text-foreground">{toast.kind === 'tapped' ? (toast.count <= 1 ? `${toast.name} added to cart` : `${toast.count} items added to cart`)
        : info ? COUNTING_DRAWER : toast.kind === 'paid' ? SCAN_PAID_REFUSED : toast.kind === 'paying' ? SCAN_PAYING_REFUSED
        : toast.kind === 'several' ? 'Several matches'
        : toast.kind === 'add-failed' ? "Couldn't add to cart"
        : unavailable ? 'Scanning unavailable'
        : toast.kind === 'loading' ? 'Products are still loading'
        : toast.kind === 'out-of-stock' ? `${toast.name} out of stock`
        : toast.kind === 'scanned' || toast.kind === 'too-short' ? `Barcode scanned: ${toast.code}` : success ? 'Added to cart' : 'Barcode not found'}</ToastTitle>
      {toast.kind !== 'tapped' && !info && toast.kind !== 'paid' && toast.kind !== 'paying' && <ToastDescription className="text-foreground">{toast.kind === 'scanned' ? PRODUCTS_SCAN_MATCHES(toast.count)
        : toast.kind === 'several' ? `${PRODUCTS_SCAN_MATCHES(toast.count)} — ${toast.code}`
        : toast.kind === 'too-short' ? `Barcode must be at least ${toast.minChars} characters long`
        : toast.kind === 'add-failed' ? (toast.reason ? `${toast.name} — ${toast.reason}` : toast.name)
        : toast.kind === 'loading' ? `${toast.code} — not on this device yet. Scan it again in a moment`
        : toast.kind === 'update-failed' ? `${toast.code} — Not on this device, and the last product update failed`
        : unavailable ? `${toast.code} — Not on this device, and the store can’t be searched while offline`
        : toast.kind === 'added' ? toast.description : toast.kind === 'out-of-stock' ? toast.code : `${toast.code} — not in this store`}</ToastDescription>}
    </View>
    {unavailable && onViewStatus && <Button size="sm" variant="outline" testID="scan-toast-view-status" onPress={onViewStatus}>
      <Text>View status</Text>
    </Button>}
  </Toast>;
}
