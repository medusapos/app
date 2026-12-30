import { useEffect, useState } from 'react';
import { Platform, View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { Button, CustomerDisplayPairing, Input, Text } from '@tallyui/components';
import { medusaDisplaySignalling } from '@tallyui/connector-medusa';
import { DEFAULT_ICE_SERVERS } from '@tallyui/core';
import { createDisplayClient, useDisplayClient, type DisplayClient, type DisplayClientPhase } from '@tallyui/pos';
import { storeConfig } from '../lib/config';
import { clearDisplayStore, displayTokenStore, loadDisplayStore, saveDisplayStore } from '../lib/customer-display';
import { defaultStorage, LoginError, normalizeBaseUrl } from '../lib/session';

/** WCPOS v2's wait before its display says why it shows nothing: long enough for a page that has just loaded, or a short drop. */
const NOT_CONNECTED_AFTER_MS = 30_000;
const NOT_CONNECTED = {
  store: "This display can't reach your store. Check its connection.",
  till: 'Waiting for the till. Open the till on its device.',
};

function notConnectedReason(phase: DisplayClientPhase): keyof typeof NOT_CONNECTED | null {
  if (phase.phase !== 'paired') return null;
  // An open link to the till keeps the display right while the store can't be reached.
  if (!phase.online) return phase.link === 'open' ? null : 'store';
  return phase.source === 'none' ? 'till' : null;
}

/** Mounted for as long as one reason stands (keyed by it), so its wait starts with the reason and ends with it. */
function NotConnected({ reason }: { reason: keyof typeof NOT_CONNECTED }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), NOT_CONNECTED_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  if (!shown) return null;
  // One line fits the screen's own bottom padding (p-8), clear of the cart and the totals.
  return <View testID="display-not-connected" accessibilityLiveRegion="polite" style={{ pointerEvents: 'none' }}
    className="absolute inset-x-2 bottom-1 items-center">
    <View className="max-w-full rounded-md bg-muted px-2 py-0.5">
      <Text className="text-center text-base text-muted-foreground">{NOT_CONNECTED[reason]}</Text>
    </View>
  </View>;
}

function PairDisplay({ baseUrl, onChangeStore }: { baseUrl: string; onChangeStore: () => void }) {
  const [client, setClient] = useState<DisplayClient | null>(null);
  useEffect(() => {
    const next = createDisplayClient({ signalling: medusaDisplaySignalling, context: { baseUrl },
      tokens: displayTokenStore(defaultStorage(), baseUrl), advertisement: { iceServers: [...DEFAULT_ICE_SERVERS], snapshot: true } });
    setClient(next);
    return () => next.close();
  }, [baseUrl]);
  const view = useDisplayClient(client);
  const reason = notConnectedReason(view.phase);
  async function changeStore() {
    client?.close();
    const storage = defaultStorage();
    await displayTokenStore(storage, baseUrl).clear();
    clearDisplayStore(storage);
    onChangeStore();
  }
  return <View className="flex-1 bg-background">
    {view.phase.phase !== 'paired' && <Text testID="display-store-host">Store: {new URL(baseUrl).host}</Text>}
    {client && <CustomerDisplayPairing client={view} onClaim={client.claim} onCancel={client.cancel} />}
    {reason && <NotConnected key={reason} reason={reason} />}
    {view.phase.phase === 'enter-code' && <Button testID="display-change-store" onPress={changeStore}><Text>Change store</Text></Button>}
  </View>;
}

function WebDisplay() {
  const { store } = useLocalSearchParams<{ store?: string | string[] }>();
  const [baseUrl, setBaseUrl] = useState(() => loadDisplayStore(defaultStorage()));
  const [address, setAddress] = useState((Array.isArray(store) ? store[0] : store) ?? storeConfig.defaultBaseUrl);
  const [error, setError] = useState('');
  function connect() {
    try {
      const url = normalizeBaseUrl(address);
      saveDisplayStore(defaultStorage(), url);
      setError('');
      setBaseUrl(url);
    } catch (cause) {
      if (!(cause instanceof LoginError)) throw cause;
      setError(cause.message);
    }
  }
  if (baseUrl) return <PairDisplay baseUrl={baseUrl} onChangeStore={() => { setAddress(baseUrl); setBaseUrl(null); }} />;
  return <View className="flex-1 items-center justify-center bg-background p-6">
    <View className="w-full max-w-md gap-4">
      <Text accessibilityRole="header" className="text-xl font-semibold">Connect to a store</Text>
      <Text nativeID="store-address-label">Store address</Text>
      <Input><Input.Field testID="display-store-url" accessibilityLabelledBy="store-address-label" autoCapitalize="none"
        autoCorrect={false} value={address} onChangeText={setAddress} /></Input>
      {error !== '' && <Text testID="display-store-error" accessibilityRole="alert" className="text-destructive">{error}</Text>}
      <Button testID="display-store-connect" onPress={connect}><Text>Connect</Text></Button>
    </View>
  </View>;
}

export default function DisplayRoute() {
  if (Platform.OS !== 'web') return <Text testID="display-web-only">The customer display runs in a web browser. Open this page in a browser on the display device.</Text>;
  return <WebDisplay />;
}
