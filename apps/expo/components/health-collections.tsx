import { useEffect, useState } from 'react';
import { Pressable, useWindowDimensions, View } from 'react-native';
import { router } from 'expo-router';
import { Circle, Line, Path } from 'react-native-svg';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader,
  AlertDialogTitle, Button, createSvgIcon, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator,
  DropdownMenuTrigger, IconButton, Text as ButtonText,
} from '@tallyui/components';
import { useCatalogueSnapshot } from '../lib/catalogue-snapshot';
import { coverage, lastCheckText, syncDotTone, type useHealthCollections } from '../lib/health-collections';
import type { Session } from '../lib/session';
import { formatBytes } from '../lib/storage-usage';
import { AppText as Text } from './app-text';

const rows = [
  ['products', 'Products', '', null],
  ['variants', '↳ Variants', 'come with their products', null],
  ['orders', 'Orders', "this till's sales", "This till's"],
  ['refunds', 'Refunds', "this till's refunds", "This till's"],
  ['customers', 'Customers', 'searched live, never kept', 'Searched live'],
] as const;
const numberFormat = new Intl.NumberFormat();
const figure = 'w-16 text-right text-xs';
// The fixed columns need 308 px and the name needs at least 120 px.
const TABLE_MIN_WIDTH = 440;
const MoreVerticalIcon = createSvgIcon('MoreVerticalIcon', () => <>
  <Circle cx={12} cy={5} r={1} /><Circle cx={12} cy={12} r={1} /><Circle cx={12} cy={19} r={1} /></>);
const TrashIcon = createSvgIcon('TrashIcon', () => <><Path d="M3 6h18" /><Path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
  <Path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" /><Line x1={10} y1={11} x2={10} y2={17} /><Line x1={14} y1={11} x2={14} y2={17} /></>);

export function HealthCollections({ session, counts, salesStuck, storageBytes }: {
  session: Session; counts: ReturnType<typeof useHealthCollections>; salesStuck: number; storageBytes?: number | null;
}) {
  const snapshot = useCatalogueSnapshot();
  const actions = snapshot?.baseUrl === session.baseUrl && snapshot.sync && snapshot.clearAndRefresh ? snapshot : null;
  const [confirming, setConfirming] = useState(false);
  const [now, setNow] = useState(Date.now);
  const { width } = useWindowDimensions();
  const [tableWidth, setTableWidth] = useState<number | null>(null);
  const narrow = (tableWidth ?? width) < TABLE_MIN_WIDTH;
  const hasActions = actions !== null;
  const tone = syncDotTone(actions?.pullState);
  const dotLabel = tone === 'live' ? 'Live' : 'Not reaching the store';
  useEffect(() => {
    if (!hasActions) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, [hasActions]);
  return <View className="mx-3 py-2" onLayout={({ nativeEvent }) => setTableWidth(nativeEvent.layout.width)}>
    {!narrow && <View className="flex-row items-center py-1">
      <Text className="flex-1 text-xs text-muted-foreground">Collection</Text>
      <Text className={`${figure} text-muted-foreground`}>On device</Text>
      <Text className={`${figure} text-muted-foreground`}>On server</Text>
      <Text className="w-20 text-right text-xs text-muted-foreground">Coverage</Text>
      <Text className={`${figure} text-muted-foreground`}>Size</Text>
      <View className="w-9" />
    </View>}
    {rows.map(([key, name, caption, fixedCoverageText]) => {
      const { device, server, size } = counts[key];
      const coverageText = fixedCoverageText ?? (device === 0 && server === 0 ? '—' : null);
      const id = `health-collection-${key}`;
      const ratio = coverage(device, server);
      const percent = ratio === null ? undefined : Math.round(ratio * 100);
      const label = percent === undefined ? 'Unknown' : `${percent}% on this device`;
      const numberClass = narrow ? undefined : `${figure} text-foreground`;
      const deviceNumber = <Text testID={`${id}-device`} className={numberClass}>{device === null ? '—' : numberFormat.format(device)}</Text>;
      const serverNumber = <Text testID={`${id}-server`} className={numberClass}>{server === null ? '—' : numberFormat.format(server)}</Text>;
      const sizeText = <Text testID={`${id}-size`} className={narrow ? 'text-xs text-foreground' : `${figure} text-foreground`}>
        {size ? `≈ ${formatBytes(size)}` : '—'}
      </Text>;
      const bar = !coverageText && <View testID={`${id}-coverage`} accessible accessibilityRole="progressbar" role="progressbar" accessibilityLabel={label} aria-label={label}
        accessibilityValue={{ min: 0, max: 100, now: percent }} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className={narrow ? 'items-end' : 'w-20 items-end'}>
        <View className="h-2 w-16 overflow-hidden rounded-full bg-muted">
          {ratio !== null && <View className={`h-full ${ratio === 1 ? 'bg-success' : 'bg-primary'}`} style={{ width: `${ratio * 100}%` }} />}
        </View>
      </View>;
      return <View key={key} testID={id} className="flex-row items-center border-t border-border py-2">
        <View className={`min-w-0 flex-1 ${key === 'variants' ? 'pl-2' : ''}`}>
          <View className="flex-row flex-wrap items-center gap-1">
            <Text className="text-sm font-medium text-foreground">{name}</Text>
            {key === 'orders' && salesStuck > 0 && <Pressable accessibilityRole="link" testID={`${id}-stuck-link`}
              accessibilityLabel={`${salesStuck} stuck · Review in Orders`} onPress={() => router.push('/orders')}>
              <Text testID={`${id}-stuck`} className="rounded bg-destructive px-1 text-xs text-destructive-foreground">
                {`${salesStuck} stuck`}
              </Text>
            </Pressable>}
          </View>
          {narrow ? <Text className="text-xs text-muted-foreground">
            {(device !== null || server === null) && deviceNumber}
            {device !== null && server !== null && ' of '}
            {server !== null && serverNumber}
            {device === null && server !== null && ' in the store'}
            {caption && ` · ${caption}`}
          </Text> : caption ? <Text className="text-xs text-muted-foreground">{caption}</Text> : null}
        </View>
        {narrow ? <View className="items-end gap-1">{sizeText}{bar}</View> : <>
          {deviceNumber}
          {serverNumber}
          {coverageText ? <Text testID={`${id}-coverage`} className="w-20 text-right text-xs text-muted-foreground">{coverageText}</Text> : bar}
          {sizeText}
        </>}
        <View className="w-9">{key === 'products' && actions && <DropdownMenu>
          <DropdownMenuTrigger asChild disabled={actions.syncing}>
            <IconButton size="sm" testID={`${id}-menu`} accessibilityLabel="More actions">
              <View className="text-muted-foreground"><MoreVerticalIcon size={16} /></View>
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem testID={`${id}-sync-now`} onPress={actions.sync}><ButtonText>Check for changes now</ButtonText></DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem testID={`${id}-clear`} className="gap-2" onPress={() => setConfirming(true)}>
              <View className="text-destructive"><TrashIcon size={16} /></View><ButtonText className="text-destructive">Clear &amp; re-download…</ButtonText>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>}</View>
      </View>;
    })}
    {counts.products.device === null && <Text testID="health-collections-products-closed" className="py-1 text-xs text-muted-foreground">
      Product counts show while the Sale is open.
    </Text>}
    {typeof storageBytes === 'number' && <Text testID="health-collections-storage-note" className="text-xs text-muted-foreground">
      {`Your browser reserves ${formatBytes(storageBytes)} for this app. That figure includes privacy padding and internal bookkeeping — the sizes above are what is actually stored.`}
    </Text>}
    {actions && <View testID="health-collections-footer" className="flex-row items-center gap-3 border-t border-border pt-3 mt-2">
      <View testID="health-collections-sync-dot" accessible accessibilityLabel={dotLabel} aria-label={dotLabel}
        dataSet={{ tone }} className={`h-2 w-2 rounded-full ${tone === 'live' ? 'bg-success' : 'bg-warning'}`} />
      <Text testID="health-collections-last-check" className="flex-1 text-xs text-muted-foreground">
        {lastCheckText(actions.lastSyncedAt, actions.pullState, now)}
      </Text>
      <Button testID="health-collections-check-now" variant="outline" size="sm" onPress={actions.sync} disabled={actions.syncing}>
        <ButtonText>Check everything now</ButtonText>
      </Button>
    </View>}
    {confirming && actions && <AlertDialog open onOpenChange={setConfirming}>
      <AlertDialogContent>
        <AlertDialogHeader><AlertDialogTitle>Clear Products from this device?</AlertDialogTitle>
          <AlertDialogDescription>{`${counts.products.device === null ? '—' : numberFormat.format(counts.products.device)} products${counts.products.size ? ` (${formatBytes(counts.products.size)})` : ''} will be removed from this device. Nothing on the server changes. Products re-download from your store right away.`}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel asChild onPress={() => setConfirming(false)}>
            <Button variant="outline" testID="health-collection-products-clear-cancel"><ButtonText>Cancel</ButtonText></Button>
          </AlertDialogCancel>
          <AlertDialogAction asChild onPress={() => { setConfirming(false); actions.clearAndRefresh?.(); }}>
            <Button variant="destructive" testID="health-collection-products-clear-confirm"><ButtonText>Clear &amp; re-download</ButtonText></Button>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>}
  </View>;
}
