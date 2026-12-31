import { useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, type TextInput, View } from 'react-native';
import { IconButton, Input, InputField, XIcon } from '../lib/first-screen';
import { STANDALONE_FIELD } from '../components/standalone-field';
import { AppText as Text } from '../components/app-text';
import { LoginErrorNote } from '../components/login-error';
import { Redirect, router, Stack } from 'expo-router';
import { version as appVersion } from '../package.json';
import { storeConfig } from '../lib/config';
import { feedbackUrl, openFeedbackUrl } from '../lib/feedback-url';
import { loginErrorCode } from '../lib/login-errors';
import { LoginError, type LoginErrorCode, type LoginStage } from '../lib/session';
import { useSession } from '../lib/session-context';

export default function LoginScreen() {
  const { session, signIn, signOutNotice, signedOutAs } = useSession();
  const [baseUrl, setBaseUrl] = useState(signedOutAs?.baseUrl ?? storeConfig.defaultBaseUrl);
  const [email, setEmail] = useState(signedOutAs?.email ?? '');
  const [password, setPassword] = useState('');
  const [initialFocus] = useState(() => !baseUrl ? 'url' : !email ? 'email' : 'password');
  const urlRef = useRef<TextInput>(null);
  const emailRef = useRef<TextInput>(null);
  const passwordRef = useRef<TextInput>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [stage, setStage] = useState<LoginStage>(null);
  const [error, setError] = useState<LoginErrorCode | null>(null);
  const disabled = signingIn || !baseUrl.trim() || !email.trim() || !password;

  async function submit() {
    if (disabled) return;
    setSigningIn(true);
    setError(null);
    try {
      await signIn(baseUrl, email, password, setStage);
      setPassword('');
      router.replace('/');
    } catch (err) {
      setError(loginErrorCode(err));
      // The cashier types the password again at once, unless they are already correcting the email.
      if (err instanceof LoginError && err.code === 'invalid_credentials' && !emailRef.current?.isFocused()) passwordRef.current?.focus();
    } finally {
      setStage(null);
      setSigningIn(false);
    }
  }

  // The gate remounts the Stack after sign-in; that remount must not land back here.
  if (session) return <Redirect href="/" />;

  return <KeyboardAvoidingView behavior="padding" className="flex-1 bg-background">
    <Stack.Screen options={{ title: 'Sign in' }} />
    <ScrollView testID="login-scroll" keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', paddingHorizontal: 24, paddingVertical: 16 }}>
      <View className="w-full max-w-md self-center gap-3 rounded-md border border-border bg-card p-6">
        <Text className="text-foreground">{"Your store's address"}</Text>
        <Input className="h-auto border-border">
          <Input.Field ref={urlRef} accessibilityLabel="Your store's address" placeholder="mystore.com" value={baseUrl} autoFocus={initialFocus === 'url'}
            onChangeText={(value) => { setBaseUrl(value); setError(null); }}
            autoCapitalize="none" autoCorrect={false} keyboardType="url"
            returnKeyType="next" blurOnSubmit={false} onSubmitEditing={() => { if (baseUrl.trim()) emailRef.current?.focus(); }}
            className="py-2" />
          {baseUrl !== '' && !signingIn && (
            <Input.Right className="-mr-2">
              <IconButton size="sm" accessibilityLabel="Clear text" testID="login-url-clear"
                onPress={() => { setBaseUrl(''); setError(null); urlRef.current?.focus(); }}>
                <XIcon size={16} className="text-muted-foreground" />
              </IconButton>
            </Input.Right>
          )}
        </Input>
        <Text className="text-foreground">Email</Text>
        <InputField ref={emailRef} accessibilityLabel="Email" value={email} autoFocus={initialFocus === 'email'}
          onChangeText={(value) => { setEmail(value); setError(null); }}
          autoCapitalize="none" autoCorrect={false} keyboardType="email-address"
          returnKeyType="next" blurOnSubmit={false} onSubmitEditing={() => passwordRef.current?.focus()}
          className={`rounded-md border border-border px-3 py-2 text-foreground ${STANDALONE_FIELD}`} />
        <Text className="text-foreground">Password</Text>
        <InputField accessibilityLabel="Password" value={password} autoFocus={initialFocus === 'password'}
          onChangeText={(value) => { setPassword(value); setError(null); }}
          ref={passwordRef} returnKeyType="go" onSubmitEditing={submit}
          secureTextEntry autoCapitalize="none" autoCorrect={false}
          className={`rounded-md border border-border px-3 py-2 text-foreground ${STANDALONE_FIELD}`} />
        {error ? <LoginErrorNote code={error} />
          : signOutNotice ? <Text role="alert" className="text-sm text-destructive">{signOutNotice}</Text> : null}
        <Pressable accessibilityRole="button" disabled={disabled} onPress={submit}
          accessibilityState={{ disabled, busy: signingIn }} aria-busy={signingIn}
          className={`rounded-md bg-primary px-4 py-3 ${disabled ? 'opacity-50' : ''}`}>
          <Text className="text-center font-semibold text-primary-foreground">{signingIn ? 'Signing in…' : 'Sign in'}</Text>
        </Pressable>
        {signingIn && stage === 'checking-access' ? <Text testID="login-progress" accessibilityLiveRegion="polite"
          className="text-center text-sm text-muted-foreground">Checking till access…</Text> : null}
        {storeConfig.demo ? <Pressable accessibilityRole="link" onPress={() => router.push('/demo')} className="min-h-11 justify-center">
          <Text className="text-center text-sm text-muted-foreground">Try the demo</Text>
        </Pressable> : null}
        <Pressable accessibilityRole="link" className="min-h-11 justify-center" onPress={() => { openFeedbackUrl(feedbackUrl({
          appVersion, platform: Platform.OS,
          userAgent: Platform.OS === 'web' ? navigator.userAgent : undefined,
          backendUrl: baseUrl,
        })); }}>
          <Text className="text-center text-sm text-muted-foreground">Send feedback</Text>
        </Pressable>
      </View>
    </ScrollView>
  </KeyboardAvoidingView>;
}
