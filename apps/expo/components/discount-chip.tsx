import { type JSX } from 'react';
import { View } from 'react-native';
import { DiscountIcon, IconButton, Text, XIcon } from '@tallyui/components';

/** v2's removable chip for an applied coupon or order discount. */
export function DiscountChip({ label, removeLabel, onRemove, removeTestID }: {
  label: string;
  removeLabel?: string;
  onRemove?: () => void;
  removeTestID?: string;
}): JSX.Element {
  return <View testID="discount-chip" className="self-start min-w-0 shrink flex-row items-center gap-1 rounded-full border border-border px-2">
    <View className="shrink-0 text-muted-foreground"><DiscountIcon size={16} /></View>
    <Text numberOfLines={1} className="min-w-0 shrink text-sm text-foreground">{label}</Text>
    {onRemove && <IconButton size="sm" className="shrink-0" testID={removeTestID} accessibilityLabel={removeLabel} onPress={onRemove}>
      <View className="text-muted-foreground"><XIcon size={16} /></View>
    </IconButton>}
  </View>;
}
