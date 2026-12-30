import { View, useWindowDimensions } from 'react-native';
import { AlertTriangleIcon, ChevronDownIcon, Popover, PopoverContent, PopoverTrigger, Text } from '@tallyui/components';
import type { StoreSettings as PricingSettings } from '@tallyui/core';
import { getLocales } from 'expo-localization';
import { formatTaxRate, type StoreSettings } from '../lib/store-settings';
import { PercentageIcon } from './filter-chip-icons';

const label = 'Tax based on: Shop address';

export function ProductsTaxChip({ settings, pricing }: {
  settings: StoreSettings | null; pricing: PricingSettings | null;
}) {
  const { width } = useWindowDimensions();
  if (!settings?.taxRates) return null;
  const { location, taxRates } = settings;
  const locale = getLocales()[0]?.languageTag ?? 'en';
  const color = taxRates.length ? 'text-muted-foreground' : 'text-destructive';
  const Icon = taxRates.length ? PercentageIcon : AlertTriangleIcon;

  return <Popover>
    <PopoverTrigger testID="products-tax-based-on" accessibilityLabel={label}
      className="min-w-0 shrink flex-row items-center gap-1">
      <Icon size={16} className={color} />
      <Text numberOfLines={1} className={`shrink text-sm ${color}`}>Shop address</Text>
      <ChevronDownIcon size={14} className={color} />
    </PopoverTrigger>
    <PopoverContent side="top" align="start" className="gap-2" style={{ width: Math.min(384, width - 32) }}>
      <Text className="text-sm font-semibold">{label}</Text>
      <View>
        <Text className="text-sm">{location.name}</Text>
        <Text className="text-sm text-muted-foreground">{location.addressLine || location.countryCode}</Text>
      </View>
      {taxRates.length ? taxRates.map((rate, index) => <View key={index} className="flex-row justify-between gap-2">
        <Text numberOfLines={1} className="shrink text-sm">{rate.name}</Text>
        <Text className="shrink-0 text-sm tabular-nums">{formatTaxRate(rate, locale)}</Text>
      </View>) : <Text className="text-sm">No tax rates for this address.</Text>}
      {pricing ? <Text className="text-sm text-muted-foreground">
        {pricing.pricesIncludeTax ? 'Prices include tax' : 'Prices exclude tax'}
      </Text> : null}
    </PopoverContent>
  </Popover>;
}
