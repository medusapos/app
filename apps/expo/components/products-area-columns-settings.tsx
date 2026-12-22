import { useState } from 'react';
import { ScrollView, View } from 'react-native';
import { Button, Dialog, DialogContent, DialogFooter, DialogTitle, IconButton, Label, Switch, Text, ToggleGroup, ToggleGroupItem, Tooltip, TooltipContent, TooltipTrigger, XIcon } from '@tallyui/components';
import { PRODUCTS_AREA_COLUMNS, PRODUCTS_AREA_PRODUCT_LINES, type useProductsAreaColumns } from '../lib/products-area-columns';
import { DRAG_ROW_SHADOW, GripVerticalIcon, useColumnDrag } from './column-drag';
import { SlidersIcon } from './product-settings';
import { RestoreDefaultsButton } from './restore-defaults-button';

function SwitchRow({ testID, label, checked, onCheckedChange, className }: {
  testID: string; label: string; checked: boolean; onCheckedChange: (on: boolean) => void; className?: string;
}) {
  return <View className={`flex-row items-center gap-3${className ? ` ${className}` : ''}`}>
    {/* TallyUI's Switch track sets no flex direction and react-native-web defaults to column, so
        items-center would center the thumb and the "on" translate would push it past the track. */}
    <Switch size="sm" testID={testID} className="flex-row" aria-labelledby={`${testID}-label`} checked={checked} onCheckedChange={onCheckedChange} />
    <Label nativeID={`${testID}-label`}>{label}</Label>
  </View>;
}

// v2's Products › Product Settings sheet: the Variations choice (the Sale's own setting, 'list' being Open in place and
// 'popover' Expanded rows here), then which columns the table shows. When Product is on, its indented
// sub-switches add lines under a variant row's name. Each Columns row's grip drags it to a new place (v2's order handles).
// On a phone the sheet holds only Image, Variations, Restore and Close.
export function ProductsAreaColumnsButton({ settings, save, reset, order, saveOrder, phone = false, variations, onVariationsChange }:
  ReturnType<typeof useProductsAreaColumns> & { phone?: boolean; variations: 'list' | 'popover'; onVariationsChange: (variations: 'list' | 'popover') => void }) {
  const [open, setOpen] = useState(false);
  const { boxes, drag, startDrag } = useColumnDrag(open, order, saveOrder);
  return <>
    <Tooltip>
      <TooltipTrigger asChild>
        <IconButton testID="products-settings-button" accessibilityLabel="Product settings" onPress={() => setOpen(true)}><SlidersIcon /></IconButton>
      </TooltipTrigger>
      <TooltipContent><Text>Product Settings</Text></TooltipContent>
    </Tooltip>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent side="right" testID="products-settings-sheet" className="flex-col gap-4">
        <View className="flex-row items-center justify-between">
          <DialogTitle>Product Settings</DialogTitle>
          <IconButton testID="products-settings-x" accessibilityLabel="Close" className="h-11 w-11" onPress={() => setOpen(false)}>
            <View className="text-foreground"><XIcon size={24} /></View>
          </IconButton>
        </View>
        <ScrollView className="flex-1">
          {phone && <SwitchRow className="p-2 rounded" testID="products-settings-column-image" label="Image" checked={settings.image}
            onCheckedChange={(on) => save({ ...settings, image: on })} />}
          <Text className="mb-2 text-sm font-medium text-foreground">Variations</Text>
          <ToggleGroup type="single" variant="outline" attached aria-label="Variations" value={variations}
            onValueChange={(choice) => { if (choice === 'list' || choice === 'popover') onVariationsChange(choice); }}>
            {(['list', 'popover'] as const).map((choice) => <ToggleGroupItem key={choice} value={choice}
              testID={`products-settings-variations-${choice}`} className="min-h-11 flex-1">
              <Text>{choice === 'list' ? 'Open in place' : 'Expanded rows'}</Text>
            </ToggleGroupItem>)}
          </ToggleGroup>
          {!phone && <Text role="heading" className="mt-4 mb-1 text-sm font-semibold text-foreground">Columns</Text>}
          {!phone && order.map((id) => {
            const label = PRODUCTS_AREA_COLUMNS.find((column) => column.id === id)?.label ?? id;
            const moving = drag?.id === id;
            // Product's sub-switches move with its row.
            return <View key={id} className={`p-2 rounded${moving ? ' bg-card' : ''}`}
              style={moving ? { transform: [{ translateY: drag.dy }], zIndex: 1, boxShadow: DRAG_ROW_SHADOW } : undefined}
              onLayout={({ nativeEvent }) => { boxes.current[id] = nativeEvent.layout; }}>
              <View className="flex-row items-center gap-3">
                {/* touch-none: a touch drag on the grip moves the row, not the sheet. */}
                <View testID={`products-settings-drag-${id}`} accessibilityLabel={`Drag to move ${label}`}
                  className={`self-stretch justify-center text-muted-foreground web:touch-none ${moving ? 'web:cursor-grabbing' : 'web:cursor-grab'}`}
                  onPointerDown={(event) => { event.preventDefault(); startDrag(id, event.nativeEvent.clientY); }}>
                  <GripVerticalIcon size={16} />
                </View>
                <SwitchRow testID={`products-settings-column-${id}`} label={label} checked={settings[id]}
                  onCheckedChange={(on) => save({ ...settings, [id]: on })} />
              </View>
              {/* 16px grip + 12px gap + v2’s 18px indent, less the row’s own 8px. */}
              {id === 'name' && settings.name ? PRODUCTS_AREA_PRODUCT_LINES.map((line) => <SwitchRow key={line.id} className="ml-[38px] p-2" label={line.label}
                testID={`products-settings-product-${line.id.slice('product'.length).toLowerCase()}`} checked={settings[line.id]}
                onCheckedChange={(on) => save({ ...settings, [line.id]: on })} />) : null}
            </View>;
          })}
        </ScrollView>
        <DialogFooter bordered className="flex-row justify-between sm:justify-between gap-2">
          {/* Restore resets the columns and sort. Variations stays as chosen. */}
          <RestoreDefaultsButton testID="products-settings-restore" onPress={reset} />
          <Button variant="outline" testID="products-settings-close" onPress={() => setOpen(false)}><Text>Close</Text></Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}
