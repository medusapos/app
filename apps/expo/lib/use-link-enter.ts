import { useEffect } from 'react';
import { Platform } from 'react-native';

// react-native-web leaves Enter on role "link" to the browser, which clicks an <a href> or a <button> but not its <div>.
// keydown is read in the capture phase because react-native-web stops it from bubbling; keyup clicks, so that by then
// every other listener has had its say and a scan that took the Enter (use-wedge-scan) opens nothing.
const needsClick = (target: EventTarget | null): target is HTMLElement => target instanceof HTMLElement
  && target.getAttribute('role') === 'link' && !target.matches('a[href], button');

/** Makes Enter open the focused link in a browser. */
export function useLinkEnter(): void {
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    let down: KeyboardEvent | null = null;
    const forget = () => { down = null; };
    const onKeyDown = (event: KeyboardEvent) => {
      const plainEnter = event.key === 'Enter' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.isComposing;
      if (plainEnter && event.repeat && down?.target === event.target) return;
      // A repeat with nothing remembered comes from an Enter that began elsewhere, so it opens nothing.
      down = plainEnter && !event.repeat && needsClick(event.target) ? event : null;
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key !== 'Enter') return;
      const pressed = down;
      forget();
      if (!pressed || pressed.defaultPrevented || pressed.target !== event.target) return;
      if (needsClick(event.target) && event.target.isConnected) event.target.click();
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', forget);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', forget);
    };
  }, []);
}
