import type { ReactNode } from 'react';
import { ScrollView, View } from 'react-native';
import { Button, Dialog, DialogContent, DialogTitle, IconButton, ListRow, Switch, TagIcon, Text, XIcon } from '@tallyui/components';
import { FILTER_BAR_IDS, type FilterBarId, type useProductSettings } from '../lib/product-settings';
import { DRAG_ROW_SHADOW, GripVerticalIcon, useColumnDrag } from './column-drag';
import { CoinIcon, FolderIcon, StoreIcon } from './filter-chip-icons';
import { SwitchLabel } from './labelled-switch';

// v2's words for the Filter bar switches.
const FILTER_BAR_LABELS: Record<FilterBarId, string> = { inStock: 'In Stock', onSale: 'On Sale', tag: 'Tag', collection: 'Collection' };
const FILTER_BAR_ICONS = { inStock: StoreIcon, onSale: CoinIcon, tag: TagIcon, collection: FolderIcon };

export type FilterBarOptions = {
  // The Sale's Hide from bar also puts the filter back to how the panel starts.
  hideFilter?: (id: FilterBarId) => void;
  filterBarOrder?: FilterBarId[]; saveFilterBarOrder?: (next: FilterBarId[]) => void;
  // The cashier's own quick filters, listed between the built-in filters and Add quick filter.
  quickFilters?: ReactNode; addQuickFilter?: ReactNode;
};

export function FilterBarSheet({ open, onOpenChange, settings, save, hideFilter, filterBarOrder, saveFilterBarOrder, quickFilters, addQuickFilter }:
  FilterBarOptions & Pick<ReturnType<typeof useProductSettings>, 'settings' | 'save'> & {
    open: boolean; onOpenChange: (open: boolean) => void;
  }) {
  const hidden = settings.filterBar.hidden;
  const draggable = filterBarOrder !== undefined && saveFilterBarOrder !== undefined;
  const rows = draggable ? filterBarOrder : [...FILTER_BAR_IDS];
  const { boxes, drag, gripProps } = useColumnDrag(open, rows, saveFilterBarOrder ?? (() => {}));
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent side="right" testID="filter-bar-sheet" className="flex-col gap-4">
      <View className="flex-row items-center justify-between">
        <DialogTitle>Filter bar</DialogTitle>
        <IconButton testID="filter-bar-x" accessibilityLabel="Close" className="h-11 w-11" onPress={() => onOpenChange(false)}>
          <View className="text-foreground"><XIcon size={24} /></View>
        </IconButton>
      </View>
      <ScrollView className="flex-1">
        <Text className="mb-4 text-sm text-muted-foreground">Drag to reorder. Switch a filter off to take it off the bar.</Text>
        {rows.map((id) => {
          const moving = drag?.id === id;
          const Icon = FILTER_BAR_ICONS[id];
          const testID = `product-settings-filter-bar-${id}`;
          const checked = !hidden.includes(id);
          const onCheckedChange = (on: boolean) => {
            if (on) save({ ...settings, filterBar: { hidden: hidden.filter((item) => item !== id) } });
            else if (hideFilter) hideFilter(id);
            else save({ ...settings, filterBar: { hidden: [...hidden, id] } });
          };
          return <ListRow key={id} size="sm" className={moving ? 'bg-card' : undefined}
            style={moving ? { transform: [{ translateY: drag.dy }], zIndex: 1, boxShadow: DRAG_ROW_SHADOW } : undefined}
            onLayout={({ nativeEvent }) => { boxes.current[id] = nativeEvent.layout; }}
            leading={<>
              {/* touch-none: a touch drag on the grip moves the row, not the sheet. */}
              {draggable && <View testID={`product-settings-filter-bar-drag-${id}`} accessibilityLabel={`Drag to move ${FILTER_BAR_LABELS[id]}`}
                className={`self-stretch justify-center text-muted-foreground web:touch-none ${moving ? 'web:cursor-grabbing' : 'web:cursor-grab'}`}
                {...gripProps(id)}>
                <GripVerticalIcon size={16} />
              </View>}
              <View className="text-foreground"><Icon size={16} /></View>
            </>}
            trailing={<Switch size="sm" testID={testID} className="flex-row" aria-labelledby={`${testID}-label`}
              checked={checked} onCheckedChange={onCheckedChange} />}>
            <SwitchLabel testID={testID} checked={checked} onCheckedChange={onCheckedChange}>{FILTER_BAR_LABELS[id]}</SwitchLabel>
          </ListRow>;
        })}
        {quickFilters}
        {addQuickFilter}
      </ScrollView>
      <View className="mt-auto flex-row justify-end gap-2 border-t border-border pt-4">
        <Button variant="outline" testID="filter-bar-close" onPress={() => onOpenChange(false)}><Text>Close</Text></Button>
      </View>
    </DialogContent>
  </Dialog>;
}
