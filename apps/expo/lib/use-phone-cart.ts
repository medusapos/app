import { router, usePathname } from 'expo-router';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';
import { useAddressStep } from './use-address-step';
import { escapeBlocked } from './use-escape-back';

type Navigation = { entries: () => { url: string | null; sameDocument: boolean }[]; currentEntry: { index: number } | null };

const atTill = () => Platform.OS === 'web' && window.location.pathname === '/';
const namesCart = (href = window.location.href) => new URL(href).searchParams.get('tab') === 'cart';
// After a reload on the cart its step is still there, but only the browser's own list of entries tells. Without that
// list (older browsers) the step is not known, and closing the cart leaves it.
function stepBelow() {
  const { navigation } = window as unknown as { navigation?: Navigation };
  const below = navigation?.currentEntry && navigation.entries()[navigation.currentEntry.index - 1];
  return !!below?.url && below.sameDocument && new URL(below.url).pathname === '/' && !namesCart(below.url);
}

// The phone till's Cart tab: the till's own state, which the web address follows (`/?tab=cart`), so a reload keeps the
// tab and the browser's Back on it shows Products.
export function usePhoneCart(phone: boolean, stage: string) {
  const [cartOpen, setCartOpen] = useState(() => phone && atTill() && namesCart());
  // Checkout is over the cart, also when a shortcut opened it from Products; the paid screen is over nothing.
  const shown = phone && stage !== 'receipt' && (cartOpen || stage === 'tender');
  // Set while Checkout is open, not after it, so the cart's step stays when it closes.
  useEffect(() => { if (phone && stage === 'tender') setCartOpen(true); }, [phone, stage]);
  // Coming back with an area's POS button, the router's path is the till's before the browser's address is.
  const onTill = usePathname() === '/';
  const [arrived, setArrived] = useState(atTill);
  const here = onTill && arrived;
  const written = useRef(false);
  const step = useAddressStep({
    path: '/', active: here,
    // Read when a step moves: any other `tab` is no record.
    get keys() { return namesCart() ? ['tab'] : []; },
    get open() { return namesCart(); },
    onStep: (params) => {
      if (params && phone && stage !== 'receipt') setCartOpen(true);
      else if (params) step.close(); // Forward to a cart that can't show now.
      // The till's sheets have no step: with one open, Back leaves the till, as it does over Products.
      else if (shown && escapeBlocked()) window.history.back();
      else if (shown) setCartOpen(false);
    },
  });
  useEffect(() => {
    // The step's own handler learns from this event that the step is there; it keeps the event from the router.
    if (here && shown && window.history.state?.id && stepBelow()) window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
  }, []); // Only a cart the address opened is shown on the first render.
  useLayoutEffect(() => {
    if (Platform.OS !== 'web') return;
    const check = () => setArrived(onTill && atTill());
    check();
    window.addEventListener('popstate', check);
    return () => window.removeEventListener('popstate', check);
  }, [onTill]);
  // Before the passive effect that adds Checkout's step, which must go on top of the cart's and have its address.
  useLayoutEffect(() => {
    if (!here) return;
    if (shown) {
      step.open();
      const url = new URL(window.location.href);
      url.searchParams.set('tab', 'cart');
      if (window.history.state?.id) window.history.replaceState(window.history.state, '', url);
      router.setParams({ tab: 'cart' });
    } else if (written.current || namesCart()) {
      router.setParams({ tab: undefined });
      step.close();
    }
    written.current = shown;
  }, [here, shown]);
  return [cartOpen, setCartOpen] as const;
}
