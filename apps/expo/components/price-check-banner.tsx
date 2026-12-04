// v2's notice card is drawn in Catalogue's rowsSlot under the filter chips.
// Selling itself is gated at Checkout by useGatedSale.
import type { JSX } from 'react';
import { View } from 'react-native';
import { AppText as Text } from './app-text';
import { Path, Rect } from 'react-native-svg';
import { createSvgIcon, InfoCircleIcon } from '@tallyui/components';
import { useRegister } from '../lib/register-context';

export const PRICE_CHECK_ONLY = 'Price check only until the register is open.';
export const COUNTING_DRAWER = 'Counting the drawer. Items can be added after the count.';

const LockIcon = createSvgIcon('LockIcon', () => <>
  <Rect x={5} y={11} width={14} height={10} rx={2} />
  <Path d="M8 11V7a4 4 0 0 1 8 0v4" />
</>);

export function usePriceCheckNotice(): 'price-check' | 'counting' | null {
  const { register, boundRegisterId } = useRegister();
  const counting = register.session?.status === 'counting' || register.closing;
  if (!register.enabled || boundRegisterId === undefined || (register.session?.status === 'open' && !counting)) return null;
  return counting ? 'counting' : 'price-check';
}

export function PriceCheckBanner(): JSX.Element | null {
  const notice = usePriceCheckNotice();
  if (notice === null) return null;
  const Icon = notice === 'counting' ? InfoCircleIcon : LockIcon;
  return <View testID="price-check-banner" dataSet={{ print: 'hide' }}
    className="flex-row items-center gap-2 rounded-lg border border-border bg-card px-3 py-2">
    <Icon size={16} />
    <Text className="text-sm text-foreground">{notice === 'counting' ? COUNTING_DRAWER : PRICE_CHECK_ONLY}</Text>
  </View>;
}
