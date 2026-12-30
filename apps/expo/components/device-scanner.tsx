import { useMemo, type ReactNode } from 'react';
import { Platform } from 'react-native';
import type { BarcodeScanningSettingsProps } from '@tallyui/components';
import { ScanHubProvider, useDeviceScanControls, type DeviceScannerErrorHandler, type HidLike, type SerialLike } from '@tallyui/pos';
import { heldSettings } from '../lib/held-settings';
import { forgetScannerProfile, scannerProfileStoreFor, useScannerProfiles } from '../lib/scanner-profiles';
import { useScannerSettings } from '../lib/scanner-settings';
import { defaultStorage } from '../lib/session';
import { useSession } from '../lib/session-context';

// The cashier closing the browser's chooser is not a failure.
const onError: DeviceScannerErrorHandler = (error, { cancelled }) => {
  if (!cancelled) console.warn('Scanner connection failed:', error);
};

// MedusaPOS's barcode scanner page, which v2's "Scanner setup guide" link opens (pinned by medusapos/web#306).
export const SCANNER_GUIDE_URL = 'https://medusapos.com/docs/barcode-scanners';

// As offline-toast.tsx opens its help: a new browser tab on web, the system browser on native (expo-linking on demand).
function openScannerGuide(): void {
  if (Platform.OS === 'web') window.open(SCANNER_GUIDE_URL, '_blank', 'noopener,noreferrer');
  else void import('expo-linking').then((Linking) => Linking.openURL(SCANNER_GUIDE_URL))
    .catch((error) => console.warn('Failed to open scanner guide URL:', error));
}

/** TallyUI's app-scoped scan hub and direct (WebHID, Web Serial) connections, on the till's scanner settings.
 * `hid` and `serial` default to the browser's (absent on native); they are props for tests. */
export function DeviceScannerProvider({ children, hid, serial }: { children: ReactNode; hid?: HidLike; serial?: SerialLike }) {
  const { session } = useSession();
  const { settings } = useScannerSettings(defaultStorage(), session?.baseUrl ?? '', session?.email ?? '');
  const profiles = useMemo(() => scannerProfileStoreFor(heldSettings), []);
  return <ScanHubProvider profiles={profiles} settings={{ prefix: settings.prefix, suffix: settings.suffix, minChars: settings.minChars }}
    onError={onError} {...(hid ? { hid } : {})} {...(serial ? { serial } : {})}>{children}</ScanHubProvider>;
}

/** Settings > Scanner's "Direct connection" (v2's advanced connect) and Scanner setup guide link: web only, where WebHID or Web Serial exists. */
export function useScannerInputSources(): NonNullable<BarcodeScanningSettingsProps['inputSources']> {
  const controls = useDeviceScanControls();
  const { hid, serial } = controls;
  const profiles = useScannerProfiles(heldSettings);
  async function remove(deviceKey: string) {
    const holder = [hid, serial].find((control) => control.connectedDeviceKey === deviceKey);
    if (holder) await holder.disconnect();
    forgetScannerProfile(heldSettings, deviceKey);
  }
  return { profiles, controls, onRemove: (profile) => remove(profile.deviceKey),
    onAddProfile: (profile) => scannerProfileStoreFor(heldSettings).save(profile), onOpenGuide: openScannerGuide };
}
