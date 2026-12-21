import type { ReactElement } from 'react';
import { Circle, Path } from 'react-native-svg';
import { createSvgIcon, ShoppingCartIcon, UserIcon, type OrderFilterPill, type ProductFilterChip } from '@tallyui/components';

export const FolderIcon = createSvgIcon('FolderIcon', () => (
  <Path d="M5 4h4l3 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2" />
), 'category');

export const StoreIcon = createSvgIcon('StoreIcon', () => <>
  <Path d="M3 21l18 0" />
  <Path d="M3 7v1a3 3 0 0 0 6 0v-1m0 1a3 3 0 0 0 6 0v-1m0 1a3 3 0 0 0 6 0v-1h-18l2 -4h14l2 4" />
  <Path d="M5 21l0 -10.15" />
  <Path d="M19 21l0 -10.15" />
  <Path d="M9 21v-4a2 2 0 0 1 2 -2h2a2 2 0 0 1 2 2v4" />
</>);

export const CoinIcon = createSvgIcon('CoinIcon', () => <>
  <Circle cx={12} cy={12} r={9} />
  <Path d="M14.8 9a2 2 0 0 0 -1.8 -1h-2a2 2 0 1 0 0 4h2a2 2 0 1 1 0 4h-2a2 2 0 0 1 -1.8 -1" />
  <Path d="M12 7v10" />
</>);

// v2's pill glyphs: In Stock a store, On Sale a coin, terms a folder (docs 02-filter-category and Products p1-4).
export function filterChipIcon(chip: ProductFilterChip): ReactElement | null {
  if (chip === 'inStock') return <StoreIcon size={16} />;
  if (chip === 'onSale') return <CoinIcon size={16} />;
  if (chip === 'featured') return null;
  return <FolderIcon size={16} />;
}

// v2's Tag and Collection pills draw the folder their term chips draw (Catalogue `filterGroupIcon`, keyed by group id).
export function filterGroupIcon(): ReactElement {
  return <FolderIcon size={16} />;
}

const CreditCardIcon = createSvgIcon('CreditCardIcon', () => (
  <Path d="M3 8a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3zm0 2h18M7 15h.01M11 15h2" />
));
export const UserStarIcon = createSvgIcon('UserStarIcon', () => <>
  <Circle cx={12} cy={7} r={4} />
  <Path d="M4 21v-2a4 4 0 0 1 4-4h3.5M18 20.01l-2.172 1.138a.392.392 0 0 1-.568-.41l.415-2.411-1.757-1.707a.389.389 0 0 1 .217-.665l2.428-.352 1.086-2.193a.392.392 0 0 1 .702 0l1.086 2.193 2.428.352a.389.389 0 0 1 .217.665l-1.757 1.707.415 2.41a.39.39 0 0 1-.568.411z" />
</>);
export const CalendarIcon = createSvgIcon('CalendarIcon', () => (
  <Path d="M4 7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zM16 3v4M8 3v4M4 11h16" />
));
export const PercentageIcon = createSvgIcon('PercentageIcon', () => <>
  <Path d="M17 7L7 17" /><Circle cx={7} cy={7} r={1} /><Circle cx={17} cy={17} r={1} />
</>);

// v2's Orders pill glyphs follow 10-orders-demo-desktop.jpg.
export function orderPillIcon(pill: OrderFilterPill): ReactElement | null {
  switch (pill) {
    case 'status': return <ShoppingCartIcon size={16} />;
    case 'paymentMethod': return <CreditCardIcon size={16} />;
    case 'customer': return <UserIcon size={16} />;
    case 'cashier': return <UserStarIcon size={16} />;
    case 'store': return <StoreIcon size={16} />;
    case 'register': return null;
    case 'date': return <CalendarIcon size={16} />;
  }
}
