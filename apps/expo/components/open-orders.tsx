import { useEffect, useRef, useState } from 'react';
import { Platform, Pressable, ScrollView, View } from 'react-native';
import { Path } from 'react-native-svg';
import { Avatar, createSvgIcon, IconButton, ListRow, OpenSaleTabs, XIcon } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import type { OpenSale } from '@tallyui/pos';
import { customerInitials } from '../lib/guest-initials';
import { isOpenOrderStale, openOrderAge, openOrderItems, openOrderState, type TillOpenSale } from '../lib/open-order-row';
import { AppText as Text } from './app-text';

/** The open-sale strip: v2's count of open orders at its start, only while the tabs overflow, then the tabs. */
export function OpenOrdersStrip({ sales, currency, listOpen, position = 'bottom', onListOpenChange, onSelect, onNew }: {
  sales: OpenSale[]; currency: string; listOpen: boolean; onListOpenChange: (open: boolean) => void;
  position?: 'top' | 'bottom';
  onSelect: (id: string) => void; onNew: () => void;
}) {
  const [overflowing, setOverflowing] = useState(false);
  useEffect(() => { if (!overflowing && listOpen) onListOpenChange(false); }, [overflowing, listOpen, onListOpenChange]);
  return <View className="flex-row items-stretch">
    {overflowing && <Pressable testID="open-orders-count" accessibilityRole="button"
      accessibilityLabel={`Open orders (${sales.length})`} accessibilityState={{ expanded: listOpen }}
      onPress={() => onListOpenChange(!listOpen)} className="h-14 justify-center border-t border-r border-border bg-card px-3">
      <Text className="font-medium text-foreground tabular-nums">{`${sales.length} ${listOpen === (position === 'bottom') ? '▾' : '▴'}`}</Text>
    </Pressable>}
    <View className="min-w-0 flex-1">
      <OpenSaleTabs sales={sales} currency={currency} onOverflowChange={setOverflowing}
        onSelect={(id) => { if (listOpen) onListOpenChange(false); onSelect(id); }}
        onNew={() => { if (listOpen) onListOpenChange(false); onNew(); }}
        onNewWhenBlank={() => { if (listOpen) onListOpenChange(false); }} />
    </View>
  </View>;
}

const AGE_TICK_MS = 60_000; // the age shows whole minutes
const ClockIcon = createSvgIcon('ClockIcon', () => <>
  <Path d="M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0" />
  <Path d="M12 7v5l3 3" />
</>);

/** v2's Open orders list: one row per open sale, oldest first, the one on screen highlighted; a tap switches to it. */
export function OpenOrdersList({ sales, currency, onSelect, onClose }: {
  sales: TillOpenSale[]; currency: string; onSelect: (id: string) => void; onClose: () => void;
}) {
  const [nowMs, setNowMs] = useState(Date.now);
  const currentRow = useRef<View>(null);
  useEffect(() => {
    if (Platform.OS === 'web') (currentRow.current as unknown as HTMLElement)?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    const interval = setInterval(() => setNowMs(Date.now()), AGE_TICK_MS);
    return () => clearInterval(interval);
  }, []);
  return <View testID="open-orders-list" className="flex-1">
    <View className="flex-row items-center justify-between border-b border-border pl-3">
      <Text className="font-semibold text-foreground">Open orders</Text>
      <IconButton testID="open-orders-close" accessibilityLabel="Close" className="h-11 w-11" onPress={onClose}>
        <View className="text-foreground"><XIcon size={24} /></View>
      </IconButton>
    </View>
    <ScrollView>
      {sales.map((sale) => {
        const since = sale.openedAt ?? sale.parkedAt;
        const age = openOrderAge(since, nowMs);
        const stale = isOpenOrderStale(since, nowMs);
        const ageColor = stale ? 'text-warning-text' : 'text-muted-foreground';
        return <ListRow key={sale.id} testID={`open-orders-row-${sale.id}`} selected={sale.current} onPress={() => onSelect(sale.id)}
          size="sm" ref={sale.current ? currentRow : undefined}
          leading={<Avatar className="h-9 w-9" tone="primary" fallback={customerInitials(sale.customerName)} testID={`open-orders-row-${sale.id}-avatar`} />}
          trailing={
            <View className="items-end gap-0.5">
              <Text testID={`open-orders-row-${sale.id}-total`} numberOfLines={1} className="font-semibold text-foreground tabular-nums">
                {formatMoney({ amount: sale.totalMinor, currency })}
              </Text>
              <View className="flex-row items-center gap-1">
                {age !== undefined && <>
                  <View className={ageColor}><ClockIcon size={12} /></View>
                  <Text testID={`open-orders-row-${sale.id}-age`} className={`text-xs ${ageColor}${stale ? ' font-semibold' : ''}`}>{age}</Text>
                </>}
                <View className={`h-1.5 w-1.5 rounded-full ${sale.awaitingStore ? 'bg-warning' : 'bg-primary'}`} />
                <Text testID={`open-orders-row-${sale.id}-state`} className="text-xs text-muted-foreground">{openOrderState(sale)}</Text>
              </View>
            </View>
          }>
          <Text testID={`open-orders-row-${sale.id}-who`} numberOfLines={1} className="font-semibold text-foreground">
            {sale.customerName ?? 'Guest'}
          </Text>
          <Text testID={`open-orders-row-${sale.id}-items`} numberOfLines={1} className="text-xs text-muted-foreground">
            {openOrderItems(sale)}
          </Text>
        </ListRow>;
      })}
    </ScrollView>
  </View>;
}
