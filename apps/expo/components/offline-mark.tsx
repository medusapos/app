import type { JSX } from 'react';
import { Text, View } from 'react-native';
import { useCatalogueSnapshot } from '../lib/catalogue-snapshot';
import { useSession } from '../lib/session-context';
import { useNetworkOnline } from '../lib/use-network-online';

export const OFFLINE_MARK = 'Offline';

export function useStoreOffline(): boolean {
  const { session } = useSession();
  const snapshot = useCatalogueSnapshot();
  const storeOffline = snapshot?.pullState === 'offline' && snapshot.baseUrl === session?.baseUrl;
  return !useNetworkOnline() || storeOffline;
}

// v2's useBarStatus() Offline badge.
export function OfflineMark({ testID, className }: { testID: string; className?: string }): JSX.Element | null {
  if (!useStoreOffline()) return null;
  return <View testID={testID} className={`shrink-0 flex-row items-center gap-2${className ? ` ${className}` : ''}`} accessibilityLabel="Offline">
    <View className="h-2 w-2 rounded-full bg-warning" />
    <Text className="text-sm text-foreground">{OFFLINE_MARK}</Text>
  </View>;
}
