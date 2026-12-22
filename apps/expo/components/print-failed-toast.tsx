import { useRef, useState } from 'react';
import { View } from 'react-native';
import { Button, Text, Toast, ToastClose, ToastDescription, ToastTitle } from '@tallyui/components';
import { PRINT_FAILED, PRINT_UNCONFIRMED, printFailureText } from '../lib/print-failure';
import { printWindow } from '../lib/printing-settings';
import { WarningIcon } from './offline-toast';

type Print = () => void | Promise<void>;
type Retry = { onPress: () => void; disabled: boolean } | null;

export function useFailedPrint() {
  const [failure, setFailure] = useState<{ error: unknown; print: Print } | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const report = (error: unknown, print: Print) => setFailure({ error, print });
  const close = () => setFailure(null);
  const reprint = async () => {
    // Two taps can arrive before the disabled button renders.
    if (!failure || running.current) return;
    running.current = true;
    setBusy(true);
    try {
      await failure.print();
      setFailure(current => current === failure ? null : current);
    } catch (error) {
      setFailure(current => current === failure ? { error, print: failure.print } : current);
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  // printWindow would print the new cart.
  const retry = failure && failure.print !== printWindow ? { onPress: reprint, disabled: busy } : null;
  const line = failure && printFailureText(failure.error);
  const text = failure && (!retry || line === PRINT_FAILED) ? 'Open the order in Orders to print it again.' : line;
  return { text, retry, close, report };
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
