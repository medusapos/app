import { useCallback, useRef, useState } from 'react';
import { View } from 'react-native';
import { Toast, ToastClose, ToastDescription, ToastTitle } from '@tallyui/components';
import type { OnDrawerKick } from '../lib/thermal-printing';
import { WarningIcon } from './warning-icon';

/** Why the last sale's drawer kick failed, until the cashier closes it or a later kick starts. */
export function useFailedDrawer() {
  const [reason, setReason] = useState<string | null>(null);
  const kicks = useRef(0);
  const onKick = useCallback<OnDrawerKick>(() => {
    const kick = ++kicks.current;
    setReason(null);
    // A silent printer fails only after seconds; by then a later sale may have opened the drawer.
    return (failure) => { if (kick === kicks.current) setReason(failure); };
  }, []);
  return { reason, onKick, close: () => setReason(null) };
}

/** A printer that didn't answer may still have opened the drawer, and there is nothing here to try again with. */
export function DrawerFailedToast({ reason, close }: { reason: string; close: () => void }) {
  return <Toast testID="drawer-failed-toast" accessibilityRole="alert" className="max-w-md gap-3 border-warning bg-background p-3 pr-10">
    <View pointerEvents="none" className="absolute inset-0 bg-warning/15" />
    <View className="text-warning"><WarningIcon size={24} /></View>
    <View className="flex-1">
      <ToastTitle className="text-foreground">Check the cash drawer</ToastTitle>
      <ToastDescription className="text-foreground">{`It may not have opened. ${reason.replace(/, then try again\.$/, '.')}`}</ToastDescription>
    </View>
    <ToastClose accessibilityLabel="Close" testID="drawer-failed-close" onPress={close} />
  </Toast>;
}
