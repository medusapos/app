import { useMemo, type ReactNode } from 'react';
import type { BarcodeScanningSettingsProps } from '@tallyui/components';
import { ScanHubProvider, useDeviceScanControls, type DeviceScannerErrorHandler, type HidLike, type SerialLike } from '@tallyui/pos';
import { forgetScannerProfile, scannerProfileStoreFor, useScannerProfiles } from '../lib/scanner-profiles';
import { useScannerSettings } from '../lib/scanner-settings';
import { defaultStorage } from '../lib/session';
import { useSession } from '../lib/session-context';

// The cashier closing the browser's chooser is not a failure.
const onError: DeviceScannerErrorHandler = (error, { cancelled }) => {
  if (!cancelled) console.warn('Scanner connection failed:', error);
};

/** TallyUI's app-scoped scan hub and direct (WebHID, Web Serial) connections, on the till's scanner settings.
 * `hid` and `serial` default to the browser's (absent on native); they are props for tests. */
export function DeviceScannerProvider({ children, hid, serial }: { children: ReactNode; hid?: HidLike; serial?: SerialLike }) {
  const { session } = useSession();
  const { settings } = useScannerSettings(defaultStorage(), session?.baseUrl ?? '');
  const profiles = useMemo(() => scannerProfileStoreFor(defaultStorage()), []);
  return <ScanHubProvider profiles={profiles} settings={{ prefix: settings.prefix, suffix: settings.suffix, minChars: settings.minChars }}
    onError={onError} {...(hid ? { hid } : {})} {...(serial ? { serial } : {})}>{children}</ScanHubProvider>;
}

/** Settings > Scanner's "Direct connection" (v2's advanced connect): web only, where WebHID or Web Serial exists. */
export function useScannerInputSources(): NonNullable<BarcodeScanningSettingsProps['inputSources']> {
  const controls = useDeviceScanControls();
  const { hid, serial } = controls;
  const profiles = useScannerProfiles(defaultStorage());
  async function remove(deviceKey: string) {
    const holder = [hid, serial].find((control) => control.connectedDeviceKey === deviceKey);
    if (holder) await holder.disconnect();
    forgetScannerProfile(defaultStorage(), deviceKey);
  }
  return { profiles, controls, onRemove: (profile) => remove(profile.deviceKey),
    onAddProfile: (profile) => scannerProfileStoreFor(defaultStorage()).save(profile) };
}
