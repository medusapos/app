import { useRef, useState } from 'react';
import { Pressable, View } from 'react-native';
import { Path } from 'react-native-svg';
import {
  Button, Checkbox, createSvgIcon, Dialog, DialogContent, DialogTitle, DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuTrigger, IconButton, Input, Text, XIcon,
} from '@tallyui/components';
import { anyFilter, savedButtonLit, tapSavedButton, type SavedFilterButton, type SavedFilters } from '../lib/saved-filter-buttons';

const BookmarkIcon = createSvgIcon('BookmarkIcon', () => <Path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" />);
const chip = 'min-h-11 flex-row items-center gap-1.5 rounded-full border px-3';

function SavedButton({ button, index, lit, onApply, onRemove }: {
  button: SavedFilterButton; index: number; lit: boolean; onApply: () => void; onRemove: () => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<View & { open?: () => void }>(null);
  const opening = useRef(false);
  const openMenu = () => {
    opening.current = true;
    trigger.current?.open?.();
    opening.current = false;
  };
  const contextMenu = { onContextMenu: (event: { preventDefault(): void }) => { event.preventDefault(); openMenu(); } };
  return <DropdownMenu open={open} onOpenChange={(next) => { if (!next || opening.current) setOpen(next); }}>
    <DropdownMenuTrigger ref={trigger} asChild onPress={onApply}>
      <Pressable role="button" testID={`saved-filter-${index}`} accessibilityLabel={button.name} aria-pressed={lit}
        accessibilityHint="Press and hold for more options" delayLongPress={400} onLongPress={openMenu} {...contextMenu}
        className={`${chip} ${lit ? 'border-primary/30 bg-primary/10' : 'border-border bg-card'}`}>
        <Text className={`text-sm ${lit ? 'text-primary' : 'text-foreground'}`}>{button.name}</Text>
      </Pressable>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      <DropdownMenuItem testID="saved-filter-remove" onPress={onRemove}><Text className="text-destructive">Remove from bar</Text></DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>;
}

export function SavedFilterBar({ buttons, current, picked = current, livePicks = (filters) => filters, labels, matchNames, onApply, onAdd, onRemove }: {
  buttons: readonly SavedFilterButton[]; current: SavedFilters;
  picked?: SavedFilters; livePicks?: (filters: SavedFilters) => SavedFilters;
  labels: { category: string | null; tag: string | null; collection: string | null };
  matchNames: (filters: SavedFilters) => string[]; onApply: (filters: SavedFilters) => void;
  onAdd: (name: string, filters: SavedFilters) => void; onRemove: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [unchecked, setUnchecked] = useState<(keyof SavedFilters)[]>([]);
  const active = livePicks(current);
  const kept = { categoryId: unchecked.includes('categoryId') ? null : active.categoryId,
    onSale: active.onSale && !unchecked.includes('onSale'), tag: unchecked.includes('tag') ? null : active.tag,
    collection: unchecked.includes('collection') ? null : active.collection };
  const names = open ? matchNames(kept) : [];
  const rows = [
    ['categoryId', `In category: ${labels.category ?? active.categoryId}`], ['onSale', 'On Sale'],
    ['tag', `Tag: ${labels.tag ?? active.tag}`], ['collection', `Collection: ${labels.collection ?? active.collection}`],
  ] as const;
  return <View className="flex-row items-center gap-2">
    {buttons.map((button, index) => {
      const live = livePicks(button.filters);
      return <SavedButton key={button.id} button={button} index={index} lit={savedButtonLit(picked, button, live)}
        onApply={() => onApply(tapSavedButton(picked, button, live))} onRemove={() => onRemove(button.id)} />;
    })}
    {anyFilter(active) && <IconButton testID="save-as-button" accessibilityLabel="Save as button" onPress={() => {
      setName(''); setUnchecked([]); setOpen(true);
    }}><View className="text-muted-foreground"><BookmarkIcon size={16} /></View></IconButton>}
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent side="right" testID="save-as-sheet" className="flex-col gap-4">
        <View className="flex-row items-center justify-between">
          <DialogTitle>Save as button</DialogTitle>
          <IconButton testID="save-as-close" accessibilityLabel="Close" onPress={() => setOpen(false)}><XIcon size={24} /></IconButton>
        </View>
        <View className="gap-1.5">
          <Text className="text-sm font-medium">Button name</Text>
          <Input><Input.Field testID="save-as-name" accessibilityLabel="Button name" placeholder="e.g. Sale wines" value={name} onChangeText={setName} /></Input>
        </View>
        <View className="items-start">
          <Text className="text-xs font-medium uppercase tracking-wide text-muted-foreground">On the bar</Text>
          <View className="self-stretch rounded-md bg-muted p-3 items-start">
            <View testID="save-as-preview" className={`${chip} border-dashed border-muted-foreground/40 bg-card`}>
              <Text className={`text-sm ${name.trim() ? 'text-foreground' : 'text-muted-foreground'}`}>{name.trim() || 'Button name'}</Text>
            </View>
          </View>
        </View>
        <View className="gap-1">
          <Text className="text-sm font-medium">Keeps what is on screen now</Text>
          {rows.map(([key, label]) => active[key] ? <View key={key} className="flex-row items-center gap-3 py-3 border-b border-border">
            <Checkbox testID={`save-as-row-${key === 'categoryId' ? 'category' : key}`} accessibilityLabel={label} checked={!unchecked.includes(key)}
              onCheckedChange={(checked) => setUnchecked((prev) => checked ? prev.filter((item) => item !== key) : [...prev, key])} />
            <Text>{label}</Text>
          </View> : null)}
        </View>
        <View>
          <Text testID="save-as-matches" className="text-sm font-medium">{`${names.length} ${names.length === 1 ? 'product' : 'products'} match on this device`}</Text>
          {names.slice(0, 5).map((product, index) => <Text key={index} className="text-sm text-muted-foreground">{product}</Text>)}
        </View>
        <View className="mt-auto flex-row justify-end gap-2 border-t border-border pt-4">
          <Button variant="outline" testID="save-as-cancel" onPress={() => setOpen(false)}><Text>Cancel</Text></Button>
          <Button testID="save-as-add" disabled={!name.trim() || !anyFilter(kept)} onPress={() => { onAdd(name.trim(), kept); setOpen(false); }}>
            <Text>Add to bar</Text>
          </Button>
        </View>
      </DialogContent>
    </Dialog>
  </View>;
}
