import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Pressable, type TextInput, View } from 'react-native';
import { InputField } from '../lib/first-screen';
import { STANDALONE_FIELD } from './standalone-field';
import { AppText as Text } from './app-text';
import { LoginErrorNote } from './login-error';
import { loginErrorCode } from '../lib/login-errors';
import { useOutboxContext } from '../lib/outbox-context';
import { LoginError, type LoginErrorCode } from '../lib/session';
import { useSession } from '../lib/session-context';

// Keep the floating collapsed strips and receipt pad the same height without a layout pass.
export const COLLAPSED_STRIP_HEIGHT = 48;

export function SignInAgain({ header }: { header?: { setOptions: (options: { headerTitle?: () => ReactNode }) => void } }) {
  const { session, signIn } = useSession();
  const { state, flush } = useOutboxContext();
  const [password, setPassword] = useState('');
  const passwordRef = useRef<TextInput>(null);
  const [expanded, setExpanded] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [shouldFlush, setShouldFlush] = useState(false);
  const [error, setError] = useState<LoginErrorCode | null>(null);
  useEffect(() => {
    if (!shouldFlush) return;
    setShouldFlush(false);
    // Wait for the new session token to reach the outbox before sending.
    void flush();
  }, [shouldFlush, flush]);
  const strip = useMemo(() => <View dataSet={{ print: 'hide' }} className="flex-row items-center gap-1">
    <Text numberOfLines={1} className="shrink text-foreground">{state.pending} {state.pending === 1 ? 'sale' : 'sales'} saved, waiting to send ·</Text>
    <Pressable accessibilityRole="button" onPress={() => setExpanded(true)}>
      <Text className="font-semibold text-primary">Sign in</Text>
    </Pressable>
  </View>, [state.pending]);
  useEffect(() => {
    // A screen may set its own headerTitle when the strip isn't showing.
    if (!header || !session || !state.authRequired || expanded) return;
    header.setOptions({ headerTitle: () => strip });
    return () => header.setOptions({ headerTitle: undefined });
  }, [header, session, state.authRequired, expanded, strip]);
  if (!session || !state.authRequired || (header && !expanded)) return null;
  const disabled = signingIn || !password;

  async function submit() {
    if (!session || disabled) return;
    setSigningIn(true);
    setError(null);
    try {
      await signIn(session.baseUrl, session.email, password);
      setPassword('');
      setShouldFlush(true);
    } catch (err) {
      // Only a refused password is typed again; after a lost connection or a server error it is still the right one.
      if (err instanceof LoginError && err.code === 'invalid_credentials') {
        setPassword('');
        passwordRef.current?.focus();
      }
      setError(loginErrorCode(err));
    } finally {
      setSigningIn(false);
    }
  }

  return <View dataSet={{ print: 'hide' }} style={{ height: expanded ? undefined : COLLAPSED_STRIP_HEIGHT, position: 'absolute', top: 0, left: 0, right: 0, zIndex: 1 }}
    className="gap-2 border-b border-border bg-card px-4 py-3">
    {!expanded ? strip : <>
    <Text accessibilityRole="header" className="font-semibold text-foreground">Sign in again</Text>
    <Text className="text-foreground">Your sign-in has expired, so {state.pending === 1 ? '1 sale is' : `${state.pending} sales are`} waiting to be sent. Enter the password for {session.email} to send them.</Text>
    <Text className="text-foreground">Password</Text>
    <InputField ref={passwordRef} accessibilityLabel="Password" value={password} autoFocus
      onChangeText={(value) => { setPassword(value); setError(null); }}
      secureTextEntry autoCapitalize="none" autoCorrect={false} onSubmitEditing={submit}
      className={`rounded-md border border-border px-3 py-2 text-foreground ${STANDALONE_FIELD}`} />
    {error ? <LoginErrorNote code={error} /> : null}
    <Pressable accessibilityRole="button" disabled={disabled} onPress={submit}
      accessibilityState={{ disabled, busy: signingIn }} aria-busy={signingIn}
      className={`rounded-md bg-primary px-4 py-2 ${disabled ? 'opacity-50' : ''}`}>
      <Text className="text-center font-semibold text-primary-foreground">{signingIn ? 'Signing in…' : 'Sign in'}</Text>
    </Pressable>
    <Pressable accessibilityRole="button" onPress={() => setExpanded(false)}>
      <Text className="text-center text-primary">Later</Text>
    </Pressable>
    </>}
  </View>;
}
