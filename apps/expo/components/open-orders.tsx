import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { Platform, Pressable, ScrollView, View } from 'react-native';
import { Path } from 'react-native-svg';
import { Avatar, createSvgIcon, IconButton, ListRow, OpenSaleTabs, XIcon } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import type { OpenSale } from '@tallyui/pos';
import { customerInitials } from '../lib/guest-initials';
import { isOpenOrderStale, openOrderAge, openOrderItems, openOrderState, type TillOpenSale } from '../lib/open-order-row';
import { AppText as Text } from './app-text';

/** The open-sale strip: v2's count of open orders at its start, while the tabs overflow or another cashier has sales, then the tabs. */
export function OpenOrdersStrip({ sales, otherCount = 0, currency, listOpen, position = 'bottom', onListOpenChange, onSelect, onNew }: {
  sales: OpenSale[]; otherCount?: number; currency: string; listOpen: boolean; onListOpenChange: (open: boolean) => void;
  position?: 'top' | 'bottom';
  onSelect: (id: string) => void; onNew: () => void;
}) {
  const [overflowing, setOverflowing] = useState(false);
  const counted = overflowing || otherCount > 0;
  const count = sales.length + otherCount;
  useEffect(() => { if (!counted && listOpen) onListOpenChange(false); }, [counted, listOpen, onListOpenChange]);
  const strip = useRef<View>(null);
  const wasOpen = useRef(listOpen);
  const given = useRef<HTMLElement | null>(null); // The tab the closing list gave the focus to, while it may still move along.
  const currentId = sales.find((sale) => sale.current)?.id;
  // v2's closeList (pos/cart/tabs.tsx): the closed list takes the focused row with it, so the current tab gets the focus.
  // A picked sale comes on screen later, after a blank cart: the focus follows by way of + until that sale's tab has it.
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const closed = wasOpen.current && !listOpen;
    const tab = given.current;
    wasOpen.current = listOpen;
    given.current = null;
    const active = document.activeElement;
    const unheld = !active || active === document.body;
    const follows = !listOpen && !!tab && (active === tab || (unheld && !tab.isConnected));
    if (!(closed ? unheld : follows)) return;
    const next = (strip.current as unknown as HTMLElement | null)?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    next?.focus({ preventScroll: true });
    if (next && (closed || currentId === undefined)) given.current = next;
  }, [listOpen, currentId]);
  // A window that loses the focus keeps its active element; React sends no blur for a tab it removes itself.
  const onBlur = () => { if (given.current && document.activeElement !== given.current) given.current = null; };
  const pressed = () => { given.current = null; if (listOpen) onListOpenChange(false); };
  return <View ref={strip} onBlur={Platform.OS === 'web' ? onBlur : undefined} className="flex-row items-stretch">
    {counted && <Pressable testID="open-orders-count" accessibilityRole="button"
      accessibilityLabel={`Open orders (${count})`} accessibilityState={{ expanded: listOpen }}
      onPress={() => onListOpenChange(!listOpen)} className="h-14 justify-center border-t border-r border-border bg-card px-3">
      <Text className="font-medium text-foreground tabular-nums">{`${count} ${listOpen === (position === 'bottom') ? '▾' : '▴'}`}</Text>
    </Pressable>}
    <View className="min-w-0 flex-1">
      <OpenSaleTabs sales={sales} currency={currency} onOverflowChange={setOverflowing}
        onSelect={(id) => { pressed(); onSelect(id); }}
        onNew={() => { pressed(); onNew(); }}
        onNewWhenBlank={pressed} />
    </View>
  </View>;
}

const AGE_TICK_MS = 60_000; // the age shows whole minutes
const ClockIcon = createSvgIcon('ClockIcon', () => <>
  <Path d="M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0" />
  <Path d="M12 7v5l3 3" />
</>);

/** ListRow, or its look alone without `onPress`: ListRow itself would keep the hover, the press tint and a tabindex. */
function SaleRow(props: ComponentProps<typeof ListRow>) {
  if (props.onPress) return <ListRow {...props} />;
  return <View testID={props.testID} className="flex-row items-center gap-3 border-b border-l-2 border-border border-l-transparent py-2 pl-2.5 pr-3">
    {props.leading}
    <View className="min-w-0 flex-1">{props.children}</View>
    {props.trailing}
  </View>;
}

const OthersHeading = () => <View testID="open-orders-others" className="border-b border-border px-3 pb-2 pt-4">
  <Text className="font-semibold text-foreground">Other cashiers</Text>
  <Text className="text-xs text-muted-foreground">Only their cashier can open them.</Text>
</View>;

/** v2's Open orders list: one row per open sale, oldest first, the one on screen highlighted; a tap switches to it. */
export function OpenOrdersList({ sales, others = [], currency, onSelect, onClose }: {
  sales: TillOpenSale[]; others?: TillOpenSale[]; currency: string; onSelect: (id: string) => void; onClose: () => void;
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
      {[...sales, ...others].flatMap((sale, index) => {
        const other = index >= sales.length;
        const since = sale.openedAt ?? sale.parkedAt;
        const age = openOrderAge(since, nowMs);
        const stale = isOpenOrderStale(since, nowMs);
        const ageColor = stale ? 'text-warning-text' : 'text-muted-foreground';
        return [index === sales.length && <OthersHeading key="others" />,
        <SaleRow key={sale.id} testID={`open-orders-row-${sale.id}`} selected={sale.current} onPress={other ? undefined : () => onSelect(sale.id)}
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
          {other && <Text testID={`open-orders-row-${sale.id}-cashier`} numberOfLines={1} className="text-xs text-foreground">{sale.cashierName}</Text>}
          <Text testID={`open-orders-row-${sale.id}-items`} numberOfLines={1} className="text-xs text-muted-foreground">
            {openOrderItems(sale)}
          </Text>
        </SaleRow>];
      })}
    </ScrollView>
  </View>;
}
