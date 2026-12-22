import { View } from 'react-native';
import { Toast, ToastDescription, ToastTitle } from '@tallyui/components';
import { WarningIcon } from './offline-toast';

export function RefreshFailedToast({ testID, title, description }: { testID: string; title: string; description: string }) {
  return <Toast testID={testID} accessibilityRole="alert" className="max-w-md gap-3 bg-background p-3 border-warning">
    <View pointerEvents="none" className="absolute inset-0 bg-warning/15" />
    <View className="text-warning"><WarningIcon size={24} /></View>
    <View className="flex-1">
      <ToastTitle className="text-foreground">{title}</ToastTitle>
      <ToastDescription className="text-foreground">{description}</ToastDescription>
    </View>
  </Toast>;
}
