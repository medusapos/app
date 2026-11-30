import { useContext } from 'react';
import { ScrollView, View } from 'react-native';
import { Redirect, Stack } from 'expo-router';
import { AreaAccountButton, FrameMenuButton, useFrameMenu } from '../components/app-frame';
import { HealthSection } from '../components/health-section';
import { StripHeightContext } from '../components/store-refused';
import { useSession } from '../lib/session-context';

// v2's Health rail entry: the same read-only view as Settings › Health, as its own area.
export default function HealthScreen() {
  const { session } = useSession();
  // No title bar on a wide window; a phone keeps the header for the drawer's Menu.
  const openMenu = useFrameMenu();
  // Without a header the sign-in / refused strip lies over the top of the screen (as on the Sale screen).
  const topInset = useContext(StripHeightContext);
  if (!session) return <Redirect href="/login" />;
  return <ScrollView testID="health-area" className="flex-1 bg-background" role="main" aria-label="Health"
    contentContainerClassName="px-6 pb-6" contentContainerStyle={{ paddingTop: 24 + topInset }}>
    <Stack.Screen options={{ title: 'Health', headerShown: !!openMenu, headerLeft: () => <FrameMenuButton />,
      headerRight: () => <View className="pr-4"><AreaAccountButton /></View> }} />
    <View className="w-full max-w-2xl gap-6 self-center">
      <HealthSection session={session} />
    </View>
  </ScrollView>;
}
