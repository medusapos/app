import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { View } from 'react-native';
import { Button, Text, Toast, ToastClose, ToastTitle } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import type { MovementType } from '@tallyui/pos';
import { Portal } from '@tallyui/primitives';
import { useRegister } from '../lib/register-context';
import { undoErrorText } from '../lib/register-error-text';
import { CheckCircleIcon } from './customer-saved-toast';
import { WarningIcon } from './offline-toast';

// v2 uses the default 4 s for a recorded movement.
export const MOVEMENT_TOAST_MS = 4_000;
export function movementToastText(type: MovementType, amountMinor: number, currency: string, blind: boolean) {
  if (type === 'no_sale') return 'No sale';
  const name = type === 'paid_in' ? 'Paid in' : 'Paid out';
  return blind ? name : `${name} ${formatMoney({ currency, amount: amountMinor })}`;
}

// `retry` marks the warning for a drawer that stayed shut: it has no time limit.
type MovementNotice = { id: string | null; text: string; retry?: () => void };

export function useMovementToast() {
  const { register } = useRegister();
  const [toast, setToast] = useState<MovementNotice | null>(null);
  // The movement whose undo is under way, the newest one recorded (null once undone), and the one whose drawer kick runs.
  const pending = useRef<string | null>(null);
  const latest = useRef<string | null>(null);
  const kicking = useRef<string | null>(null);
  const show = useCallback((id: string, text: string) => { latest.current = id; setToast({ id, text }); }, []);
  const close = () => setToast(null);
  useEffect(() => {
    if (!toast || toast.retry) return;
    const timer = setTimeout(() => setToast(null), MOVEMENT_TOAST_MS);
    return () => clearTimeout(timer);
  }, [toast]);
  // Opens the drawer for a recorded movement and says how it went. Never rejects: the movement stands either way.
  const openDrawer = useCallback(async (id: string, text: string, kick: (onStart: () => void) => Promise<void>) => {
    if (kicking.current === id) return;
    kicking.current = id;
    let started = false;
    try {
      await kick(() => { started = true; });
      if (started) setToast(current => current?.id === id ? { id, text: `${text} · drawer opened` } : current);
    } catch {
      // Shown even when the first toast is gone, but not over a newer movement or an undone one.
      if (latest.current === id && pending.current !== id) {
        setToast({ id, text: `${text} · the drawer did not open`, retry: () => { void openDrawer(id, text, kick); } });
      }
    } finally {
      if (kicking.current === id) kicking.current = null;
    }
  }, []);
  // The register panel's own Undo comes through here too, so a late drawer result never brings an undone movement back.
  const voidMovement = useCallback(async (id: string) => {
    pending.current = id;
    try {
      const row = await register.actions.voidMovement(id);
      if (latest.current === id) latest.current = null;
      setToast(current => current?.id === id ? null : current);
      return row;
    } finally {
      if (pending.current === id) pending.current = null;
    }
  }, [register]);
  const undo = async () => {
    if (!toast || toast.id === null || pending.current === toast.id) return;
    try {
      await voidMovement(toast.id);
    } catch (error) {
      console.warn(error);
      setToast({ id: null, text: undoErrorText(error) });
    }
  };
  return { toast, show, openDrawer, voidMovement, undo, close };
}

export function MovementToast({ toast, undo, close }: { toast: MovementNotice; undo: () => void; close: () => void }) {
  const id = useId();
  const recorded = toast.id !== null && !toast.retry;
  const undoButton = <Button size="sm" testID="movement-toast-undo" onPress={undo}><Text>Undo</Text></Button>;
  return <Portal name={`movement-toast-${id}`}>
    <View pointerEvents="box-none" className="absolute inset-x-0 top-2 z-50 items-center px-2">
      <Toast testID="movement-toast" accessibilityLiveRegion={recorded ? 'polite' : undefined} accessibilityRole={recorded ? undefined : 'alert'}
        className={`max-w-md gap-3 bg-background p-3 pr-10 ${recorded ? 'border-success' : 'border-warning'}`}>
        <View pointerEvents="none" className={`absolute inset-0 ${recorded ? 'bg-success/15' : 'bg-warning/15'}`} />
        {recorded ? <View className="text-success"><CheckCircleIcon size={24} /></View> : <View className="text-warning"><WarningIcon size={24} /></View>}
        <View className="flex-1 gap-2">
          <ToastTitle className="text-foreground">{toast.text}</ToastTitle>
          {toast.retry && <View className="flex-row gap-2">
            <Button size="sm" testID="movement-toast-open-drawer" onPress={toast.retry}><Text>Open drawer</Text></Button>
            {undoButton}
          </View>}
        </View>
        {recorded && undoButton}
        <ToastClose accessibilityLabel="Close" testID="movement-toast-close" onPress={close} />
      </Toast>
    </View>
  </Portal>;
}
