// v2's "✓ Register open · float €x" (row 09b): after this device opens the register, the float it opened with.
import { useCallback, useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { Circle, Path } from 'react-native-svg';
import { createSvgIcon, Toast, ToastTitle } from '@tallyui/components';

// How long the open toast stays (the scan toast's wait).
export const REGISTER_OPEN_TOAST_MS = 3_000;
/** The shown float (formatted), or null; `show` replaces it and restarts the wait. */
export function useRegisterOpenToast(status: string | undefined): { float: string | null; show: (float: string) => void; hide: () => void } {
  const [float, setFloat] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const seenOpen = useRef(false);
  const show = useCallback((next: string) => {
    seenOpen.current = false;
    clearTimeout(timer.current);
    setFloat(next);
    timer.current = setTimeout(() => setFloat(null), REGISTER_OPEN_TOAST_MS);
  }, []);
  const hide = useCallback(() => { clearTimeout(timer.current); setFloat(null); }, []);
  // A19: opening resolves before the live session arrives; it may then close within the toast's 3 s.
  useEffect(() => {
    if (float === null) return;
    if (status === 'open') seenOpen.current = true;
    else if (seenOpen.current) hide();
  }, [float, status, hide]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return { float, show, hide };
}
const CheckCircleIcon = createSvgIcon('CheckCircleIcon', () => <><Circle cx="12" cy="12" r="10" /><Path d="m9 12 2 2 4-4" /></>);
export function RegisterOpenToast({ float }: { float: string }) {
  // An opaque surface with a tone layer, as the scan toast.
  return (
    <Toast testID="register-open-toast" accessibilityLiveRegion="polite" className="max-w-md gap-3 border-success bg-background p-3">
      <View pointerEvents="none" className="absolute inset-0 bg-success/15" />
      <View className="text-success"><CheckCircleIcon size={24} /></View>
      <ToastTitle className="flex-1 text-foreground">{`Register open · float ${float}`}</ToastTitle>
    </Toast>
  );
}
