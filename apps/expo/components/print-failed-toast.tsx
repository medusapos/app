import { useState } from 'react';
import { View } from 'react-native';
import { Button, Text, Toast, ToastClose, ToastDescription, ToastTitle } from '@tallyui/components';
import { PRINT_UNCONFIRMED, printFailureText } from '../lib/print-failure';
import { WarningIcon } from './offline-toast';

type Retry = { onPress: () => void } | null;

export function useFailedPrint() {
  const [failure, setFailure] = useState<{ error: unknown; saleId: string } | null>(null);
  const report = (error: unknown, saleId: string) => setFailure({ error, saleId });
  const close = () => setFailure(null);
  return { text: failure && printFailureText(failure.error), saleId: failure?.saleId, close, report };
}

export function PrintFailedToast({ text, retry, close, testIDs }: {
  text: string;
  retry: Retry;
  close: () => void;
  testIDs?: { toast: string; description: string; close: string };
}) {
  return <Toast testID={testIDs?.toast ?? 'print-failed-toast'} accessibilityRole="alert" className="max-w-md gap-3 border-warning bg-background p-3 pr-10">
    <View pointerEvents="none" className="absolute inset-0 bg-warning/15" />
    <View className="text-warning"><WarningIcon size={24} /></View>
    <View className="flex-1">
      <ToastTitle className="text-foreground">{text === PRINT_UNCONFIRMED ? 'Print not confirmed' : "Receipt didn't print"}</ToastTitle>
      <ToastDescription testID={testIDs?.description} className="text-foreground">{text}</ToastDescription>
    </View>
    {retry && <Button size="sm" variant="default" testID="print-failed-reprint" {...retry}><Text>Reprint</Text></Button>}
    <ToastClose accessibilityLabel="Close" testID={testIDs?.close ?? 'print-failed-close'} onPress={close} />
  </Toast>;
}
