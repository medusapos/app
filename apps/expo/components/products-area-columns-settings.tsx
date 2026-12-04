import { useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { Button, Dialog, DialogContent, DialogTitle, IconButton, Label, Switch, Text, XIcon } from '@tallyui/components';
import { PRODUCTS_AREA_COLUMNS, PRODUCTS_AREA_PRODUCT_LINES, type useProductsAreaColumns } from '../lib/products-area-columns';
import { DRAG_ROW_SHADOW, GripVerticalIcon, useColumnDrag } from './column-drag';
import { SlidersIcon } from './product-settings';
import { RestoreDefaultsButton } from './restore-defaults-button';

function SwitchRow({ testID, label, checked, onCheckedChange, className }: {
  testID: string; label: string; checked: boolean; onCheckedChange: (on: boolean) => void; className?: string;
}) {
  return <View className={`flex-row items-center justify-between gap-2${className ? ` ${className}` : ''}`}>
    <Label nativeID={`${testID}-label`}>{label}</Label>
    {/* TallyUI's Switch track sets no flex direction and react-native-web defaults to column, so
        items-center would center the thumb and the "on" translate would push it past the track. */}
    <Switch testID={testID} className="flex-row" aria-labelledby={`${testID}-label`} checked={checked} onCheckedChange={onCheckedChange} />
  </View>;
}

// v2's Products › Product Settings sheet: the Variations choice (the Sale's own setting, 'list' being Open in place and
// 'popover' Expanded rows here), then which columns the table shows. The Product column always shows; its indented
// sub-switches add lines under a variant row's name. Each Columns row's grip drags it to a new place (v2's order handles).
// On a phone the sheet holds only Image, Variations, Restore and Close.
export function ProductsAreaColumnsButton({ settings, save, reset, order, saveOrder, phone = false, variations, onVariationsChange }:
  ReturnType<typeof useProductsAreaColumns> & { phone?: boolean; variations: 'list' | 'popover'; onVariationsChange: (variations: 'list' | 'popover') => void }) {
  const [open, setOpen] = useState(false);
  const { boxes, drag, startDrag } = useColumnDrag(open, order, saveOrder);
  return <>
    <IconButton testID="products-settings-button" accessibilityLabel="Product settings" onPress={() => setOpen(true)}><SlidersIcon /></IconButton>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent side="right" testID="products-settings-sheet" className="flex-col gap-4">
        <View className="flex-row items-center justify-between">
          <DialogTitle>Product Settings</DialogTitle>
          <IconButton testID="products-settings-x" accessibilityLabel="Close" className="h-11 w-11" onPress={() => setOpen(false)}>
            <View className="text-foreground"><XIcon size={24} /></View>
          </IconButton>
        </View>
        <ScrollView className="flex-1" contentContainerClassName="gap-4">
          {phone && <SwitchRow testID="products-settings-column-image" label="Image" checked={settings.image}
            onCheckedChange={(on) => save({ ...settings, image: on })} />}
          <Text>Variations</Text>
          <View className="flex-row gap-2">
            {(['list', 'popover'] as const).map((choice) => {
              const selected = variations === choice;
              return <Pressable key={choice} testID={`products-settings-variations-${choice}`} accessibilityRole="button"
                accessibilityState={{ selected }} aria-selected={selected} onPress={() => onVariationsChange(choice)}
                className={`min-h-11 flex-1 items-center justify-center rounded-lg border-2 px-2 py-2 ${selected ? 'border-primary bg-muted' : 'border-border bg-card'}`}>
                <Text>{choice === 'list' ? 'Open in place' : 'Expanded rows'}</Text>
              </Pressable>;
            })}
          </View>
          {!phone && <Text>Columns</Text>}
          {!phone && order.map((id) => {
            const label = id === 'name' ? 'Product' : PRODUCTS_AREA_COLUMNS.find((column) => column.id === id)?.label ?? id;
            const moving = drag?.id === id;
            // One draggable unit per column; v2's Product is a label with no switch, its sub-switches indented under it.
            return <View key={id} className={`gap-4${moving ? ' bg-card' : ''}`}
              style={moving ? { transform: [{ translateY: drag.dy }], zIndex: 1, boxShadow: DRAG_ROW_SHADOW } : undefined}
              onLayout={({ nativeEvent }) => { boxes.current[id] = nativeEvent.layout; }}>
              <View className="flex-row items-center gap-2">
                {/* touch-none: a touch drag on the grip moves the row, not the sheet. */}
                <View testID={`products-settings-drag-${id}`} accessibilityLabel={`Drag to move ${label}`}
                  className={`self-stretch justify-center text-muted-foreground web:touch-none ${moving ? 'web:cursor-grabbing' : 'web:cursor-grab'}`}
                  onPointerDown={(event) => { event.preventDefault(); startDrag(id, event.nativeEvent.clientY); }}>
                  <GripVerticalIcon size={16} />
                </View>
                {id === 'name' ? <View testID="products-settings-product" className="flex-1"><Label>Product</Label></View>
                  : <SwitchRow className="flex-1" testID={`products-settings-column-${id}`} label={label} checked={settings[id]}
                    onCheckedChange={(on) => save({ ...settings, [id]: on })} />}
              </View>
              {id === 'name' ? PRODUCTS_AREA_PRODUCT_LINES.map((line) => <SwitchRow key={line.id} className="pl-12" label={line.label}
                testID={`products-settings-product-${line.id.slice('product'.length).toLowerCase()}`} checked={settings[line.id]}
                onCheckedChange={(on) => save({ ...settings, [line.id]: on })} />) : null}
            </View>;
          })}
        </ScrollView>
        <View className="flex-row justify-between gap-2">
          {/* v2: Restore puts the columns back; Variations stays as chosen. */}
          <RestoreDefaultsButton testID="products-settings-restore" onPress={reset} />
          <Button variant="outline" testID="products-settings-close" onPress={() => setOpen(false)}><Text>Close</Text></Button>
        </View>
      </DialogContent>
    </Dialog>
  </>;
}
