import { useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';
import { router } from 'expo-router';
import { summarizeOutboxHealth } from '@tallyui/pos';
import { CheckIcon, Notice } from '@tallyui/components';
import { AppText as Text } from './app-text';
import { HealthCollections } from './health-collections';
import { QueuedEmailsPanel } from './health-queued-emails';
import { HealthLogs } from './health-logs';
import { HealthPerformance } from './health-performance';
import { version as appVersion } from '../package.json';
import { deviceRecordCount, useHealthCollections } from '../lib/health-collections';
import { healthReadiness } from '../lib/health-readiness';
import { useOutboxContext } from '../lib/outbox-context';
import { refreshPluginSummary, usePluginSummary, usePluginVersions } from '../lib/plugin-summary';
import { useRegister } from '../lib/register-context';
import type { Session } from '../lib/session';
import { SettingsGroup, SettingsRow } from '../lib/settings-layout';
import { formatBytes, storageUsageBytes } from '../lib/storage-usage';
import { useNetworkOnline } from '../lib/use-network-online';

function Value({ testID, children }: { testID: string; children: string | number }) {
  return <Text testID={testID} className="text-sm text-foreground">{String(children)}</Text>;
}

export const HEALTH_PAGES = [
  { id: 'database', label: 'Database', description: 'Your store, on this device — sales keep working even if your server does not.' },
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
  const versions = usePluginVersions(session);
  const readiness = healthReadiness(plugin, health);
  const [storage, setStorage] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    void refreshPluginSummary(session);
    void storageUsageBytes().then((bytes) => { if (live) setStorage(bytes); });
    return () => { live = false; };
  }, [session]);
  return { health, salesAttention, versions, readiness, storage };
}

type Overview = ReturnType<typeof useHealthOverview>;
type HealthProps = { session: Session; overview: Overview; onUnauthorized?: () => void };

function HealthStrip({ overview: { readiness, health, storage }, records, products }: { overview: Overview; records: number | null; products: number | null }) {
  const ready = (products ?? 0) > 0;
  const waiting = health.sales.pending + health.tillUpdates.pending;
  const figures = [
    ['records', 'records on this device', records?.toLocaleString() ?? '—', 'text-foreground'],
    ['storage', 'storage used', storage === null ? null : formatBytes(storage), 'text-foreground'],
    ['waiting', 'changes waiting to send', waiting, waiting > 0 ? 'text-destructive' : 'text-success'],
  ] as const;
  return (
    <View className="gap-3">
      <View testID="settings-health-strip" className="flex-row flex-wrap items-center gap-x-6 gap-y-3 border-b border-border pb-3">
        <View testID="settings-health-ready" accessibilityLiveRegion="polite" aria-live="polite">
          <View className="flex-row items-center gap-2">
            {ready && <CheckIcon size={16} className="text-success" />}
            <Text testID="settings-health-ready-title" className={`text-lg font-semibold ${ready ? 'text-success' : 'text-foreground'}`}>
              {ready ? 'Ready to sell' : 'Preparing…'}
            </Text>
          </View>
          <Text className="text-xs text-muted-foreground">catalogue on this device</Text>
        </View>
        {figures.map(([id, label, value, color]) => value !== null && <View key={id}>
          <Text testID={`settings-health-${id}`} className={`text-lg font-semibold ${color}`}>{value}</Text>
          <Text className="text-xs text-muted-foreground">{label}</Text>
        </View>)}
      </View>
      {readiness.state === 'ready' && <Text testID="settings-health-ready-detail" className="text-sm text-muted-foreground">
        The store answers, its plugin is current and nothing is waiting to send.
      </Text>}
      {readiness.state === 'warning' && readiness.reasons.map((reason) =>
        <Text key={reason} testID="settings-health-ready-reason" className="text-sm text-foreground">{reason}</Text>)}
    </View>
  );
}

function StoreConnection({ session, overview: { versions } }: HealthProps) {
  return (
    <SettingsGroup title="Store connection" description="Read-only." testID="settings-health">
      <SettingsRow label="Store URL" action={<Value testID="settings-health-store-url">{session.baseUrl}</Value>} />
      <SettingsRow label="Plugin contract" divider
        action={<Value testID="settings-health-plugin-contract">{versions.contract ?? 'Unknown'}</Value>} />
      <SettingsRow label="Plugin version" divider
        action={<Value testID="settings-health-plugin-version">{versions.version ?? 'Unknown'}</Value>} />
      <SettingsRow label="App version" divider action={<Value testID="settings-health-app-version">{appVersion}</Value>} />
    </SettingsGroup>
  );
}

function ThisDevice({ health, salesAttention }: Overview) {
  return (
    <SettingsGroup divider title="This device"
      description="Sales keep working when the store cannot be reached; waiting changes send when it can.">
      <SettingsRow label="Need attention" action={salesAttention > 0 ?
        <Pressable accessibilityRole="link" testID="settings-health-attention-link"
          onPress={() => router.push('/orders')} className="min-h-11 justify-center">
          <Text testID="settings-health-attention" className="text-sm text-primary">
            {`${salesAttention} ${salesAttention === 1 ? 'sale needs' : 'sales need'} attention · Review in Orders ›`}
          </Text>
        </Pressable> : <Value testID="settings-health-attention">{health.attention}</Value>} />
    </SettingsGroup>
  );
}

function DatabasePage({ session, overview, onUnauthorized }: HealthProps) {
  const counts = useHealthCollections(session);
  const online = useNetworkOnline();
  return <>
    <HealthStrip overview={overview} records={deviceRecordCount(counts)} products={counts.products.device} />
    {!online && <Notice tone="warning" testID="settings-health-offline" title={(counts.products.device ?? 0) > 0
      ? "You're offline. Sales keep working — anything you make is stored here and delivered when your store is back."
      : "You're offline and still setting up — this till can't sell until its catalogue finishes downloading."} />}
    <StoreConnection session={session} overview={overview} />
    <ThisDevice {...overview} />
    <SettingsGroup divider title="Collections" description="What this till keeps on this device, beside what the store holds.">
      <HealthCollections session={session} counts={counts} salesStuck={overview.salesAttention} storageBytes={overview.storage} />
    </SettingsGroup>
    <QueuedEmailsPanel session={session} onUnauthorized={onUnauthorized} />
  </>;
}

export function HealthPage({ id, session, overview, onUnauthorized, fill = false }: HealthProps & { id: HealthPageId; fill?: boolean }) {
  if (id === 'logs') return <HealthLogs baseUrl={session.baseUrl} email={session.email} plugin={overview.versions} fill={fill}
    waiting={overview.health.sales.pending + overview.health.tillUpdates.pending} />;
  if (id === 'performance') return <HealthPerformance baseUrl={session.baseUrl} attention={overview.readiness.state === 'warning'} />;
  return <DatabasePage session={session} overview={overview} onUnauthorized={onUnauthorized} />;
}
