import { useEffect, useMemo, useRef, useState } from 'react';
import { View } from 'react-native';
import { Button, Text, Toast, ToastClose, ToastTitle } from '@tallyui/components';
import type { SaleRemoval, useSale } from '@tallyui/pos';
import { CheckCircleIcon } from './customer-saved-toast';
import { WarningIcon } from './offline-toast';

type Sale = ReturnType<typeof useSale>;
// v2 sets no duration on this toast: sonner's default 4 s
export const REMOVED_TOAST_MS = 4_000;
// v2: pos.removed_from_cart (core.json:1136)
export const removedFromCartText = (name: string): string => `${name} removed from cart`;
export const DISCOUNT_REMOVED_TEXT = 'Discount removed'; // v2 core.json:1191
export const COUPON_REMOVED_TEXT = 'Coupon removed'; // v2 core.json:1186
export type RemovedToastState = { kind: 'removed'; name: string; removal: SaleRemoval } | { kind: 'refused'; text: string } | { kind: 'message'; text: string };

export function useRemovedFromCart(sale: Sale) {
  const [toast, setToast] = useState<RemovedToastState | null>(null);
  const latest = useRef(sale);
  latest.current = sale;
  const close = () => setToast(null);
  useEffect(() => { setToast(null); }, [sale.order.id]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), REMOVED_TOAST_MS);
    return () => clearTimeout(timer);
  }, [toast]);

  const wrapped = useMemo((): Sale => {
    function track<Result>(kind: SaleRemoval['kind'], id: string, change: () => Result): Result {
      const removal = sale.removal(kind, id);
      const result = change();
      if (removal && sale.removal(kind, id) === null) setToast({ kind: 'removed', name: removal.item.name, removal });
      return result;
    }
    return { ...sale,
      remove: (id) => track('line', id, () => sale.remove(id)),
      removeFee: (id) => track('fee', id, () => sale.removeFee(id)),
      removeShipping: (id) => track('shipping', id, () => sale.removeShipping(id)),
      removeDiscount: (id) => {
        const hadDiscount = sale.order.discounts.some(discount => discount.id === id);
        sale.removeDiscount(id);
        if (hadDiscount) setToast({ kind: 'message', text: DISCOUNT_REMOVED_TEXT });
      },
      removeCoupon: (code) => {
        const refusal = sale.removeCoupon(code);
        if (refusal === null) setToast({ kind: 'message', text: COUPON_REMOVED_TEXT });
        return refusal;
      },
      setQuantity: (id, quantity) => quantity <= 0 ? track('line', id, () => sale.setQuantity(id, quantity)) : sale.setQuantity(id, quantity),
    };
  }, [sale]);
  const undo = () => {
    if (toast?.kind !== 'removed') return;
    const refusal = latest.current.restore(toast.removal);
    if (refusal === null) close();
    else setToast({ kind: 'refused', text: refusal });
  };
  return { sale: wrapped, toast, undo, close };
}

export function RemovedToast({ toast, onUndo, onClose }: { toast: RemovedToastState; onUndo: () => void; onClose: () => void }) {
  const removed = toast.kind === 'removed';
  const success = toast.kind !== 'refused';
  return <Toast testID="removed-toast" accessibilityLiveRegion={success ? 'polite' : undefined} accessibilityRole={success ? undefined : 'alert'}
    className={`max-w-md gap-3 bg-background p-3 pr-10 ${success ? 'border-success' : 'border-warning'}`}>
    <View pointerEvents="none" className={`absolute inset-0 ${success ? 'bg-success/15' : 'bg-warning/15'}`} />
    {success ? <View className="text-success"><CheckCircleIcon size={24} /></View> : <View className="text-warning"><WarningIcon size={24} /></View>}
    <View className="flex-1"><ToastTitle className="text-foreground">{removed ? removedFromCartText(toast.name) : toast.text}</ToastTitle></View>
    {removed && <Button size="sm" variant="default" testID="removed-toast-undo" onPress={onUndo}><Text>Undo</Text></Button>}
    <ToastClose accessibilityLabel="Close" testID="removed-toast-close" onPress={onClose} />
  </Toast>;
}
