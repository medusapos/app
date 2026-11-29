import NetInfo from '@react-native-community/netinfo';
import { useEffect, useState } from 'react';

// This hook reads only isConnected, so turn off NetInfo's internet probe (a request to Google every 5 to 60 s).
NetInfo.configure({ reachabilityShouldRun: () => false });

/** Reports the device's network connection from NetInfo on iOS and Android. */
export function useNetworkOnline(): boolean {
  const [online, setOnline] = useState(true);
  useEffect(() => {
    return NetInfo.addEventListener((state) => {
      // Ignore isInternetReachable: a store on the local network can be reachable without internet.
      setOnline(state.isConnected !== false);
    });
  }, []);
  return online;
}
