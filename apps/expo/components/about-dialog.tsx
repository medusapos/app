import { useEffect } from 'react';
import { Platform, View } from 'react-native';
import { Path } from 'react-native-svg';
import { Button, createSvgIcon, Dialog, DialogContent, DialogTitle, Text } from '@tallyui/components';
import { version as appVersion } from '../package.json';
import { refreshPluginSummary, usePluginSummary } from '../lib/plugin-summary';
import type { Session } from '../lib/session';

// The releases list, not a version's tag, so a build ahead of its last release still lands on a real page.
export const RELEASE_NOTES_URL = 'https://github.com/medusapos/app/releases';

// Tabler's `world`, v2's Release Notes glyph.
const WorldIcon = createSvgIcon('WorldIcon', () => <><Path d="M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0" />
  <Path d="M3.6 9h16.8" /><Path d="M3.6 15h16.8" /><Path d="M11.5 3a17 17 0 0 0 0 18" /><Path d="M12.5 3a17 17 0 0 1 0 18" /></>);

// Opened the way openMedusaAdmin does: expo-linking only on demand, as a static import breaks every vitest file without its mock.
function openReleaseNotes(): void {
  if (Platform.OS === 'web') window.open(RELEASE_NOTES_URL, '_blank', 'noopener,noreferrer');
  else void import('expo-linking').then((Linking) => Linking.openURL(RELEASE_NOTES_URL))
    .catch((error) => console.warn('Failed to open release notes:', error));
}

const PLATFORM_NAMES: Partial<Record<string, string>> = { web: 'Web', ios: 'iOS', android: 'Android' };

function Row({ label, value, testID }: { label: string; value: string; testID: string }) {
  return <View className="flex-row items-center justify-between gap-4">
    <Text className="text-foreground">{label}</Text>
    <Text testID={testID} className="font-mono text-foreground">{value}</Text>
  </View>;
}

// v2's About dialog (DEMO 01.1), Medusa's way: the app and the plugin's /info answer, with the store's Medusa version; no licence.
export function AboutDialog({ open, onOpenChange, store }: { open: boolean; onOpenChange: (open: boolean) => void;
  store: Pick<Session, 'baseUrl' | 'token'> | null }) {
  const summary = usePluginSummary(store);
  const baseUrl = store?.baseUrl;
  const token = store?.token;
  // A fresh read on open, so the dialog never shows a five-minute-old answer; the last answer stays while it runs.
  useEffect(() => {
    if (open && baseUrl !== undefined && token !== undefined) void refreshPluginSummary({ baseUrl, token });
  }, [open, baseUrl, token]);
  const pluginVersion = !summary ? 'Checking…' : summary.contract === null ? 'Not reachable' : summary.version ?? 'Unknown';
  const medusaVersion = !summary ? 'Checking…' : summary.contract === null ? 'Not reachable' : summary.medusaVersion ?? 'Unknown';
  const contract = typeof summary?.contract === 'number' ? String(summary.contract) : '—';
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent testID="about-dialog" showClose className="w-full max-w-sm gap-3">
      <DialogTitle className="text-lg font-semibold">About MedusaPOS</DialogTitle>
      <Text className="text-xs uppercase text-muted-foreground">Application</Text>
      <View className="gap-1">
        <Row label="App Version" value={appVersion} testID="about-app-version" />
        <Row label="Platform" value={PLATFORM_NAMES[Platform.OS] ?? Platform.OS} testID="about-platform" />
      </View>
      <Text className="text-xs uppercase text-muted-foreground">Server</Text>
      <View className="gap-1">
        <Row label="MedusaPOS Plugin" value={pluginVersion} testID="about-plugin-version" />
        <Row label="Medusa" value={medusaVersion} testID="about-medusa-version" />
        <Row label="Plugin contract" value={contract} testID="about-plugin-contract" />
      </View>
      <View className="flex-row justify-end gap-2 pt-2">
        <Button variant="outline" testID="about-close" onPress={() => onOpenChange(false)}><Text>Close</Text></Button>
        <Button variant="outline" testID="about-release-notes" onPress={openReleaseNotes}>
          <WorldIcon size={16} /><Text>Release Notes</Text>
        </Button>
      </View>
    </DialogContent>
  </Dialog>;
}
