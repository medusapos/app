import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { View } from 'react-native';
import { Button, Text, Toast, ToastClose, ToastTitle } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import type { MovementType } from '@tallyui/pos';
import { Portal } from '@tallyui/primitives';
import { useRegister } from '../lib/register-context';
import { CheckCircleIcon } from './customer-saved-toast';
import { WarningIcon } from './offline-toast';

// v2 uses the default 4 s for a recorded movement.
export const MOVEMENT_TOAST_MS = 4_000;
export function movementToastText(type: MovementType, amountMinor: number, currency: string, blind: boolean) {
  if (type === 'no_sale') return 'No sale';
  const name = type === 'paid_in' ? 'Paid in' : 'Paid out';
  return blind ? name : `${name} ${formatMoney({ currency, amount: amountMinor })}`;
}

type MovementNotice = { id: string | null; text: string };

export function useMovementToast() {
  const { register } = useRegister();
  const [toast, setToast] = useState<MovementNotice | null>(null);
  const pending = useRef<MovementNotice | null>(null);
  const show = useCallback((id: string, text: string) => setToast({ id, text }), []);
  const close = () => setToast(null);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), MOVEMENT_TOAST_MS);
    return () => clearTimeout(timer);
  }, [toast]);
  const undo = async () => {
    if (!toast || toast.id === null || pending.current === toast) return;
    pending.current = toast;
    try {
      await register.actions.voidMovement(toast.id);
      setToast(current => current === toast ? null : current);
    } catch (error) {
      console.warn(error);
      const message = error && typeof error === 'object' && 'message' in error ? error.message : String(error);
      setToast({ id: null, text: `The movement could not be undone: ${message}` });
    } finally {
      if (pending.current === toast) pending.current = null;
    }
  };
  return { toast, show, undo, close };
}

export function MovementToast({ toast, undo, close }: { toast: MovementNotice; undo: () => void; close: () => void }) {
  const id = useId();
  const recorded = toast.id !== null;
  return <Portal name={`movement-toast-${id}`}>
    <View pointerEvents="box-none" className="absolute inset-x-0 top-2 z-50 items-center px-2">
      <Toast testID="movement-toast" accessibilityLiveRegion={recorded ? 'polite' : undefined} accessibilityRole={recorded ? undefined : 'alert'}
        className={`max-w-md gap-3 bg-background p-3 pr-10 ${recorded ? 'border-success' : 'border-warning'}`}>
        <View pointerEvents="none" className={`absolute inset-0 ${recorded ? 'bg-success/15' : 'bg-warning/15'}`} />
        {recorded ? <View className="text-success"><CheckCircleIcon size={24} /></View> : <View className="text-warning"><WarningIcon size={24} /></View>}
        <View className="flex-1"><ToastTitle className="text-foreground">{toast.text}</ToastTitle></View>
        {recorded && <Button size="sm" testID="movement-toast-undo" onPress={undo}><Text>Undo</Text></Button>}
        <ToastClose accessibilityLabel="Close" testID="movement-toast-close" onPress={close} />
      </Toast>
    </View>
  </Portal>;
}
