import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { Platform, View } from 'react-native';
import { Button, JsonTree, Text, Toast, ToastTitle } from '@tallyui/components';
import { recordJson, redactRecord } from '../lib/record-json';
import { WarningIcon } from './offline-toast';

// How long the copy error stays visible after the most recent failure.
export const RECORD_JSON_COPY_TOAST_MS = 3_000;

/** Copies JSON to the clipboard, on web only; `toast` says for a moment when a copy failed and is null otherwise. */
export function useJsonCopy(toastTestID: string): { copyText?: (text: string) => void; toast: JSX.Element | null } {
  const [copyFailure, setCopyFailure] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (!copyFailure) return;
    timer.current = setTimeout(() => setCopyFailure(0), RECORD_JSON_COPY_TOAST_MS);
    return () => clearTimeout(timer.current);
  }, [copyFailure]);
  function copyText(text: string): void {
    const showError = () => setCopyFailure(count => count + 1);
    try {
      void globalThis.navigator.clipboard.writeText(text).catch(showError);
    } catch {
      showError();
    }
  }
  return {
    copyText: Platform.OS === 'web' ? copyText : undefined,
    toast: copyFailure > 0 ? <Toast testID={toastTestID} accessibilityRole="alert" className="max-w-md justify-start gap-3 bg-background p-3 border-warning">
      <View pointerEvents="none" className="absolute inset-0 bg-warning/15" />
      <View className="text-warning"><WarningIcon size={24} /></View>
      <ToastTitle className="text-foreground">Could not copy</ToastTitle>
    </Toast> : null,
  };
}

export function RecordJsonView({ record, testID }: { record: unknown; testID: string }): JSX.Element {
  const value = useMemo(() => redactRecord(record), [record]);
  const [raw, setRaw] = useState(false);
  const { copyText, toast } = useJsonCopy(`${testID}-copy-error`);
  // On web each node copies to the clipboard, including the whole redacted record at the root; raw JSON stays selectable.
  return <>
    {raw ? <View className="rounded-md border border-border p-2">
      <Text testID={`${testID}-raw`} selectable className="font-mono text-xs text-foreground">{recordJson(record)}</Text>
    </View> : <JsonTree value={value} collapsed={1} testID={testID} copyOnHover copyText={copyText} />}
    {toast}
    <Button variant="ghost" size="sm" className="self-start" testID={`${testID}-mode`} onPress={() => setRaw(current => !current)}>
      <Text>{raw ? 'Show tree' : 'Show raw JSON'}</Text>
    </Button>
  </>;
}
