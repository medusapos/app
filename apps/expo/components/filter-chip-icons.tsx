import type { ReactElement } from 'react';
import { Circle, Path } from 'react-native-svg';
import { createSvgIcon, type ProductFilterChip } from '@tallyui/components';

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
