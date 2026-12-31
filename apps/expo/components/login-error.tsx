import { Pressable } from 'react-native';
import { LOGIN_ERROR_HELP, LOGIN_ERROR_MESSAGES } from '../lib/login-errors';
import type { LoginErrorCode } from '../lib/session';
import { AppText as Text } from './app-text';

// Loaded on the press: this is on every till screen through "Sign in again", and expo-linking is only needed here.
const openHelp = (url: string) => { void import('../lib/feedback-url').then(({ openFeedbackUrl }) => openFeedbackUrl(url)); };

/** Why a sign-in failed, with v2's "Learn more" under it where the docs say more than the sentence does. */
export function LoginErrorNote({ code }: { code: LoginErrorCode }) {
  const help = LOGIN_ERROR_HELP[code];
  return <>
    <Text role="alert" className="text-sm text-destructive">{LOGIN_ERROR_MESSAGES[code]}</Text>
    {help ? <Pressable accessibilityRole="link" testID="login-error-help" onPress={() => openHelp(help)}
      className="min-h-11 justify-center self-start">
      <Text className="text-sm text-primary">Learn more</Text>
    </Pressable> : null}
  </>;
}
