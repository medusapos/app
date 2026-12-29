import { useEffect, useState } from 'react';
import { Platform } from 'react-native';
import { useOverlayStep } from '../lib/use-address-step';
import { escapeBlocked } from '../lib/use-escape-back';

const atTill = () => Platform.OS !== 'web' || window.location.pathname === '/';

// While mounted, the browser's Back does what the phone Checkout's ✕ does (WCPOS v2: "✕ goes back one step"), unless a
// dialog or menu is open over it. The step always stays: closing Checkout unmounts this, and that takes the step away.
export function TenderBackStep({ onBack }: { onBack: () => void }) {
  // Coming back with an area's POS button, the router's path is the till's before the browser has gone back to its
  // address. A step added then would have the area's address, so it waits for the browser to arrive.
  const [arrived, setArrived] = useState(atTill);
  useEffect(() => {
    if (arrived) return;
    const check = () => { if (atTill()) setArrived(true); };
    check();
    window.addEventListener('popstate', check);
    return () => window.removeEventListener('popstate', check);
  }, [arrived]);
  return arrived ? <Step onBack={onBack} /> : null;
}

function Step({ onBack }: { onBack: () => void }) {
  useOverlayStep(() => {
    if (!escapeBlocked()) onBack();
    return false;
  });
  return null;
}
