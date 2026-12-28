import { View } from 'react-native';
import { minorToDecimal, type ClosureContext } from '@tallyui/pos';
import type { ClosureStats } from '../lib/closure-stats';
import { AppText as Text } from './app-text';

/** Discrepancy leads the Closures stat strip, as in v2. */
export function ClosuresStats({ stats, ctx, online, phone, more }: {
  stats: ClosureStats; ctx: ClosureContext; online: boolean; phone?: boolean; more?: boolean;
}) {
  const money = (minor: number) => ctx.formatMoney(minorToDecimal(minor, ctx.exponent));
  const signed = (minor: number) => minor < 0 ? `−${money(-minor)}` : `+${money(minor)}`;
  const of = (known: number) => ` · ${known} of ${stats.sessions} ${stats.sessions === 1 ? 'session' : 'sessions'}`;
  // v2's closure-stats.tsx colours only a complete, nonzero discrepancy online.
  const cards: { id: string; label: string; value: string; detail: string; tone?: string }[] = [
    { id: 'discrepancy', label: 'Discrepancy', value: stats.varianceMinor === 0 ? '—' : signed(stats.varianceMinor),
      detail: (['short', 'over', 'exact'] as const).filter(kind => stats[kind] > 0).map(kind => `${stats[kind]} ${kind}`).join(' · '),
      tone: !online || more || stats.varianceMinor === 0 ? undefined
        : stats.varianceMinor < 0 ? 'text-destructive' : 'text-success' },
    { id: 'sessions', label: 'Sessions', value: String(stats.sessions),
      detail: more ? `${stats.closed} loaded · more to load` : `${stats.open} open · ${stats.closed} closed` },
    { id: 'cash-open', label: 'Cash at open', value: money(stats.floatsMinor),
      detail: stats.floatsKnown === stats.sessions ? 'floats' : `floats${of(stats.floatsKnown)}` },
    { id: 'activity', label: 'Cash activity', value: signed(stats.activityMinor),
      detail: `sales − refunds ± movements${stats.activityKnown < stats.sessions ? of(stats.activityKnown) : ''}` },
    { id: 'cash-close', label: 'Cash at close', value: stats.closed === 0 ? '—' : money(stats.countedMinor),
      detail: stats.closed === 0 ? 'nothing closed yet' : stats.counts === 1 ? '1 count' : `${stats.counts} counts` },
  ];
  return <View testID="closures-stats" className={`flex-row border-b border-border${phone ? ' flex-wrap' : ''}`}>
    {cards.map((card, index) => <View key={card.id} testID={`closures-stat-${card.id}`}
      className={phone
        ? index === 0 ? 'w-full gap-0.5 p-3' : `w-1/2 gap-0.5 p-3 border-t border-border${index % 2 === 1 ? ' border-r' : ''}`
        : `flex-1 gap-0.5 p-3${index > 0 ? ' border-l border-border' : ''}`}>
      <Text className="text-sm text-foreground">{card.label}</Text>
      <Text testID={`closures-stat-${card.id}-value`}
        className={`${card.id === 'discrepancy' ? 'text-2xl font-bold' : 'text-lg font-semibold'} tabular-nums ${card.tone ?? 'text-foreground'}`}>{online ? card.value : '—'}</Text>
      <Text testID={`closures-stat-${card.id}-detail`} className="text-sm text-muted-foreground">{online ? card.detail : ''}</Text>
    </View>)}
  </View>;
}
