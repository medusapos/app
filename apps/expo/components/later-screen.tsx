import { Redirect, Stack } from 'expo-router';
import { useEffect, type ReactNode } from 'react';
import { Platform, View } from 'react-native';
import { AppText as Text } from './app-text';
import { GateScreen } from './gate-screen';
import { startLaterScreens, useLaterScreens, type LaterScreens } from '../lib/later-screens';
import { useSession } from '../lib/session-context';

/**
 * One screen of the later chunk; until the chunk is in memory, that it loads or could not load. `signedIn={false}` is
 * for the customer display, which has no session.
 */
export function LaterScreen({ name, title, signedIn = true }: { name: keyof LaterScreens; title?: string; signedIn?: boolean }) {
  const later = useLaterScreens();
  // Does nothing while it loads or once it is ready; opening a screen after a failed load tries again.
  useEffect(startLaterScreens, []);
  if (later.status === 'ready') {
    const Screen = later.screens[name];
    return <Screen />;
  }
  const waiting = <>
    {title !== undefined && <Stack.Screen options={{ title }} />}
    {later.status === 'loading' ? <View className="flex-1 items-center justify-center bg-background p-6">
      <Text testID="later-screen-loading" role="status" className="text-muted-foreground">Loading…</Text>
    </View> : <GateScreen testID="later-screen-failed" tone="warning" title="This screen could not be loaded."
      description="It loads again when the connection is back, or reload the page."
      // After a deploy the old chunk is gone, and only a reload helps.
      primary={Platform.OS === 'web' ? { label: 'Reload', onPress: () => window.location.reload() } : undefined} />}
  </>;
  return signedIn ? <SignedIn>{waiting}</SignedIn> : waiting;
}

// What each of these screens does without a session, so a signed-out visitor never waits for the chunk.
function SignedIn({ children }: { children: ReactNode }) {
  return useSession().session ? children : <Redirect href="/login" />;
}
