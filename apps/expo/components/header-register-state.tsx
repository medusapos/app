import { Pressable, View } from 'react-native';
import { Button, describeRegisterBarPill, Text, type RegisterBarPill } from '@tallyui/components';
import type { OutboxState, useRegisterSession } from '@tallyui/pos';
import { useRegister } from '../lib/register-context';
import { RefusedRegisterChip } from './refused-register-chip';

export type WideRegisterState = Exclude<RegisterBarPill, 'Choose a register' | 'Register closed'> | 'Choose register' | 'Closed';

// v2's header state: an amber dot and the register's state, wide beside the store and register (row 09a.3), on a phone
// before the avatar (row 17a.2). Plain dot and text, no pill. A phone has no other register row, so this is its way to
// the gate and, while open, the panel.
export function HeaderRegisterState({ label, onPress }: { label: WideRegisterState; onPress: () => void }) {
  const text = label;
  return <Pressable testID="header-register-state" accessibilityRole="button"
    accessibilityLabel={label === 'Choose register' ? text : `Register: ${text}`} onPress={onPress}
    className="min-h-11 shrink-0 flex-row pl-3 items-center gap-2">
    <View className="h-2 w-2 rounded-full bg-warning" />
    <Text numberOfLines={1} className="shrink-0 text-sm text-foreground">{text}</Text>
  </Pressable>;
}


/** v2 counts every unheard sale; online, Medusa counts only failed sends.
 * A retry clears nextAttemptAt while it runs, so lastRetryReason keeps those sales counted. */
export function awaitingStoreCount(online: boolean, state: Pick<OutboxState, 'pending' | 'nextAttemptAt' | 'lastRetryReason'>): number {
  const failedSend = state.nextAttemptAt !== undefined ||
    (state.lastRetryReason !== undefined && state.lastRetryReason !== 'downgraded');
  return !online || failedSend ? state.pending : 0;
}

/** TallyUI RegisterBar's pill for this till, in v2's header wording ("Choose register", "Closed"); the phone header's too. */
export function wideRegisterState(boundRegisterId: string | null | undefined, online: boolean,
  register: Pick<ReturnType<typeof useRegisterSession>, 'session' | 'overdue' | 'enabled' | 'closing'>, awaitingStore = 0): WideRegisterState | null {
  if (boundRegisterId === undefined) return null;
  const { session, overdue, enabled, closing } = register;
  const pill = describeRegisterBarPill({ registerId: boundRegisterId, online, sessionStatus: session?.status ?? null, overdue,
    approvalRequired: session?.approval_required, sessionsOn: enabled, closing, awaitingStore });
  return pill === 'Choose a register' ? 'Choose register' : pill === 'Register closed' ? 'Closed' : pill;
}

export function WideHeaderRegister({ currency, online, awaitingStore, onOpenPanel, onGate }: { currency: string; online: boolean; awaitingStore?: number; onOpenPanel: () => void; onGate: () => void }) {
  const { register, boundRegisterId } = useRegister();
  if (boundRegisterId === undefined) return null;
  const label = wideRegisterState(boundRegisterId, online, register, awaitingStore);
  // v2's wide header (row 09a.3): the state right after "Store · Register", "Register ›" before the avatar.
  return <View testID="wide-header-register" className="min-w-0 flex-1 flex-row items-center">
    {label && <HeaderRegisterState label={label} onPress={register.session?.status === 'open' ? onOpenPanel : onGate} />}
    <RefusedRegisterChip currency={currency} />
    <View className="flex-1" />
    {(register.session || register.lastClosure) && <Button variant="ghost" size="sm" testID="register-bar-open-panel"
      accessibilityLabel="Open register panel" onPress={register.session?.status === 'conflict' ? onGate : onOpenPanel}>
      <Text className={register.overdue ? 'text-warning' : undefined}>Register ›</Text>
    </Button>}
  </View>;
}
