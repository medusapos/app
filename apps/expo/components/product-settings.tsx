import { useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { Circle, Line } from 'react-native-svg';
import { Button, CheckIcon, createSvgIcon, Dialog, DialogContent, DialogTitle, IconButton, Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Slider, Switch, Text, XIcon } from '@tallyui/components';
import { DEFAULT_CATALOGUE_VIEW_STATE, PRODUCT_SORT_FIELDS, TILE_FIELDS, type CatalogueViewState, type TileField } from '@tallyui/pos';
import type { useProductSettings } from '../lib/product-settings';
import { DEFAULT_CATALOGUE_SORT } from '../lib/catalogue-view';
import { RestoreDefaultsButton } from './restore-defaults-button';

// v2's words for the Tile Fields switches.
const TILE_FIELD_LABELS: Record<TileField, string> = {
  name: 'Product Name', price: 'Price', onSale: 'On Sale', categories: 'Categories', sku: 'SKU', barcode: 'Barcode', stock: 'Stock',
};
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
  settings, save, reset, phone, categoryCount }: ReturnType<typeof useProductSettings> & {
  viewState: CatalogueViewState; onViewStateChange: (state: CatalogueViewState) => void;
  showOutOfStock: boolean; onShowOutOfStockChange: (show: boolean) => void; phone: boolean; categoryCount: number;
}) {
  const [open, setOpen] = useState(false);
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
          {!phone && <>
            <Text>View Mode</Text>
            <View className="flex-row gap-2">
              {(['grid', 'table'] as const).map((view) => {
                const selected = viewState.view === view;
                return <Pressable key={view} testID={`product-settings-view-${view}`} accessibilityRole="button"
                  accessibilityState={{ selected }} aria-selected={selected} onPress={() => onViewStateChange({ ...viewState, view })}
                  className={`min-h-11 flex-1 items-center justify-center rounded-lg border-2 px-2 py-2 ${selected ? 'border-primary bg-muted' : 'border-border bg-card'}`}>
                  <Text>{view === 'grid' ? 'Grid' : 'Table'}</Text>
                </Pressable>;
              })}
            </View>
          </>}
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
              return <Pressable key={browse} testID={`product-settings-browse-${browse}`} accessibilityRole="button"
                accessibilityState={{ selected }} aria-selected={selected} onPress={() => save({ ...settings, browse })}
                className={`min-h-11 flex-row items-center gap-2 px-3 ${browse === 'tiles' ? 'border-t border-border border-t-border' : ''} ${selected ? 'bg-muted border-l-2 border-primary border-l-primary' : 'border-l-2 border-transparent border-l-transparent'}`}>
                {selected ? <CheckIcon size={16} /> : <View className="w-4" />}
                <Text testID={`product-settings-browse-${browse}-label`}>{browse === 'chips' ? 'All products' : 'Categories'}</Text>
                {browse === 'tiles' && <Text testID="product-settings-browse-tiles-count" className="ml-auto text-sm text-muted-foreground">
                  {categoryCount === 0 ? 'No categories yet' : `${categoryCount} ${categoryCount === 1 ? 'category' : 'categories'}`}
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
          <Text>Sort Direction</Text>
          <View className="flex-row gap-2">
            {(['asc', 'desc'] as const).map((dir) => {
              const selected = viewState.sort?.dir === dir;
              return <Pressable key={dir} testID={`product-settings-sort-${dir}`} accessibilityRole="button"
                accessibilityState={{ selected }} aria-selected={selected}
                onPress={() => onViewStateChange({ ...viewState, sort: { field: viewState.sort?.field ?? 'name', dir } })}
                className={`min-h-11 flex-1 items-center justify-center rounded-lg border-2 px-2 py-2 ${selected ? 'border-primary bg-muted' : 'border-border bg-card'}`}>
                <Text>{dir === 'asc' ? 'Ascending' : 'Descending'}</Text>
              </Pressable>;
            })}
          </View>
          <Text>Variations</Text>
          <View className="flex-row gap-2">
            {(['list', 'popover'] as const).map((variations) => {
              const selected = settings.variations === variations;
              return <Pressable key={variations} testID={`product-settings-variations-${variations}`} accessibilityRole="button"
                accessibilityState={{ selected }} aria-selected={selected} onPress={() => save({ ...settings, variations })}
                className={`min-h-11 flex-1 items-center justify-center rounded-lg border-2 px-2 py-2 ${selected ? 'border-primary bg-muted' : 'border-border bg-card'}`}>
                <Text>{variations === 'list' ? 'Open in place' : 'Popover'}</Text>
              </Pressable>;
            })}
          </View>
          <Text>Tile Fields</Text>
          {TILE_FIELDS.map((field) => <View key={field} className="flex-row items-center gap-3">
            <Switch testID={`product-settings-tile-field-${field}`} className="flex-row" aria-labelledby={`product-settings-tile-field-${field}-label`}
              checked={settings.tileFields[field]}
              onCheckedChange={(on) => save({ ...settings, tileFields: { ...settings.tileFields, [field]: on } })} />
            <Label nativeID={`product-settings-tile-field-${field}-label`}>{TILE_FIELD_LABELS[field]}</Label>
          </View>)}
        </ScrollView>
        <View className="mt-auto flex-row justify-between gap-2">
          <RestoreDefaultsButton testID="product-settings-restore" onPress={() => {
            onViewStateChange({ ...DEFAULT_CATALOGUE_VIEW_STATE, sort: DEFAULT_CATALOGUE_SORT, categoryId: viewState.categoryId, ...(phone ? { view: 'grid' } : {}) });
            onShowOutOfStockChange(true); reset();
          }} />
          <Button variant="outline" testID="product-settings-close" onPress={() => setOpen(false)}><Text>Close</Text></Button>
        </View>
      </DialogContent>
    </Dialog>
  </>;
}
