import { useEffect, useState } from 'react';
import { Platform, Pressable, Share, useWindowDimensions, View } from 'react-native';
import type { LogEntry } from '@tallyui/pos';
import { Button, SearchInput, Text as TallyText } from '@tallyui/components';
import { debugInfo, filterLogs, logCounts, logStatus, logTime, type LogsPill } from '../lib/health-logs';
import { formatLogLine, recentLogs, subscribeRecentLogs } from '../lib/logging';
import { markLogsSeen } from '../lib/logs-seen';
import type { PluginSummary } from '../lib/plugin-summary';
import { useNetworkOnline } from '../lib/use-network-online';
import { version as appVersion } from '../package.json';
import { AppText as Text } from './app-text';

// Health and Settings switch to their split layout at this width.
const LOGS_TABLE_MIN_WIDTH = 768;

function LogLevel({ level }: { level: LogEntry['level'] }) {
  return <>
    <View className={`h-2 w-2 rounded-full ${level === 'error' ? 'bg-destructive' : level === 'warn' ? 'bg-warning' : 'bg-muted-foreground'}`} />
    <Text testID="settings-health-log-level" className="text-sm text-foreground">{level}</Text>
  </>;
}

async function copyText(text: string): Promise<void> {
  if (Platform.OS === 'web') {
    if (!globalThis.navigator?.clipboard?.writeText) throw new Error('No clipboard');
    await globalThis.navigator.clipboard.writeText(text);
  } else {
    await Share.share({ message: text });
  }
}

export function HealthLogs({ baseUrl, email, waiting, plugin }: {
  baseUrl: string; email: string; waiting: number; plugin: PluginSummary | null;
}) {
  const online = useNetworkOnline();
  const showTable = useWindowDimensions().width >= LOGS_TABLE_MIN_WIDTH;
  const [logs, setLogs] = useState(recentLogs);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [pill, setPill] = useState<LogsPill>('all');
  const [query, setQuery] = useState('');
  useEffect(() => {
    const refresh = () => {
      markLogsSeen({ baseUrl, email });
      setLogs(recentLogs());
    };
    refresh();
    return subscribeRecentLogs(refresh);
  }, [baseUrl, email]);
  const onCopy = () => {
    setCopyStatus(null);
    copyText(debugInfo({
      generatedAt: new Date().toISOString(), appVersion, online,
      platform: Platform.OS === 'web' ? Platform.OS : `${Platform.OS} ${Platform.Version}`,
      medusaVersion: plugin?.medusaVersion ?? null, pluginVersion: plugin?.version ?? null,
      pluginContract: plugin?.contract ?? null, eventsToday, errorsToday, stuckRecords, waiting,
      lines: logs.map(formatLogLine),
    })).then(() => setCopyStatus('Debug info copied'), () => setCopyStatus("Couldn't copy debug info"));
  };
  const now = Date.now();
  const { eventsToday, errorsToday, stuckRecords } = logCounts(logs, now);
  const filtered = filterLogs(logs, pill, query);
  // Match v2's Stat onPress: stuck opens Sync because stuck records can be warnings.
  const figures = [
    ['events', 'events today', eventsToday, 'text-foreground', 'all'],
    ['errors', 'errors today', errorsToday, errorsToday > 0 ? 'text-destructive' : 'text-foreground', 'errors'],
    ['stuck', 'stuck records', stuckRecords, stuckRecords > 0 ? 'text-destructive' : 'text-success', 'sync'],
    ['waiting', 'changes waiting to send', waiting, waiting > 0 ? 'text-destructive' : 'text-success', null],
  ] as const;
  return <View className="gap-3 px-4 py-3">
    <View className="flex-row flex-wrap items-center gap-3">
      {figures.map(([id, label, count, color, filter]) => {
        const content = <>
          <Text testID={`settings-health-logs-${id}`} className={`text-lg font-semibold ${color}`}>{count}</Text>
          <Text className="text-xs text-muted-foreground">{label}</Text>
        </>;
        return filter === null ? <View key={id}>{content}</View> :
          <Pressable key={id} role="button" className="min-h-11 justify-center" testID={`settings-health-logs-${id}-filter`}
            accessibilityLabel={`${count} ${label}`} onPress={() => setPill(filter)}>{content}</Pressable>;
      })}
      <View className="ml-auto items-end">
        <Button variant="outline" testID="settings-health-copy" className="min-h-11" onPress={onCopy}>
          <TallyText>{Platform.OS === 'web' ? 'Copy debug info' : 'Share debug info'}</TallyText>
        </Button>
        <Text testID="settings-health-copy-status" accessibilityLiveRegion="polite" aria-live="polite" className="text-sm text-muted-foreground">{copyStatus ?? ''}</Text>
      </View>
    </View>
    <SearchInput value={query} onChangeText={setQuery} placeholder="Search Logs" accessibilityLabel="Search Logs" testID="settings-health-logs-search" />
    <View className="flex-row flex-wrap gap-2">{(['all', 'actions', 'errors', 'sync'] as const).map(value => {
      const selected = pill === value;
      return <Pressable key={value} role="button" accessibilityState={{ selected }} aria-pressed={selected}
        testID={`settings-health-logs-pill-${value}`} onPress={() => setPill(value)}
        className={`min-h-11 flex-row items-center rounded-full border px-3 ${selected ? 'border-primary/30 bg-primary/10' : 'border-border bg-card'}`}>
        <Text className={selected ? 'text-primary' : 'text-foreground'}>{value[0]!.toUpperCase() + value.slice(1)}</Text>
      </Pressable>;
    })}</View>
    {!logs.length ? <Text testID="settings-health-logs-empty" className="text-sm text-muted-foreground">Nothing logged on this device yet.</Text>
      : !filtered.length ? <Text testID="settings-health-logs-no-match" className="text-sm text-muted-foreground">No log entries match.</Text>
      : <View>
        {showTable && <View testID="settings-health-logs-header" className="flex-row gap-2 pb-2">
          {Object.entries({ TIME: 'w-24', LEVEL: 'w-20', EVENT: 'flex-1', STATUS: 'w-16 text-right' }).map(([label, width]) =>
            <Text key={label} className={`${width} text-xs text-muted-foreground`}>{label}</Text>)}
        </View>}
        {filtered.map((entry, index) => showTable ? <View key={`${entry.timestamp}-${index}`} testID="settings-health-log-line" className="flex-row gap-2 border-t border-border py-2">
          <Text testID="settings-health-log-time" className="w-24 text-sm text-foreground">{logTime(entry.timestamp, now)}</Text>
          <View className="w-20 flex-row items-center gap-1">
            <LogLevel level={entry.level} />
          </View>
          <View className="flex-1">
            <Text testID="settings-health-log-event" className="text-sm text-foreground">{entry.message}</Text>
            <Text testID="settings-health-log-scope" className="text-xs text-muted-foreground">{entry.scope}</Text>
          </View>
          <Text testID="settings-health-log-status" className="w-16 text-right text-sm text-foreground">{logStatus(entry)}</Text>
        </View> : <View key={`${entry.timestamp}-${index}`} testID="settings-health-log-line" className="flex-col gap-1 border-t border-border py-2">
          <View className="flex-row items-center gap-2">
            <Text testID="settings-health-log-time" className="text-sm text-foreground">{logTime(entry.timestamp, now)}</Text>
            <LogLevel level={entry.level} />
            <View className="flex-1" />
            <Text testID="settings-health-log-status" className="text-sm text-foreground">{logStatus(entry)}</Text>
          </View>
          <Text testID="settings-health-log-event" className="text-sm text-foreground">{entry.message}</Text>
          <Text testID="settings-health-log-scope" className="text-xs text-muted-foreground">{entry.scope}</Text>
        </View>)}
      </View>}
    {logs.length > 0 && <Text testID="settings-health-logs-showing" className="text-xs text-muted-foreground">Showing {filtered.length} of {logs.length}</Text>}
  </View>;
}
