import { type JSX } from 'react';
import { View } from 'react-native';
import { DiscountIcon, IconButton, Text, XIcon } from '@tallyui/components';

/** v2's removable chip for an applied coupon or order discount. */
export function DiscountChip({ label, removeLabel, onRemove, removeTestID }: {
  label: string;
  removeLabel: string;
  onRemove: () => void;
  removeTestID?: string;
}): JSX.Element {
  return <View testID="discount-chip" className="self-start flex-row items-center gap-1 rounded-full border border-border px-2">
    <View className="text-muted-foreground"><DiscountIcon size={16} /></View>
    <Text className="text-sm text-foreground">{label}</Text>
    <IconButton size="sm" testID={removeTestID} accessibilityLabel={removeLabel} onPress={onRemove}>
      <View className="text-muted-foreground"><XIcon size={16} /></View>
    </IconButton>
  </View>;
}
