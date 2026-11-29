import { useEffect, useState } from 'react';

// This is the web implementation; on iOS/Android Metro uses use-network-online.native.ts (NetInfo).
const web = () => typeof window !== 'undefined' && typeof window.addEventListener === 'function'
  && typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean';

/** The browser's network state: `navigator.onLine`, then its `online`/`offline` events. */
export function useNetworkOnline(): boolean {
  const [online, setOnline] = useState(() => web() ? navigator.onLine : true);
  useEffect(() => {
    if (!web()) return;
    const goOnline = () => setOnline(true);
    const goOffline = () => setOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, []);
  return online;
}
