import { router, Stack } from 'expo-router';
import { GateScreen } from '../components/gate-screen';

export default function NotFoundScreen() {
  // `/` is session-neutral: the till when signed in, sign-in when not.
  return <>
    <Stack.Screen options={{ title: 'Oops!' }} />
    <GateScreen testID="not-found-screen" tone="muted" title="This screen doesn't exist."
      description="The address may be out of date."
      primary={{ label: 'Back to the start', onPress: () => router.replace('/') }} />
  </>;
}
