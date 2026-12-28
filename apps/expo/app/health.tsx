import { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, View, useWindowDimensions } from 'react-native';
import { Redirect, router, Stack, useLocalSearchParams } from 'expo-router';
import { Card, ChevronLeftIcon, ChevronRightIcon, SettingsLayout } from '@tallyui/components';
import { AreaAccountButton, FrameMenuButton, HEALTH_AREA_LABEL, useFrameMenu } from '../components/app-frame';
import { AppText as Text } from '../components/app-text';
import { CatalogueRead } from '../components/catalogue-read';
import { HEALTH_PAGES, HealthPage, useHealthOverview } from '../components/health-section';
import { StripHeightContext } from '../components/store-refused';
import { StoreSettingsGate, type TillCatalogueLeafProps } from '../components/till-catalogue-gate';
import { useCatalogueSnapshot } from '../lib/catalogue-snapshot';
import type { Session } from '../lib/session';
import { useSession } from '../lib/session-context';
import { SettingsFlatContext, SettingsRow } from '../lib/settings-layout';
import { usePhonePageHeaderTitle } from '../lib/strip-header';

const HEALTH_SPLIT_MIN_WIDTH = 768; // Matches Settings' split width.
const LOGS_FILL_MIN_HEIGHT = 600; // Below this height the controls would leave no room for rows.

// v2 keeps the read-only health pages in their own rail area.
export default function HealthScreen() {
  const { session, reportUnauthorized } = useSession();
  if (!session) return <Redirect href="/login" />;
  return <HealthArea session={session} onUnauthorized={reportUnauthorized} />;
}

function HealthArea({ session, onUnauthorized }: { session: Session; onUnauthorized: () => void }) {
  const { signOut, reportUnauthorized, reportNoPosAccess, mergeCapabilities } = useSession();
  const snapshot = useCatalogueSnapshot();
  const loaded = snapshot?.baseUrl === session.baseUrl ? snapshot : null;
  const [read, setRead] = useState(0);
  const retry = useCallback(() => setRead((count) => count + 1), []);
  const Leaf = useMemo(() => (props: TillCatalogueLeafProps) => <CatalogueRead owner="health" key={read} {...props} retry={retry} />, [read, retry]);
  const catalogueRead = (!loaded || loaded.owner === 'health') && <View style={{ display: 'none' }}>
    <StoreSettingsGate hidden key={session.baseUrl} session={session} signOut={signOut} onUnauthorized={reportUnauthorized}
      onNoPosAccess={reportNoPosAccess} onCapabilities={mergeCapabilities} Leaf={Leaf} />
  </View>;
  const overview = useHealthOverview(session);
  const phonePageHeaderTitle = usePhonePageHeaderTitle();
  const { section } = useLocalSearchParams<{ section?: string }>();
  const opened = HEALTH_PAGES.find(({ id }) => id === section);
  const [chosen, setChosen] = useState(opened ?? HEALTH_PAGES[0]);
  const { width, height } = useWindowDimensions();
  const split = width >= HEALTH_SPLIT_MIN_WIDTH;
  useEffect(() => {
    if (split && opened) setChosen(opened);
  }, [split, opened]);
  const page = split ? chosen : opened;
  // No title bar on a wide window; a phone keeps the header for the drawer's Menu.
  const openMenu = useFrameMenu();
  // Without a header the sign-in / refused strip lies over the top of the screen (as on the Sale screen).
  const topInset = useContext(StripHeightContext);
  const headerRight = () => <View className="pr-4"><AreaAccountButton /></View>;
  const header = <Stack.Screen options={{ title: HEALTH_AREA_LABEL, headerShown: !!openMenu, headerLeft: () => <FrameMenuButton />, headerRight }} />;
  if (!page) return <ScrollView testID="health-area" className="flex-1 bg-background" role="main" aria-label={HEALTH_AREA_LABEL}
    contentContainerClassName="pb-6" contentContainerStyle={{ paddingTop: 8 + topInset }}>
    {header}
    {catalogueRead}
    {HEALTH_PAGES.map(({ id, label }) => <Pressable key={id} testID={`health-list-${id}`} accessibilityRole="button" accessibilityLabel={label}
      onPress={() => router.push({ pathname: '/health', params: { section: id } })} className="min-h-11 justify-center px-2">
      <SettingsRow label={label} action={<View className="text-muted-foreground"><ChevronRightIcon size={20} /></View>} />
    </Pressable>)}
  </ScrollView>;
  const fill = split && page.id === 'logs' && height >= LOGS_FILL_MIN_HEIGHT;
  const body = <HealthPage id={page.id} session={session} overview={overview} onUnauthorized={onUnauthorized} fill={fill} />;
  const card = <Card testID="health-section-card" className={fill ? 'w-full flex-1 min-h-0' : 'w-full'}>
    <View className="border-b border-border px-4 py-3">
      <Text testID="health-section-title" accessibilityRole="header" className="text-lg font-semibold text-card-foreground">{page.label}</Text>
      <Text testID="health-section-description" className="text-sm text-muted-foreground">{page.description}</Text>
    </View>
    <View className={fill ? 'flex-1 min-h-0 gap-6 p-4' : 'gap-6 p-4'}>
      {split ? <SettingsFlatContext.Provider value={true}>{body}</SettingsFlatContext.Provider> : body}
    </View>
  </Card>;
  if (split) return <>
    {header}
    {catalogueRead}
    <SettingsLayout layout="split" testID="health-area" role="main" aria-label={HEALTH_AREA_LABEL} navSlot={
      <View testID="health-nav" className="gap-1 px-2 pb-2" style={{ paddingTop: 8 + topInset }}>
        {HEALTH_PAGES.map((entry) => <Pressable key={entry.id} testID={`health-nav-${entry.id}`} accessibilityRole="button"
          aria-selected={chosen.id === entry.id} accessibilityState={{ selected: chosen.id === entry.id }} onPress={() => {
            setChosen(entry);
            router.setParams({ section: entry.id });
          }}
          className={`min-h-11 justify-center rounded-md border px-4 ${chosen.id === entry.id ? 'border-border bg-card shadow-sm' : 'border-transparent'}`}>
          <Text className="text-foreground">{entry.label}</Text>
        </Pressable>)}
      </View>
    } contentSlot={fill
      ? <View className="flex-1 min-h-0 bg-background px-6 pb-6" style={{ paddingTop: 24 + topInset }}>{card}</View>
      : <ScrollView className="flex-1 bg-background" contentContainerClassName="px-6 pb-6"
        contentContainerStyle={{ paddingTop: 24 + topInset }}>{card}</ScrollView>} />
  </>;
  return <ScrollView testID="health-area" className="flex-1 bg-background" role="main" aria-label={HEALTH_AREA_LABEL}
    contentContainerClassName="px-6 pb-6" contentContainerStyle={{ paddingTop: 24 + topInset }}>
    <Stack.Screen options={{ title: page.label, ...phonePageHeaderTitle, headerShown: true, headerLeft: () => <HealthBackButton />, headerRight }} />
    {catalogueRead}
    {card}
  </ScrollView>;
}

function HealthBackButton() {
  return <Pressable testID="health-back" accessibilityRole="button" accessibilityLabel={`Back to ${HEALTH_AREA_LABEL}`}
    onPress={() => (router.canGoBack() ? router.back() : router.replace('/health'))}
    className="ml-1 min-h-11 flex-row items-center gap-1 rounded-md pr-2">
    <ChevronLeftIcon size={24} />
    <Text className="text-foreground">{HEALTH_AREA_LABEL}</Text>
  </Pressable>;
}
