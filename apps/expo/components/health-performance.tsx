import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { performanceStatus, summarizeLast24h, summaryText, uptimeCells } from '../lib/performance-summary';
import { useRequestMetrics } from '../lib/request-metrics';
import { AppText as Text } from './app-text';
import { WarningIcon } from './warning-icon';

const swatches = { running: 'bg-success', errors: 'border border-warning', closed: 'border border-border' };
const legend = { running: 'running', errors: '⚠ errors that hour', closed: 'app closed' } as const;

export function HealthPerformance({ baseUrl, attention }: { baseUrl: string; attention: boolean }) {
  const buckets = useRequestMetrics(baseUrl);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const cells = uptimeCells(buckets, now);
  const hours = cells.map(({ hourStartMs }) => new Date(hourStartMs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
  const normal = performanceStatus(cells, attention) === 'normal';
  const peak = Math.max(...cells.map(({ requests }) => requests));
  return <View className="gap-4 px-4 py-3">
    <View className="flex-row flex-wrap items-center gap-1">
      <View testID="performance-status-line" className="flex-row items-center gap-1 shrink-0">
        {!normal && <WarningIcon size={16} />}
        <Text testID="performance-status" className={`text-sm font-semibold ${normal ? 'text-success' : 'text-foreground'}`}>
          {normal ? '✓ Normal' : '⚠ Needs attention'}
        </Text>
      </View>
      <Text testID="performance-summary" className="shrink text-sm text-muted-foreground">{summaryText(summarizeLast24h(buckets, now))}</Text>
    </View>
    <View testID="uptime-section" className="gap-2">
      <Text className="text-sm font-semibold text-foreground">Engine uptime</Text>
      <Text className="text-xs text-muted-foreground">Each cell is one hour of this till's requests to your store. An empty cell means the app was closed.</Text>
      <View className="flex-row gap-0.5">
        {cells.map(({ hourStartMs, state, requests, errors }, index) => {
          const detail = state === 'closed' ? 'app closed' : state === 'errors' ? `${requests} requests · ${errors} failed` : `${requests} requests, all ok`;
          return <View key={hourStartMs} testID={`uptime-cell-${index}`} accessible accessibilityLabel={`${hours[index]} — ${detail}`}
            className={`h-6 flex-1 items-center justify-center rounded-sm ${swatches[state]}`}>
            {state === 'errors' && <Text className="text-xs text-foreground">⚠</Text>}
          </View>;
        })}
      </View>
      <View className="flex-row justify-between">
        <Text className="text-xs text-muted-foreground">{hours[0]}</Text>
        <Text className="text-xs text-muted-foreground">{hours[12]}</Text>
        <Text className="text-xs text-muted-foreground">now ▸</Text>
      </View>
      <View testID="uptime-legend" className="flex-row flex-wrap gap-3">
        {(['running', 'errors', 'closed'] as const).map((state) => <View key={state} className="flex-row items-center gap-1">
          <View className={`h-3 w-3 rounded-sm ${swatches[state]}`} />
          <Text className="text-xs text-muted-foreground">{legend[state]}</Text>
        </View>)}
      </View>
    </View>
    <View testID="pos-requests-trend" className="gap-2">
      <Text className="text-sm font-semibold text-foreground">Requests to your store</Text>
      {cells.filter(({ requests }) => requests > 0).length < 2
        ? <Text testID="pos-requests-not-enough" className="text-xs text-muted-foreground">Not enough data yet — this trend fills in as the till runs.</Text>
        : <>
          <View className="h-16 flex-row items-end gap-0.5">
            {cells.map(({ hourStartMs, requests }, index) => <View key={hourStartMs} testID={`pos-requests-bar-${index}`} accessible
              accessibilityLabel={`${hours[index]} — ${requests} requests`} className="flex-1 rounded-t-sm bg-primary" style={{ height: `${requests / peak * 100}%` }} />)}
          </View>
          <Text testID="pos-requests-peak" className="text-xs text-muted-foreground">Busiest hour: {peak} requests</Text>
        </>}
    </View>
  </View>;
}
