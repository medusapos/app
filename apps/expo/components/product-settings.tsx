import { useState, type ReactNode } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { Circle, Line } from 'react-native-svg';
import { Button, CheckIcon, createSvgIcon, Dialog, DialogContent, DialogTitle, IconButton, Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Slider, Switch, Text, ToggleGroup, ToggleGroupItem, XIcon } from '@tallyui/components';
import {
  DEFAULT_CATALOGUE_VIEW_STATE, PRODUCT_SORT_FIELDS, TABLE_COLUMN_CHOICES, TILE_FIELDS, UNDER_NAME_LINES, type CatalogueViewState, type TileField,
} from '@tallyui/pos';
import { FILTER_BAR_IDS, type FilterBarId, type useProductSettings } from '../lib/product-settings';
import { DEFAULT_CATALOGUE_SORT } from '../lib/catalogue-view';
import { RestoreDefaultsButton } from './restore-defaults-button';
import { DRAG_ROW_SHADOW, GripVerticalIcon, useColumnDrag } from './column-drag';

// v2's words for the Tile Fields switches.
const TILE_FIELD_LABELS: Record<TileField, string> = {
  name: 'Product Name', price: 'Price', onSale: 'On Sale', categories: 'Categories', sku: 'SKU', barcode: 'Barcode', stock: 'Stock',
};
// v2's words for Columns (columns-form.tsx): the lines under Product Name, then the optional columns.
const COLUMN_LABELS = { stock: 'Stock', sku: 'SKU', barcode: 'Barcode', categories: 'Categories', type: 'Type', category: 'Category' } as const;
// v2's words for the Filter bar switches.
const FILTER_BAR_LABELS: Record<FilterBarId, string> = { inStock: 'In Stock', onSale: 'On Sale', tag: 'Tag', collection: 'Collection' };
const SORT_LABELS: Record<string, string> = { name: 'Name', sku: 'SKU', barcode: 'Barcode', price: 'Price', stock: 'Stock', category: 'Category' };

// Auto is the slider's first stop.
const sliderValue = (columns: CatalogueViewState['gridColumns']) => columns === 'auto' ? 1 : columns;
const gridColumns = (value: number) => (value === 1 ? 'auto' : value) as CatalogueViewState['gridColumns'];

export const SlidersIcon = createSvgIcon('SlidersIcon', () => <>
  <Line x1={3} y1={6} x2={21} y2={6} /><Circle cx={8} cy={6} r={2} />
  <Line x1={3} y1={12} x2={21} y2={12} /><Circle cx={16} cy={12} r={2} />
  <Line x1={3} y1={18} x2={21} y2={18} /><Circle cx={8} cy={18} r={2} />
</>);

export function ProductSettingsButton({ viewState, onViewStateChange, showOutOfStock, onShowOutOfStockChange,
  settings, save, reset, categoryCount, open: openProp, onOpenChange, hideFilter, filterBarOrder, saveFilterBarOrder, addQuickFilter }: ReturnType<typeof useProductSettings> & {
  viewState: CatalogueViewState; onViewStateChange: (state: CatalogueViewState) => void;
  showOutOfStock: boolean; onShowOutOfStockChange: (show: boolean) => void; categoryCount?: number;
  // open/onOpenChange: the Sale's Customise filter bar opens this sheet. hideFilter: the Sale's Hide from bar, so a filter
  // switched off here is put back to how the panel starts; without it the switch only takes the filter off the bar.
  open?: boolean; onOpenChange?: (open: boolean) => void; hideFilter?: (id: FilterBarId) => void;
  // filterBarOrder/saveFilterBarOrder: v2's drag handles on the Filter bar rows; without them the rows keep the bar's default order.
  filterBarOrder?: FilterBarId[]; saveFilterBarOrder?: (next: FilterBarId[]) => void;
  addQuickFilter?: ReactNode;
}) {
  const [ownOpen, setOwnOpen] = useState(false);
  const open = openProp ?? ownOpen;
  const setOpen = onOpenChange ?? setOwnOpen;
  const hidden = settings.filterBar.hidden;
  const draggable = filterBarOrder !== undefined && saveFilterBarOrder !== undefined;
  const rows = draggable ? filterBarOrder : [...FILTER_BAR_IDS];
  const { boxes, drag, startDrag } = useColumnDrag(open, rows, saveFilterBarOrder ?? (() => {}));
  const sortField = viewState.sort?.field ?? 'name';
  return <>
    <IconButton testID="product-settings-button" accessibilityLabel="Product settings" onPress={() => setOpen(true)}><SlidersIcon /></IconButton>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent side="right" testID="product-settings-sheet" className="flex-col gap-4">
        <View className="flex-row items-center justify-between">
          <DialogTitle>Product settings</DialogTitle>
          <IconButton testID="product-settings-x" accessibilityLabel="Close" className="h-11 w-11" onPress={() => setOpen(false)}>
            <View className="text-foreground"><XIcon size={24} /></View>
          </IconButton>
        </View>
        <ScrollView className="flex-1" contentContainerClassName="gap-4">
          <>
            <Text>View Mode</Text>
            <ToggleGroup type="single" variant="outline" attached aria-label="View Mode" value={viewState.view}
              onValueChange={(view) => { if (view === 'grid' || view === 'table') onViewStateChange({ ...viewState, view }); }}>
              {(['grid', 'table'] as const).map((view) => <ToggleGroupItem key={view} value={view}
                testID={`product-settings-view-${view}`} className="min-h-11 flex-1">
                <Text>{view === 'grid' ? 'Grid' : 'Table'}</Text>
              </ToggleGroupItem>)}
            </ToggleGroup>
          </>
          <View className="flex-row items-center justify-between">
            <Text>Tile Size</Text>
            <Text testID="product-settings-tile-size-value">{viewState.gridColumns === 'auto' ? 'Auto' : viewState.gridColumns}</Text>
          </View>
          <Slider testID="product-settings-tile-size" accessibilityLabel="Tile Size" min={1} max={8} step={1}
            value={sliderValue(viewState.gridColumns)} onValueChange={(value) => onViewStateChange({ ...viewState, gridColumns: gridColumns(value) })} />
          <Text>Browse by</Text>
          <View className="rounded-lg border border-border overflow-hidden">
            {(['chips', 'tiles'] as const).map((browse) => {
              const selected = settings.browse === browse;
              // v2's ui-settings-form.tsx keeps Categories available until the count is known.
              const disabled = browse === 'tiles' && categoryCount === 0;
              return <Pressable key={browse} testID={`product-settings-browse-${browse}`} accessibilityRole="button"
                disabled={disabled} aria-disabled={disabled}
                accessibilityState={{ selected }} aria-selected={selected} onPress={() => save({ ...settings, browse })}
                className={`min-h-11 flex-row items-center gap-2 px-3 ${disabled ? 'opacity-50' : ''} ${browse === 'tiles' ? 'border-t border-border border-t-border' : ''} ${selected ? 'bg-muted border-l-2 border-primary border-l-primary' : 'border-l-2 border-transparent border-l-transparent'}`}>
                {selected ? <CheckIcon size={16} /> : <View className="w-4" />}
                <Text testID={`product-settings-browse-${browse}-label`}>{browse === 'chips' ? 'All products' : 'Categories'}</Text>
                {browse === 'tiles' && <Text testID="product-settings-browse-tiles-count" className="ml-auto text-sm text-muted-foreground">
                  {categoryCount === undefined ? '' : categoryCount === 0 ? 'No categories yet' : `${categoryCount} ${categoryCount === 1 ? 'category' : 'categories'}`}
                </Text>}
              </Pressable>;
            })}
          </View>
          <View className="flex-row items-center gap-3">
            {/* TallyUI's Switch track sets no flex direction and react-native-web defaults to column, so
                items-center would center the thumb and the "on" translate would push it past the track. */}
            <Switch testID="product-settings-out-of-stock" className="flex-row" aria-labelledby="product-settings-out-of-stock-label"
              checked={showOutOfStock} onCheckedChange={onShowOutOfStockChange} />
            <Label nativeID="product-settings-out-of-stock-label">Show out-of-stock products</Label>
          </View>
          {/* v2's Filter bar, beside the stock switch so Customise filter bar lands on it. On Sale shows even with nothing on sale. */}
          <View testID="product-settings-filter-bar" className="gap-4">
            <Text>Filter bar</Text>
            {rows.map((id) => {
              const moving = drag?.id === id;
              return <View key={id} className={`flex-row items-center gap-3${moving ? ' bg-card' : ''}`}
                style={moving ? { transform: [{ translateY: drag.dy }], zIndex: 1, boxShadow: DRAG_ROW_SHADOW } : undefined}
                onLayout={({ nativeEvent }) => { boxes.current[id] = nativeEvent.layout; }}>
              {/* touch-none: a touch drag on the grip moves the row, not the sheet. */}
              {draggable && <View testID={`product-settings-filter-bar-drag-${id}`} accessibilityLabel={`Drag to move ${FILTER_BAR_LABELS[id]}`}
                className={`self-stretch justify-center text-muted-foreground web:touch-none ${moving ? 'web:cursor-grabbing' : 'web:cursor-grab'}`}
                onPointerDown={(event) => { event.preventDefault(); startDrag(id, event.nativeEvent.clientY); }}>
                <GripVerticalIcon size={16} />
              </View>}
              <Switch testID={`product-settings-filter-bar-${id}`} className="flex-row" aria-labelledby={`product-settings-filter-bar-${id}-label`}
                checked={!hidden.includes(id)} onCheckedChange={(on) => {
                  if (on) save({ ...settings, filterBar: { hidden: hidden.filter((item) => item !== id) } });
                  else if (hideFilter) hideFilter(id);
                  else save({ ...settings, filterBar: { hidden: [...hidden, id] } });
                }} />
              <Label nativeID={`product-settings-filter-bar-${id}-label`}>{FILTER_BAR_LABELS[id]}</Label>
            </View>;
            })}
            {addQuickFilter}
          </View>
          {/* v2 puts Sort Direction beside Sort By; on a narrow sheet it wraps under it. */}
          <View testID="product-settings-sort-row" className="flex-row flex-wrap gap-4">
            <View className="min-w-48 flex-1 gap-4">
              <Text>Sort By</Text>
              <Select value={{ value: sortField, label: SORT_LABELS[sortField] }} onValueChange={(option) => {
                if (option) onViewStateChange({ ...viewState, sort: { field: option.value, dir: viewState.sort?.dir ?? 'asc' } });
              }}>
                <SelectTrigger testID="product-settings-sort-field" accessibilityLabel="Sort By"><SelectValue placeholder="Sort By" /></SelectTrigger>
                <SelectContent>
                  {PRODUCT_SORT_FIELDS.map((field) => <SelectItem key={field} testID={`product-settings-sort-field-${field}`} value={field} label={SORT_LABELS[field]}>
                    <Text>{SORT_LABELS[field]}</Text>
                  </SelectItem>)}
                </SelectContent>
              </Select>
            </View>
            <View className="min-w-48 flex-1 gap-4">
              <Text>Sort Direction</Text>
              <ToggleGroup type="single" variant="outline" attached aria-label="Sort Direction" value={viewState.sort?.dir}
                onValueChange={(dir) => { if (dir === 'asc' || dir === 'desc') onViewStateChange({ ...viewState, sort: { field: sortField, dir } }); }}>
                {(['asc', 'desc'] as const).map((dir) => <ToggleGroupItem key={dir} value={dir}
                  testID={`product-settings-sort-${dir}`} className="min-h-11 flex-1">
                  <Text>{dir === 'asc' ? 'Ascending' : 'Descending'}</Text>
                </ToggleGroupItem>)}
              </ToggleGroup>
            </View>
          </View>
          <Text>Variations</Text>
          <ToggleGroup type="single" variant="outline" attached aria-label="Variations" value={settings.variations}
            onValueChange={(variations) => { if (variations === 'list' || variations === 'popover') save({ ...settings, variations }); }}>
            {(['list', 'popover'] as const).map((variations) => <ToggleGroupItem key={variations} value={variations}
              testID={`product-settings-variations-${variations}`} className="min-h-11 flex-1">
              <Text>{variations === 'list' ? 'Open in place' : 'Popover'}</Text>
            </ToggleGroupItem>)}
          </ToggleGroup>
          <Text>Tile Fields</Text>
          {TILE_FIELDS.map((field) => <View key={field} className="flex-row items-center gap-3">
            <Switch testID={`product-settings-tile-field-${field}`} className="flex-row" aria-labelledby={`product-settings-tile-field-${field}-label`}
              checked={settings.tileFields[field]}
              onCheckedChange={(on) => save({ ...settings, tileFields: { ...settings.tileFields, [field]: on } })} />
            <Label nativeID={`product-settings-tile-field-${field}-label`}>{TILE_FIELD_LABELS[field]}</Label>
          </View>)}
          {/* v2's Columns form shows on every device. */}
          <View testID="product-settings-columns" className="gap-4">
            <Text>Columns</Text>
            <Text>Product Name</Text>
            {UNDER_NAME_LINES.map((line) => <View key={line} className="flex-row items-center gap-3 pl-6">
              <Switch testID={`product-settings-under-name-${line}`} className="flex-row" aria-labelledby={`product-settings-under-name-${line}-label`}
                checked={settings.tableColumns.underName[line]}
                onCheckedChange={(on) => save({ ...settings, tableColumns: { ...settings.tableColumns, underName: { ...settings.tableColumns.underName, [line]: on } } })} />
              <Label nativeID={`product-settings-under-name-${line}-label`}>{COLUMN_LABELS[line]}</Label>
            </View>)}
            {TABLE_COLUMN_CHOICES.map((column) => <View key={column} className="flex-row items-center gap-3">
              <Switch testID={`product-settings-column-${column}`} className="flex-row" aria-labelledby={`product-settings-column-${column}-label`}
                checked={settings.tableColumns.show[column]}
                onCheckedChange={(on) => save({ ...settings, tableColumns: { ...settings.tableColumns, show: { ...settings.tableColumns.show, [column]: on } } })} />
              <Label nativeID={`product-settings-column-${column}-label`}>{COLUMN_LABELS[column]}</Label>
            </View>)}
          </View>
        </ScrollView>
        <View className="mt-auto flex-row justify-between gap-2">
          <RestoreDefaultsButton testID="product-settings-restore" onPress={() => {
            onViewStateChange({ ...DEFAULT_CATALOGUE_VIEW_STATE, sort: DEFAULT_CATALOGUE_SORT, categoryId: viewState.categoryId });
            onShowOutOfStockChange(false); reset();
          }} />
          <Button variant="outline" testID="product-settings-close" onPress={() => setOpen(false)}><Text>Close</Text></Button>
        </View>
      </DialogContent>
    </Dialog>
  </>;
}
