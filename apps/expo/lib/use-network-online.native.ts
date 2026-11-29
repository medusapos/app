import NetInfo from '@react-native-community/netinfo';
import { useEffect, useState } from 'react';

export function useNetworkOnline(): boolean {
  const [online, setOnline] = useState(true);
  useEffect(() => {
    return NetInfo.addEventListener((state) => {
      // The internet probe can report false while a store on the local network is still reachable.
      setOnline(state.isConnected !== false);
    });
  }, []);
  return online;
}
