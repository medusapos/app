import { useEffect, useSyncExternalStore } from 'react';
import { View } from 'react-native';
import { Toast, ToastClose, ToastDescription, ToastTitle } from '@tallyui/components';
import { settingNotSaved } from '../lib/held-settings';
import { CUSTOMER_SAVED_TOAST_MS } from './customer-saved-toast';
import { WarningIcon } from './offline-toast';

/** v2's "Failed to save the … settings". `top`: the edge the device keeps (its status bar). */
export function SettingNotSavedToast({ top }: { top: number }) {
  const notice = useSyncExternalStore(settingNotSaved.subscribe, settingNotSaved.get, settingNotSaved.get);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(settingNotSaved.clear, CUSTOMER_SAVED_TOAST_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  if (!notice) return null;
  // Above the dialogs' and sheets' z-50: the refused switch is usually in one.
  return <View pointerEvents="box-none" dataSet={{ print: 'hide' }} className="absolute inset-x-0 z-[60] items-center px-2" style={{ top: top + 8 }}>
    <Toast testID="setting-not-saved-toast" accessibilityRole="alert" className="max-w-md gap-3 border-destructive bg-background p-3 pr-10">
      <View pointerEvents="none" className="absolute inset-0 bg-destructive/15" />
      <View className="text-destructive"><WarningIcon size={24} /></View>
      <View className="flex-1">
        <ToastTitle className="text-foreground">{"Couldn't save this setting"}</ToastTitle>
        <ToastDescription className="text-foreground">{"It works until the app closes or reloads. This device's storage is full or blocked."}</ToastDescription>
      </View>
      <ToastClose accessibilityLabel="Close" testID="setting-not-saved-close" onPress={settingNotSaved.clear} />
    </Toast>
  </View>;
}
