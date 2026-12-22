import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { View } from 'react-native';
import { AlertTriangleIcon, Toast, ToastTitle } from '@tallyui/components';
import { Portal } from '@tallyui/primitives';
import { CheckCircleIcon } from './customer-saved-toast';

export const REFUND_PROCESSED_TOAST_MS = 3_000;
/** v2's `orders.refund_processed`. */
export const refundProcessedText = (amount: string) => `Refund of ${amount} processed`;

export function useRefundProcessedToast(testID?: string) {
  const [text, setText] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    setText(null);
  }, []);
  const show = useCallback((next: string) => {
    if (timer.current !== null) clearTimeout(timer.current);
    setText(next);
    timer.current = setTimeout(() => { timer.current = null; setText(null); }, REFUND_PROCESSED_TOAST_MS);
  }, []);
  useEffect(() => () => { if (timer.current !== null) clearTimeout(timer.current); }, []);
  return { text, show, clear, testID };
}

export function RefundProcessedToast({ text, testID = 'order-refund-processed-toast', tone = 'success' }: {
  text: string; testID?: string; tone?: 'success' | 'error';
}) {
  const id = useId();
  const error = tone === 'error';
  const Icon = error ? AlertTriangleIcon : CheckCircleIcon;
  return <Portal name={`refund-processed-toast-${id}`}>
    <View pointerEvents="box-none" className="absolute inset-x-0 top-2 z-50 items-center px-2">
      <Toast testID={testID} accessibilityLiveRegion={error ? 'assertive' : 'polite'}
        className={`max-w-md gap-3 ${error ? 'border-destructive' : 'border-success'} bg-background p-3`}>
        <View pointerEvents="none" className={`absolute inset-0 ${error ? 'bg-destructive/15' : 'bg-success/15'}`} />
        <View className={error ? 'text-destructive' : 'text-success'}><Icon size={24} /></View>
        <View className="flex-1"><ToastTitle className="text-foreground">{text}</ToastTitle></View>
      </Toast>
    </View>
  </Portal>;
}
