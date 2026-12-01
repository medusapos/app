import { View } from 'react-native';
import { coverage, useHealthCollections } from '../lib/health-collections';
import type { Session } from '../lib/session';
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

export function HealthCollections({ session, salesStuck }: { session: Session; salesStuck: number }) {
  const counts = useHealthCollections(session);
  return <View className="px-3 py-2">
    <View className="flex-row items-center py-1">
      <Text className="flex-1 text-xs text-muted-foreground">Collection</Text>
      <Text className={`${figure} text-muted-foreground`}>On device</Text>
      <Text className={`${figure} text-muted-foreground`}>On server</Text>
      <Text className="w-20 text-right text-xs text-muted-foreground">Coverage</Text>
    </View>
    {rows.map(([key, name, caption, coverageText]) => {
      const { device, server } = counts[key];
      const id = `health-collection-${key}`;
      const ratio = coverage(device, server);
      const percent = ratio === null ? undefined : Math.round(ratio * 100);
      const label = percent === undefined ? 'Unknown' : `${percent}% on this device`;
      return <View key={key} testID={id} className="flex-row items-center border-t border-border py-2">
        <View className={`min-w-0 flex-1 ${key === 'variants' ? 'pl-2' : ''}`}>
          <View className="flex-row flex-wrap items-center gap-1">
            <Text className="text-sm font-medium text-foreground">{name}</Text>
            {key === 'orders' && salesStuck > 0 && <Text testID={`${id}-stuck`} className="rounded bg-destructive px-1 text-xs text-destructive-foreground">
              {`${salesStuck} stuck`}
            </Text>}
          </View>
          {caption ? <Text className="text-xs text-muted-foreground">{caption}</Text> : null}
        </View>
        <Text testID={`${id}-device`} className={`${figure} text-foreground`}>{device === null ? '—' : numberFormat.format(device)}</Text>
        <Text testID={`${id}-server`} className={`${figure} text-foreground`}>{server === null ? '—' : numberFormat.format(server)}</Text>
        {coverageText ? <Text testID={`${id}-coverage`} className="w-20 text-right text-xs text-muted-foreground">{coverageText}</Text>
          : <View testID={`${id}-coverage`} accessible accessibilityRole="progressbar" role="progressbar" accessibilityLabel={label} aria-label={label}
            accessibilityValue={{ min: 0, max: 100, now: percent }} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="w-20 items-end">
            <View className="h-2 w-16 overflow-hidden rounded-full bg-muted">
              {ratio !== null && <View className={`h-full ${ratio === 1 ? 'bg-success' : 'bg-primary'}`} style={{ width: `${ratio * 100}%` }} />}
            </View>
          </View>}
      </View>;
    })}
    {counts.products.device === null && <Text testID="health-collections-products-closed" className="py-1 text-xs text-muted-foreground">
      Product counts show while the Sale is open.
    </Text>}
  </View>;
}
