import { useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';
import { router } from 'expo-router';
import { Path } from 'react-native-svg';
import { summarizeOutboxHealth } from '@tallyui/pos';
import { createSvgIcon } from '@tallyui/components';
import { AppText as Text } from './app-text';
import { HealthCollections } from './health-collections';
import { HealthLogs } from './health-logs';
import { HealthPerformance } from './health-performance';
import { WarningIcon } from './warning-icon';
import { version as appVersion } from '../package.json';
import { healthReadiness } from '../lib/health-readiness';
import { useOutboxContext } from '../lib/outbox-context';
import { refreshPluginSummary, usePluginSummary } from '../lib/plugin-summary';
import { useRegister } from '../lib/register-context';
import type { Session } from '../lib/session';
import { SettingsGroup, SettingsRow } from '../lib/settings-layout';
import { formatBytes, storageUsageBytes } from '../lib/storage-usage';

const TickIcon = createSvgIcon('TickIcon', () => <Path d="M5 12l5 5l10 -10" />);
const banner = {
  checking: { title: 'Checking the store…', strip: 'border-border bg-muted', text: 'text-muted-foreground' },
  ready: { title: 'Ready to sell', strip: 'border-success bg-success/15', text: 'text-success' },
  warning: { title: 'Needs a look', strip: 'border-warning bg-warning/15', text: 'text-foreground' },
};

function Value({ testID, children }: { testID: string; children: string | number }) {
  return <Text testID={testID} className="text-sm text-foreground">{String(children)}</Text>;
}

export const HEALTH_PAGES = [
  { id: 'database', label: 'Database', description: 'The store this till talks to, and what it keeps on this device.' },
  { id: 'performance', label: 'Performance', description: "This till's requests to your store, hour by hour, kept on this device." },
  { id: 'logs', label: 'Logs', description: "This till's recent events: the last 200 warnings and errors, and the last 200 other events, kept on this device across reloads." },
] as const;
export type HealthPageId = typeof HEALTH_PAGES[number]['id'];

export function useHealthOverview(session: Session) {
  const { state: sales } = useOutboxContext();
  const { registerOutbox } = useRegister();
  const health = summarizeOutboxHealth(sales, registerOutbox.state);
  const salesAttention = health.sales.rejected + health.sales.stuck;
  // The answer the rail's Health dot shows too; opening the view reads /info afresh for both.
  const plugin = usePluginSummary(session);
  const readiness = healthReadiness(plugin, health);
  const [storage, setStorage] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    void refreshPluginSummary(session);
    void storageUsageBytes().then((bytes) => { if (live) setStorage(bytes); });
    return () => { live = false; };
  }, [session]);
  return { health, salesAttention, plugin, readiness, storage };
}

type Overview = ReturnType<typeof useHealthOverview>;
type HealthProps = { session: Session; overview: Overview };

function ReadinessBanner({ readiness }: Pick<Overview, 'readiness'>) {
  const { title, strip, text } = banner[readiness.state];
  return (
    <View testID="settings-health-ready" accessibilityLiveRegion="polite" aria-live="polite"
      className={`gap-1 rounded-md border px-3 py-2 ${strip}`}>
      <View className="flex-row items-center gap-2">
        {readiness.state === 'ready' && <TickIcon size={16} className="text-success" />}
        {readiness.state === 'warning' && <WarningIcon size={16} />}
        <Text testID="settings-health-ready-title" className={`text-sm font-semibold ${text}`}>{title}</Text>
      </View>
      {readiness.state === 'ready' && <Text testID="settings-health-ready-detail" className="text-sm text-muted-foreground">
        The store answers, its plugin is current and nothing is waiting to send.
      </Text>}
      {readiness.state === 'warning' && readiness.reasons.map((reason) =>
        <Text key={reason} testID="settings-health-ready-reason" className="text-sm text-foreground">{reason}</Text>)}
    </View>
  );
}

function StoreConnection({ session, overview: { plugin } }: HealthProps) {
  return (
    <SettingsGroup title="Store connection" description="Read-only." testID="settings-health">
      <SettingsRow label="Store URL" action={<Value testID="settings-health-store-url">{session.baseUrl}</Value>} />
      <SettingsRow label="Plugin contract" divider
        action={<Value testID="settings-health-plugin-contract">{plugin?.contract ?? 'Unknown'}</Value>} />
      <SettingsRow label="Plugin version" divider
        action={<Value testID="settings-health-plugin-version">{plugin?.version ?? 'Unknown'}</Value>} />
      <SettingsRow label="App version" divider action={<Value testID="settings-health-app-version">{appVersion}</Value>} />
    </SettingsGroup>
  );
}

function ThisDevice({ health, salesAttention, storage }: Overview) {
  return (
    <SettingsGroup divider title="This device"
      description="Sales keep working when the store cannot be reached; waiting changes send when it can.">
      <SettingsRow label="Storage used" action={<Value testID="settings-health-storage">{formatBytes(storage)}</Value>} />
      <SettingsRow label="Sales waiting to send" divider
        action={<Value testID="settings-health-sales-pending">{health.sales.pending}</Value>} />
      <SettingsRow label="Till updates waiting to send" divider
        action={<Value testID="settings-health-till-pending">{health.tillUpdates.pending}</Value>} />
      <SettingsRow label="Need attention" divider action={salesAttention > 0 ?
        <Pressable accessibilityRole="link" testID="settings-health-attention-link"
          onPress={() => router.push('/orders')} className="min-h-11 justify-center">
          <Text testID="settings-health-attention" className="text-sm text-primary">
            {`${salesAttention} ${salesAttention === 1 ? 'sale needs' : 'sales need'} attention · Review in Orders ›`}
          </Text>
        </Pressable> : <Value testID="settings-health-attention">{health.attention}</Value>} />
    </SettingsGroup>
  );
}

function CollectionsGroup({ title, session, overview: { salesAttention, storage } }: HealthProps & { title: string }) {
  return (
    <SettingsGroup divider title={title} description="What this till keeps on this device, beside what the store holds.">
      <HealthCollections session={session} salesStuck={salesAttention} storageBytes={storage} />
    </SettingsGroup>
  );
}

export function HealthPage({ id, session, overview }: HealthProps & { id: HealthPageId }) {
  if (id === 'logs') return <HealthLogs baseUrl={session.baseUrl} waiting={overview.health.sales.pending + overview.health.tillUpdates.pending} />;
  if (id === 'performance') return <HealthPerformance baseUrl={session.baseUrl} attention={overview.readiness.state === 'warning'} />;
  return <>
    <ReadinessBanner readiness={overview.readiness} />
    <StoreConnection session={session} overview={overview} />
    <ThisDevice {...overview} />
    <CollectionsGroup title="Collections" session={session} overview={overview} />
  </>;
}

/** Settings › Health: what this till talks to, what it holds and waits to send, and its recent warnings and errors. Read only. */
export function HealthSection({ session }: { session: Session }) {
  const overview = useHealthOverview(session);
  return <>
    <ReadinessBanner readiness={overview.readiness} />
    <StoreConnection session={session} overview={overview} />
    <ThisDevice {...overview} />
    <SettingsGroup divider title="Performance" description={HEALTH_PAGES[1].description} testID="health-performance">
      <HealthPage id="performance" session={session} overview={overview} />
    </SettingsGroup>
    <CollectionsGroup title="Database" session={session} overview={overview} />
    <SettingsGroup divider title="Logs" description={HEALTH_PAGES[2].description}>
      <HealthPage id="logs" session={session} overview={overview} />
    </SettingsGroup>
  </>;
}
