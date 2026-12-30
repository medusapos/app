import '../global.css';
import '../lib/app-store-dump';
// Loaded here so its popstate listener is added before the router's, which the browser then runs second.
import '../lib/use-address-step';
import { useEffect } from 'react';
import { Slot, Stack, usePathname } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SheetInsetProvider } from '../lib/first-screen';
import { PortalHost } from '@tallyui/primitives';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { Uniwind, useCSSVariable } from 'uniwind';
import { AppFrame, sessionAccount } from '../components/app-frame';
import { AppScale } from '../components/app-scale';
import { useHeaderTitleStyle } from '../components/app-text';
import { ClearLocalDataGate } from '../components/clear-local-data';
import { HealthRailBadge } from '../components/health-rail-badge';
import { DeviceScannerProvider } from '../components/device-scanner';
import { AppFontProvider } from '../components/font-choice';
import { AppIconSetProvider } from '../components/icon-choice';
import { LiveTabGate } from '../components/live-tab-gate';
import { SettingNotSavedToast } from '../components/setting-not-saved-toast';
import { StorageHealth } from '../components/storage-health';
import { installLogSinks } from '../lib/logging';
import { installRequestMetering } from '../lib/request-metrics';
import { defaultStorage } from '../lib/session';
import { loadThemeChoice, subscribeThemeChoice } from '../lib/theme-choice';
import { startLaterScreens } from '../lib/later-screens';
import { SessionProvider, useSession } from '../lib/session-context';
import { OutboxProvider } from '../lib/outbox-context';
import { CustomerDisplayProvider } from '../lib/customer-display-context';
import { OutboxStrip } from '../components/store-refused';

// At module load, before the layout's first render, so the first frame uses this till's saved theme (Settings › Theme, one device-wide key).
Uniwind.setTheme(loadThemeChoice(defaultStorage()));
// Settings › Theme applies a new choice app-wide at once.
subscribeThemeChoice((choice) => Uniwind.setTheme(choice));
// Once at app start: the sale and outbox loggers' warn and error reach the console.
installLogSinks();
// Counts this till's requests to its store for Health › Performance; requests to other hosts pass through.
installRequestMetering();

// Needs SessionProvider above it, so it is its own component under RootLayout.
function GatedApp() {
  const { session } = useSession();
  const card = useCSSVariable('--color-card');
  const foreground = useCSSVariable('--color-foreground');
  const background = useCSSVariable('--color-background');
  const headerTitleStyle = useHeaderTitleStyle();
  return (
    <LiveTabGate scope={session?.baseUrl}>
      <DeviceScannerProvider><StorageHealth backendUrl={session?.baseUrl}><OutboxProvider><CustomerDisplayProvider><AppFrame signedIn={session !== null} store={session} fallbackAccount={session ? sessionAccount(session) : null}><HealthRailBadge /><Stack
        screenLayout={({ children, options, navigation }) => <SafeAreaView style={{ flex: 1 }}
          edges={options.headerShown === false ? ['top', 'left', 'right'] : ['left', 'right']}>
          <OutboxStrip header={options.headerShown === false ? undefined : navigation}>{children}</OutboxStrip>
        </SafeAreaView>}
        screenOptions={{
          headerStyle: { backgroundColor: card as string },
          headerTintColor: foreground as string,
          contentStyle: { backgroundColor: background as string },
          headerTitleStyle,
        }}
      ><Stack.Screen name="index" options={{ title: 'Sale' }} />
      </Stack></AppFrame></CustomerDisplayProvider></OutboxProvider></StorageHealth></DeviceScannerProvider>
    </LiveTabGate>
  );
}

export default function RootLayout() {
  // Phone sheets end above the device's home indicator.
  const { top, bottom } = useSafeAreaInsets();
  // Runs after the first screen shows, so the till, printing, payments and refunds are in memory before anyone needs
  // them, also when the network goes.
  useEffect(startLaterScreens, []);
  // The display device has no login, so it renders outside the till's session and gates.
  if (usePathname() === '/display') return (
    <AppScale><AppFontProvider><AppIconSetProvider><ClearLocalDataGate>
      <StatusBar style="auto" /><Slot /><PortalHost />
    </ClearLocalDataGate></AppIconSetProvider></AppFontProvider></AppScale>
  );
  // Above PortalHost so dialogs and sheets get the chosen font and icons too.
  return (
    <AppScale><AppFontProvider><AppIconSetProvider><ClearLocalDataGate><SheetInsetProvider bottom={bottom}><SessionProvider>
      <StatusBar style="auto" />
      <GatedApp />
      {/* One root host, after navigation and outside every gate (TallyUI's integration doc at 451a0ca): the
          register panel and movement sheet (Dialog) render here, above the screen's header. */}
      <PortalHost />
      <SettingNotSavedToast top={top} />
    </SessionProvider></SheetInsetProvider></ClearLocalDataGate></AppIconSetProvider></AppFontProvider></AppScale>
  );
}
