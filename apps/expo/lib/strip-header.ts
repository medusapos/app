import { useOutboxState } from './outbox-context';
import { useSession } from './session-context';

export function usePhonePageHeaderTitle(): { headerTitle?: '' } {
  const { session } = useSession();
  const state = useOutboxState();
  // Stack.Screen reapplies options after the strip's effect; even an undefined headerTitle replaces the strip.
  return session && state && (state.authRequired || state.refused) ? {} : { headerTitle: '' };
}
