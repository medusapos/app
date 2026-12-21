import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { Toast, ToastDescription, ToastTitle } from '@tallyui/components';
import type { PosOrder } from '@tallyui/pos';
import { CheckCircleIcon } from './customer-saved-toast';

// Match the other passing success messages on the till.
export const SALE_DONE_TOAST_MS = 3_000;
// Like v2, don't announce an offline or parked sale that only reaches the store later.
export const SALE_DONE_WATCH_MS = 60_000;
// v2's pos_checkout.payment_completed_for_order (core.json:1272).
export const saleDoneText = (displayId: string) => `Payment completed for order #${displayId}`;

export function useSaleDoneToast(recent: readonly Pick<PosOrder, 'id' | 'serverRefs'>[]) {
  const [pending, setPending] = useState<{ id: string; until: number } | null>(null);
  const [text, setText] = useState<string | null>(null);
  const displayId = pending && recent.find(order => order.id === pending.id)?.serverRefs?.displayId;
  useEffect(() => {
    if (!pending) return;
    const remaining = pending.until - Date.now();
    if (remaining <= 0 || displayId) {
      if (remaining > 0 && displayId) setText(saleDoneText(displayId));
      setPending(null);
      return;
    }
    const timer = setTimeout(() => setPending(null), remaining);
    return () => clearTimeout(timer);
  }, [pending, displayId]);
  useEffect(() => {
    if (text === null) return;
    const timer = setTimeout(() => setText(null), SALE_DONE_TOAST_MS);
    return () => clearTimeout(timer);
  }, [text]);
  const watch = (posOrderId: string) => {
    setText(null);
    setPending({ id: posOrderId, until: Date.now() + SALE_DONE_WATCH_MS });
  };
  const clear = () => { setPending(null); setText(null); };
  return { text, watch, clear };
}

export function SaleDoneToast({ text, detail, testID = 'sale-done-toast' }: { text: string; detail?: string; testID?: string }) {
  return <Toast testID={testID} accessibilityLiveRegion="polite"
    className="max-w-md gap-3 border-success bg-background p-3">
    <View pointerEvents="none" className="absolute inset-0 bg-success/15" />
    <View className="text-success"><CheckCircleIcon size={24} /></View>
    <View className="flex-1">
      <ToastTitle className="text-foreground">{text}</ToastTitle>
      {detail && <ToastDescription className="text-foreground">{detail}</ToastDescription>}
    </View>
  </Toast>;
}
