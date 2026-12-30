import { useEffect, useState } from 'react';
import { Platform, Pressable, ScrollView, useWindowDimensions, View } from 'react-native';
import { Button, SearchInput, Text as TallyText } from '@tallyui/components';
import { useAreaState } from '../lib/area-state';
import { useCatalogueSnapshot } from '../lib/catalogue-snapshot';
import { copyText } from '../lib/copy-text';
import { debugInfo, filterLogs, logCounts, logKind, logStatus, logTime, type LogKind, type LogsPill } from '../lib/health-logs';
import { formatLogLine, recentLogs, subscribeRecentLogs, type KeptLogEntry } from '../lib/logging';
import { markLogsSeen } from '../lib/logs-seen';
import type { PluginVersions } from '../lib/plugin-summary';
import { useNetworkOnline } from '../lib/use-network-online';
import { version as appVersion } from '../package.json';
import { AppText as Text } from './app-text';
import { RefundProcessedToast, useRefundProcessedToast } from './refund-processed-toast';

// Health and Settings switch to their split layout at this width.
const LOGS_TABLE_MIN_WIDTH = 768;
const STATUS_WIDTH = 'w-48 max-w-[25%]';
const COPY_FAILED = "Couldn't copy debug info";
const LEVEL_DOT = {
  error: 'bg-destructive', warn: 'bg-warning', action: 'bg-primary', sync: 'bg-info',
  info: 'bg-muted-foreground', debug: 'bg-muted-foreground',
};

function LogLevel({ level, active, onPress, table }: {
  level: LogKind; active: boolean; onPress: () => void; table: boolean;
}) {
  return <Pressable role="button" aria-pressed={active} accessibilityState={{ selected: active }} hitSlop={16}
    accessibilityLabel={active ? 'Show every level' : `Show only ${level}`} onPress={onPress}
    className={`flex-row items-center gap-1 ${table ? 'w-20' : ''}`}>
    <View className={`h-2 w-2 rounded-full ${LEVEL_DOT[level]}`} />
    <Text testID="settings-health-log-level" className="text-sm text-foreground">{level}</Text>
  </Pressable>;
}

function LogScope({ entry: { scope, count = 1, lastSeen }, now }: { entry: KeptLogEntry; now: number }) {
  return <View className="flex-row flex-wrap items-center gap-x-2">
    <Text testID="settings-health-log-scope" className="font-mono text-xs text-muted-foreground">{scope}</Text>
    {count > 1 && <View className="rounded-full bg-muted px-2">
      <Text testID="settings-health-log-count" className="text-xs text-muted-foreground">×{count.toLocaleString()}</Text>
    </View>}
    {count > 1 && lastSeen !== undefined &&
      <Text testID="settings-health-log-last" className="text-xs text-muted-foreground">last {logTime(lastSeen, now)}</Text>}
  </View>;
}

export function HealthLogs({ baseUrl, email, waiting, plugin, fill }: {
  baseUrl: string; email: string; waiting: number; plugin: PluginVersions | null; fill: boolean;
}) {
  const online = useNetworkOnline();
  const snapshot = useCatalogueSnapshot();
  const catalogue = snapshot?.baseUrl === baseUrl ? snapshot : null;
  const showTable = useWindowDimensions().width >= LOGS_TABLE_MIN_WIDTH;
  const [logs, setLogs] = useState(recentLogs);
  const toast = useRefundProcessedToast('settings-health-copy-toast');
  const owner = { baseUrl, email };
  const [pill, setPill] = useAreaState<LogsPill>(owner, 'healthLogs.pill', 'all');
  const [level, setLevel] = useAreaState<LogKind | null>(owner, 'healthLogs.level', null);
  const [query, setQuery] = useAreaState(owner, 'healthLogs.query', '');
  useEffect(() => {
    const refresh = () => {
      markLogsSeen({ baseUrl, email });
      setLogs(recentLogs());
    };
    refresh();
    return subscribeRecentLogs(refresh);
  }, [baseUrl, email]);
  const onCopy = () => {
    toast.clear();
    copyText(debugInfo({
      generatedAt: new Date().toISOString(), appVersion, online,
      // Read only while the device is online, so the catalogue's 'offline' means the request itself failed.
      storeAnswering: catalogue?.pullState !== 'error' && catalogue?.pullState !== 'offline',
      lastStoreCheck: catalogue?.lastSyncedAt ?? null,
      platform: Platform.OS === 'web' ? Platform.OS : `${Platform.OS} ${Platform.Version}`,
      medusaVersion: plugin?.medusaVersion ?? null, pluginVersion: plugin?.version ?? null,
      pluginContract: plugin?.contract ?? null, eventsToday, errorsToday, stuckRecords, waiting,
      lines: logs.map(formatLogLine),
    })).then(() => {
      // As in v2's logs/index.tsx, the native share sheet confirms success.
      if (Platform.OS === 'web') toast.show('Debug info copied');
    }, () => toast.show(COPY_FAILED));
  };
  const now = Date.now();
  const { eventsToday, errorsToday, stuckRecords } = logCounts(logs, now);
  const filtered = filterLogs(logs, pill, query, level);
  // Match v2's Stat onPress: stuck opens Sync because stuck records can be warnings.
  const figures = [
    ['events', 'events today', eventsToday, 'text-foreground', 'all'],
    ['errors', 'errors today', errorsToday, errorsToday > 0 ? 'text-destructive' : 'text-foreground', 'errors'],
    ['stuck', 'stuck records', stuckRecords, stuckRecords > 0 ? 'text-destructive' : 'text-success', 'sync'],
    ['waiting', 'changes waiting to send', waiting, waiting > 0 ? 'text-destructive' : 'text-success', null],
  ] as const;
  const empty = !logs.length ? <Text testID="settings-health-logs-empty" className="text-sm text-muted-foreground">Nothing logged on this device yet.</Text>
    : !filtered.length ? <Text testID="settings-health-logs-no-match" className="text-sm text-muted-foreground">No log entries match.</Text>
    : null;
  const rows = filtered.map((entry, index) => {
    const kind = logKind(entry);
    const active = kind === level;
    const levelButton = <LogLevel level={kind} active={active} table={showTable} onPress={() => setLevel(active ? null : kind)} />;
    const ok = entry.syncRecord?.outcome === 'ok';
    const chip = !ok && entry.syncRecord?.code && (entry.level === 'error' || entry.level === 'warn');
    // v2's CodeChip (logs/ledger.tsx): the code in a pale red tint, monospace and semibold.
    const tone = ok ? 'text-success' : chip ? 'text-destructive-text' : 'text-foreground';
    const status = <Text testID="settings-health-log-status" numberOfLines={1}
      className={`shrink max-w-full ${tone} ${chip ? 'rounded-md bg-destructive/15 px-2 py-0.5 font-mono text-xs font-semibold' : 'text-sm'}`}>{logStatus(entry)}</Text>;
    return showTable ? <View key={`${entry.timestamp}-${index}`} testID="settings-health-log-line" className="flex-row items-baseline gap-2 border-t border-border py-2">
      <Text testID="settings-health-log-time" className="w-24 font-mono text-xs tabular-nums text-muted-foreground">{logTime(entry.timestamp, now)}</Text>
      {levelButton}
      <View className="flex-1">
        <Text testID="settings-health-log-event" className="text-sm text-foreground">{entry.message}</Text>
        <LogScope entry={entry} now={now} />
      </View>
      <View className={`${STATUS_WIDTH} items-end`}>{status}</View>
    </View> : <View key={`${entry.timestamp}-${index}`} testID="settings-health-log-line" className="flex-col gap-1 border-t border-border py-2">
      <View className="flex-row items-center gap-2">
        <Text testID="settings-health-log-time" className="font-mono text-xs tabular-nums text-muted-foreground">{logTime(entry.timestamp, now)}</Text>
        {levelButton}
        <View className="flex-1" />
        {status}
      </View>
      <Text testID="settings-health-log-event" className="text-sm text-foreground">{entry.message}</Text>
      <LogScope entry={entry} now={now} />
    </View>;
  });
  return <View className={fill ? 'flex-1 min-h-0 gap-3 px-4 py-3' : 'gap-3 px-4 py-3'}>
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
      <Button variant="outline" testID="settings-health-copy" className="ml-auto min-h-11" onPress={onCopy}>
        <TallyText>{Platform.OS === 'web' ? 'Copy debug info' : 'Share debug info'}</TallyText>
      </Button>
    </View>
    {toast.text && <RefundProcessedToast testID={toast.testID} text={toast.text} tone={toast.text === COPY_FAILED ? 'error' : 'success'} />}
    <SearchInput value={query} onChangeText={setQuery} placeholder="Search Logs" accessibilityLabel="Search Logs" testID="settings-health-logs-search" />
    <View className="flex-row flex-wrap gap-2">{(['all', 'actions', 'errors', 'sync'] as const).map(value => {
      const selected = pill === value;
      return <Pressable key={value} role="button" accessibilityState={{ selected }} aria-pressed={selected}
        testID={`settings-health-logs-pill-${value}`} onPress={() => setPill(value)}
        className={`min-h-11 flex-row items-center rounded-full border px-3 ${selected ? 'border-primary/30 bg-primary/10' : 'border-border bg-card'}`}>
        <Text className={selected ? 'text-primary' : 'text-foreground'}>{value[0]!.toUpperCase() + value.slice(1)}</Text>
      </Pressable>;
    })}
      {level && <Pressable role="button" testID="settings-health-logs-level-chip"
        accessibilityLabel={`Remove ${level} filter`} onPress={() => setLevel(null)}
        className="min-h-11 flex-row items-center rounded-full border border-primary/30 bg-primary/10 px-3">
        <Text className="text-primary">{level} ✕</Text>
      </Pressable>}
    </View>
    {!fill && empty ? empty : <View className={fill ? 'flex-1 min-h-0' : undefined}>
      {empty ?? (showTable && <View testID="settings-health-logs-header" className="flex-row gap-2 pb-2">
        {Object.entries({ TIME: 'w-24', LEVEL: 'w-20', EVENT: 'flex-1', STATUS: `${STATUS_WIDTH} text-right` }).map(([label, width]) =>
          <Text key={label} className={`${width} text-xs text-muted-foreground`}>{label}</Text>)}
      </View>)}
      {fill ? <ScrollView testID="settings-health-logs-rows" className="flex-1 min-h-0">{rows}</ScrollView> : rows}
    </View>}
    {/* v2 (logs/ledger.tsx footer, docs support/logs.mdx) counts loaded of matching entries; this list shows every match. */}
    {logs.length > 0 && <Text testID="settings-health-logs-showing" className="text-xs text-muted-foreground">Showing {filtered.length.toLocaleString()} of {filtered.length.toLocaleString()}</Text>}
  </View>;
}
