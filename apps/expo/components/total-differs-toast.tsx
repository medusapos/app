import { useCallback, useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { Button, Text, Toast, ToastClose, ToastDescription, ToastTitle } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import type { PosOrder } from '@tallyui/pos';
import { WarningIcon } from './warning-icon';

const mismatchOf = (order: PosOrder) => order.warnings?.find((warning) => warning.code === 'total_mismatch');

/**
 * The sales the store answered with another total while this screen was open, until the cashier closes the message.
 * `watch` names a sale as it is handed to the outbox: its answer can come before the screen ever saw it waiting.
 */
export function useTotalDiffers(sales: PosOrder[]) {
  const [unread, setUnread] = useState<PosOrder[]>([]);
  const waiting = useRef(new Set<string>());
  const announced = useRef(new Set<string>());
  const watch = useCallback((id: string) => { waiting.current.add(id); }, []);
  useEffect(() => {
    const fresh: PosOrder[] = [];
    for (const order of sales) {
      const differs = mismatchOf(order) !== undefined;
      if (order.syncStatus !== 'applied') {
        // One that already carries the warning was answered before, and waits only for a later change to it.
        if (!differs) waiting.current.add(order.id);
      } else if (waiting.current.delete(order.id) && differs && !announced.current.has(order.id)) {
        announced.current.add(order.id);
        fresh.push(order);
      }
    }
    if (fresh.length) setUnread((shown) => [...shown, ...fresh]);
  }, [sales]);
  return { unread, watch, close: () => setUnread([]) };
}

function differsText(order: PosOrder) {
  const money = (amount: number) => formatMoney({ amount, currency: order.currency }) ?? String(amount);
  const number = order.serverRefs?.displayId;
  // totalMinor holds the cash rounding; the warning's own expectedMinor is the total before it.
  return `${number ? `Order #${number}` : 'A sale'}: the customer paid ${money(order.totalMinor)}, the store's total is ${money(mismatchOf(order)!.serverMinor)}.`;
}

/** Only tells: no money moves and no order changes. `onOpen` gets the sale's id, or none for several. */
export function TotalDiffersToast({ unread, onOpen, close }: { unread: PosOrder[]; onOpen: (saleId?: string) => void; close: () => void }) {
  const one = unread.length === 1 ? unread[0] : undefined;
  return <Toast testID="total-differs-toast" accessibilityRole="alert" className="max-w-md gap-3 border-warning bg-background p-3 pr-10">
    <View pointerEvents="none" className="absolute inset-0 bg-warning/15" />
    <View className="text-warning"><WarningIcon size={24} /></View>
    <View className="flex-1">
      <ToastTitle className="text-foreground">{"The store's total is different"}</ToastTitle>
      <ToastDescription className="text-foreground">{one ? differsText(one)
        : `${unread.length} sales have a different total in the store. Open Orders to see them.`}</ToastDescription>
    </View>
    <Button size="sm" variant="default" testID="total-differs-open" onPress={() => { close(); onOpen(one?.id); }}>
      <Text>{one ? 'Open order' : 'Open Orders'}</Text>
    </Button>
    <ToastClose accessibilityLabel="Close" testID="total-differs-close" onPress={close} />
  </Toast>;
}
