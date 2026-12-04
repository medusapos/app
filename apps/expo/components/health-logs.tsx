import { useEffect, useState } from 'react';
import { Platform, Pressable, Share, View } from 'react-native';
import { Button, SearchInput, Text as TallyText } from '@tallyui/components';
import { filterLogs, logCounts, logStatus, logTime, type LogsPill } from '../lib/health-logs';
import { formatLogLine, recentLogs, subscribeRecentLogs } from '../lib/logging';
import { AppText as Text } from './app-text';

async function copyText(text: string): Promise<void> {
  if (Platform.OS === 'web') {
    if (!globalThis.navigator?.clipboard?.writeText) throw new Error('No clipboard');
    await globalThis.navigator.clipboard.writeText(text);
  } else {
    await Share.share({ message: text });
  }
}

export function HealthLogs({ waiting }: { waiting: number }) {
  const [logs, setLogs] = useState(recentLogs);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [pill, setPill] = useState<LogsPill>('all');
  const [query, setQuery] = useState('');
  useEffect(() => {
    setLogs(recentLogs());
    return subscribeRecentLogs(() => setLogs(recentLogs()));
  }, []);
  const onCopy = () => {
    setCopyStatus(null);
    copyText(logs.map(formatLogLine).join('\n')).then(() => setCopyStatus('Copied'), () => setCopyStatus('Could not copy'));
  };
  const now = Date.now();
  const { eventsToday, errorsToday, stuckRecords } = logCounts(logs, now);
  const filtered = filterLogs(logs, pill, query);
  const figures = [
    ['events', 'events today', eventsToday, 'text-foreground'],
    ['errors', 'errors today', errorsToday, errorsToday > 0 ? 'text-destructive' : 'text-foreground'],
    ['stuck', 'stuck records', stuckRecords, stuckRecords > 0 ? 'text-destructive' : 'text-foreground'],
    ['waiting', 'changes waiting to send', waiting, waiting === 0 ? 'text-success' : 'text-foreground'],
  ] as const;
  return <View className="gap-3 px-4 py-3">
    <View className="flex-row flex-wrap items-center gap-3">
      {figures.map(([id, label, count, color]) => <View key={id}>
        <Text testID={`settings-health-logs-${id}`} className={`text-lg font-semibold ${color}`}>{count}</Text>
        <Text className="text-xs text-muted-foreground">{label}</Text>
      </View>)}
      <View className="ml-auto items-end">
        <Button variant="outline" testID="settings-health-copy" className="min-h-11" disabled={logs.length === 0} onPress={onCopy}>
          <TallyText>Copy logs</TallyText>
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
        <View testID="settings-health-logs-header" className="flex-row gap-2 pb-2">
          {Object.entries({ TIME: 'w-24', LEVEL: 'w-20', EVENT: 'flex-1', STATUS: 'w-16 text-right' }).map(([label, width]) =>
            <Text key={label} className={`${width} text-xs text-muted-foreground`}>{label}</Text>)}
        </View>
        {filtered.map((entry, index) => <View key={`${entry.timestamp}-${index}`} testID="settings-health-log-line" className="flex-row gap-2 border-t border-border py-2">
          <Text testID="settings-health-log-time" className="w-24 text-sm text-foreground">{logTime(entry.timestamp, now)}</Text>
          <View className="w-20 flex-row items-center gap-1">
            <View className={`h-2 w-2 rounded-full ${entry.level === 'error' ? 'bg-destructive' : entry.level === 'warn' ? 'bg-warning' : 'bg-muted-foreground'}`} />
            <Text testID="settings-health-log-level" className="text-sm text-foreground">{entry.level}</Text>
          </View>
          <View className="flex-1">
            <Text testID="settings-health-log-event" className="text-sm text-foreground">{entry.message}</Text>
            <Text testID="settings-health-log-scope" className="text-xs text-muted-foreground">{entry.scope}</Text>
          </View>
          <Text testID="settings-health-log-status" className="w-16 text-right text-sm text-foreground">{logStatus(entry)}</Text>
        </View>)}
      </View>}
    {logs.length > 0 && <Text testID="settings-health-logs-showing" className="text-xs text-muted-foreground">Showing {filtered.length} of {logs.length}</Text>}
  </View>;
}
