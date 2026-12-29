import type { ReactNode } from 'react';
import { Pressable, View } from 'react-native';
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle, DialogTrigger, Text } from '@tallyui/components';
import { refusedForPosAccess } from '../lib/pos-access';
import { useRegister } from '../lib/register-context';
import { shownRegisterRows, useSetAside } from '../lib/register-set-aside';
import { useSession } from '../lib/session-context';
import { RefusedRegisterNotice } from './refused-register-notice';

export function useRefusedRegisterNotice(currency: string): { count: number; notice: ReactNode; movementIds: ReadonlySet<string> } {
  const { refusedUpdates: rows = [], boundRegisterId, registerOutbox } = useRegister();
  const { session } = useSession();
  const scope = session?.baseUrl && boundRegisterId ? { baseUrl: session.baseUrl, registerId: boundRegisterId } : undefined;
  const shown = shownRegisterRows(rows, useSetAside(scope));
  const count = shown.length;
  if (!count || refusedForPosAccess(registerOutbox.state)) return { count, notice: null, movementIds: new Set() };
  return { count, movementIds: new Set(shown.flatMap(({ movementId }) => movementId === undefined ? [] : [movementId])),
    notice: <RefusedRegisterNotice rows={rows} currency={currency} hidden={false} scope={scope} onRetry={registerOutbox.requeue} /> };
}

export function RefusedRegisterChip({ currency }: { currency: string }) {
  const { count, notice } = useRefusedRegisterNotice(currency);
  if (!notice) return null;
  return <Dialog>
    <DialogTrigger asChild>
      <Pressable testID="header-refused-updates" accessibilityRole="button"
        accessibilityLabel={`${count} refused register update${count === 1 ? '' : 's'}`}
        className="min-h-11 shrink-0 flex-row pl-3 items-center gap-2">
        <View className="h-2 w-2 rounded-full bg-destructive" />
        <Text numberOfLines={1} className="shrink-0 text-sm text-destructive">{count} refused</Text>
      </Pressable>
    </DialogTrigger>
    <DialogContent testID="refused-updates-dialog" showClose>
      <DialogHeader><DialogTitle>Refused register updates</DialogTitle></DialogHeader>
      <DialogBody testID="refused-updates-body" keyboardShouldPersistTaps="handled">{notice}</DialogBody>
    </DialogContent>
  </Dialog>;
}
