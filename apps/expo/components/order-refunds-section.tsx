import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { Notice, Text } from '@tallyui/components';
import type { StoreOrder } from '@tallyui/core';
import { capturedMinor, countsTowardPaid, type PaymentLegStatus, type PosOrder, type PosRefund } from '@tallyui/pos';
import { formatRefundAge } from '../lib/format-date';
import { exactRefundMinor } from './order-refund-flow';

type Money = (minor: number) => string;
// A refund figure, shown negative as v2 does: U+2212 before the formatted absolute amount, never a formatted negative.
// Zero has no sign, as in v2 (an untaxed line's tax).
export const minus = (money: Money, minor: number) => (minor === 0 ? money(0) : `−${money(Math.abs(minor))}`);
const signed = (money: Money, minor: number) => (minor < 0 ? minus(money, minor) : money(minor));

/**
 * A till sale's paid on Medusa's exact basis, the basis its refunds are on: the captured legs less the cash rounding
 * (ADR-094) of each leg that counts. A voided or failed leg's rounding was never taken, so it is not subtracted.
 * PosOrderPayment does not declare the leg's status that capturedMinor reads; it is typed here so countsTowardPaid can too.
 */
export function exactPaidMinor(order: { payments: readonly (PosOrder['payments'][number] & { status?: PaymentLegStatus })[];
  cashRoundings?: PosOrder['cashRoundings'] }): number {
  const counted = new Set(order.payments.filter(countsTowardPaid).map((leg) => leg.id));
  return capturedMinor(order.payments)
    - (order.cashRoundings ?? []).reduce((total, rounding) => total + (counted.has(rounding.paymentId) ? rounding.minor : 0), 0);
}

// v2 compares with the order total, but Medusa's total shrinks after a return, so compare with what was paid.
export function isPartiallyRefunded(paidMinor: number, refundedMinor: number | null): boolean {
  return refundedMinor !== null && refundedMinor > 0 && refundedMinor < paidMinor;
}

/** v2's Net Payment: paid less refunded, never clamped. */
export function NetPaymentRow({ testID, money, paidMinor, refundedMinor }: { testID: string; money: Money; paidMinor: number; refundedMinor: number }) {
  const hasRefund = refundedMinor > 0;
  return <>
    {hasRefund ? <RefundRow testID={`${testID}-refund`} money={money} refundedMinor={refundedMinor} /> : null}
    <View className={`flex-row justify-between${hasRefund ? ' border-t border-border pt-2' : ''}`}>
      <Text className="text-sm font-bold text-foreground">Net Payment</Text>
      <Text testID={testID} className="text-sm font-bold text-foreground">{signed(money, paidMinor - refundedMinor)}</Text>
    </View>
  </>;
}

/** v2's red Refund row: the refunded total, negative. */
export function RefundRow({ testID, money, refundedMinor }: { testID: string; money: Money; refundedMinor: number }) {
  return <View className="flex-row justify-between">
    <Text className="text-sm text-destructive">Refund</Text>
    <Text testID={testID} className="text-sm text-destructive">{minus(money, refundedMinor)}</Text>
  </View>;
}

type Card = {
  id: string;
  stamp?: { createdAt: string; by?: string };
  amountMinor: number; reason?: string; pending: boolean;
  lines?: { orderLineId: string; quantity: number; taxMinor?: number; netMinor?: number }[];
};

/**
 * v2's Refunds section: pending refunds first, then dated store refunds, then undated ones in store order.
 * A pending refund has no money per line on the till, so its TAX and TOTAL read "—".
 */
export function OrderRefundsSection({ storeOrder, pending, money, testID, stamps, formatDate, details, onRetry }: {
  details?: 'loading' | 'failed'; onRetry?: () => void;
  stamps?: ReadonlyMap<string, { createdAt: string; by?: string }>; formatDate?: (iso: string) => string;
  storeOrder: StoreOrder | null | undefined; pending: readonly PosRefund[]; money: Money; testID: string;
}) {
  const cards: Card[] = [
    ...(storeOrder?.refunds ?? []).map((refund) => ({ id: refund.id, amountMinor: refund.amountMinor, reason: refund.reason, lines: refund.lines, pending: false, stamp: stamps?.get(refund.id) })),
    ...pending.map((record) => ({ id: record.id, amountMinor: exactRefundMinor(record), reason: record.envelope.payload.reason, pending: true,
      stamp: { createdAt: record.createdAt },
      lines: record.envelope.payload.lines.filter((line) => line.quantity > 0).map(({ orderLineId, quantity }) => ({ orderLineId, quantity })) })),
  ];
  const [now = new Date(), setNow] = useState<Date>();
  // Callers still pass formatDate to enable both the date and By lines.
  const hasRecentStamp = !!formatDate && cards.some(({ stamp }) => {
    if (!stamp) return false;
    const diff = now.getTime() - Date.parse(stamp.createdAt);
    return diff >= -60_000 && diff < 24 * 3_600_000;
  });
  useEffect(() => {
    if (!hasRecentStamp) {
      setNow(undefined);
      return;
    }
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, [hasRecentStamp]);
  if (!cards.length) return null;
  const sum = cards.reduce((total, card) => total + card.amountMinor, 0);
  cards.sort((a, b) => {
    if (a.pending !== b.pending) return a.pending ? -1 : 1;
    if (!a.stamp) return b.stamp ? 1 : 0;
    if (!b.stamp) return -1;
    return Date.parse(b.stamp.createdAt) - Date.parse(a.stamp.createdAt);
  });
  const line = (id: string) => storeOrder?.lines.find((candidate) => candidate.id === id);
  // v2's Refunds is a section of its own (orders/view/sections/_section.tsx): a rule across the sheet, then the heading.
  return <View testID={testID} className="-mx-4 mt-3 gap-2 border-t border-border px-4 pt-4">
    <View className="flex-row items-center justify-between">
      <Text className="text-sm font-semibold text-foreground">Refunds</Text>
      <Text testID={`${testID}-summary`} className="text-xs text-muted-foreground">
        {`${cards.length} ${cards.length === 1 ? 'refund' : 'refunds'} · ${minus(money, sum)}`}</Text>
    </View>
    {details === 'failed' ? <Notice tone="bad" testID={`${testID}-failed`} title="Could not load refund details."
      actions={[{ label: 'Retry', testID: `${testID}-retry`, onPress: () => onRetry?.() }]} /> : null}
    {cards.map((card, i) => {
      const id = `${testID}-card-${i}`;
      const reason = card.reason?.trim();
      return <View key={card.id} testID={id} className="overflow-hidden rounded-md border border-border">
        {/* As in v2 (orders/view/sections/refunds.tsx), let long refund references wrap beside the amount. */}
        <View className={`flex-row items-start justify-between gap-3${reason || card.lines?.length ? ' border-b border-border/60' : ''} bg-destructive/5 px-3 py-2.5`}>
          <View className="min-w-0 flex-1">
            <Text testID={`${id}-title`} className="text-xs font-medium tabular-nums text-foreground">
              {card.pending || !card.id ? `Refund ${cards.length - i}` : `Refund #${card.id}`}</Text>
            {formatDate && card.stamp ? <Text testID={`${id}-date`} className="text-xs text-muted-foreground">{formatRefundAge(card.stamp.createdAt, now)}</Text> : null}
            {card.pending ? <Text className="text-xs text-muted-foreground">Awaiting store</Text> : null}
          </View>
          <View className="items-end">
            <Text testID={`${id}-amount`} className="text-sm font-semibold text-destructive">{minus(money, card.amountMinor)}</Text>
            {formatDate && card.stamp?.by ? <Text testID={`${id}-by`} className="text-right text-xs text-muted-foreground">{`By ${card.stamp.by}`}</Text> : null}
          </View>
        </View>
        {reason ? <Text testID={`${id}-reason`} className={`px-3 py-2 text-xs italic text-foreground/80${card.lines?.length ? ' border-b border-border/60' : ''}`}>
          {`“${reason}”`}</Text> : null}
        {card.lines?.length ? <View className="gap-1 px-3 py-2">
          <View className="flex-row items-baseline gap-2 border-b border-border/40 pb-1">
            <Text className="flex-1 text-xs text-muted-foreground">PRODUCT</Text>
            <Text className="w-8 text-right text-xs text-muted-foreground">QTY</Text>
            <Text className="w-14 text-right text-xs text-muted-foreground">TAX</Text>
            <Text className="w-16 text-right text-xs text-muted-foreground">TOTAL</Text>
          </View>
          {card.lines.map((row, j) => {
            const sold = line(row.orderLineId);
            return <View key={j} testID={`${id}-line-${j}`} className="flex-row items-baseline gap-2 py-1">
              <View className="flex-1 flex-row flex-wrap items-center gap-2">
                <Text className="text-xs text-foreground">{sold?.name || '—'}</Text>
                {sold?.sku ? <View className="rounded bg-primary/10 px-1 py-0.5">
                  <Text className="text-xs font-medium tabular-nums text-primary">{sold.sku}</Text>
                </View> : null}
              </View>
              <Text className="w-8 text-right tabular-nums text-xs text-muted-foreground">{`−${row.quantity}`}</Text>
              <Text className="w-14 text-right tabular-nums text-xs text-muted-foreground">{row.taxMinor === undefined ? '—' : minus(money, row.taxMinor)}</Text>
              <Text className="w-16 text-right tabular-nums text-xs text-foreground">{row.netMinor === undefined ? '—' : minus(money, row.netMinor)}</Text>
            </View>;
          })}
        </View> : null}
      </View>;
    })}
    {details === 'loading' ? <View testID={`${testID}-loading`} className="gap-2">
      <View className="h-4 w-1/3 rounded bg-muted" />
      <View className="h-4 w-2/3 rounded bg-muted" />
    </View> : null}
  </View>;
}
