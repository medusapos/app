import { createContext, useContext, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, View, type ViewProps } from 'react-native';
import { Path } from 'react-native-svg';
import {
  Button, Checkbox, ChevronRightIcon, ConfirmDialog, createSvgIcon, Dialog, DialogContent, DialogTitle, DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuSeparator, DropdownMenuTrigger, IconButton, Input, ListRow, SearchIcon, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, TagIcon, Text, TrashIcon, XIcon,
} from '@tallyui/components';
import type { ProductSort } from '@tallyui/pos';
import { DEFAULT_CATALOGUE_SORT } from '../lib/catalogue-view';
import {
  anyFilter, NO_SAVED_FILTERS, QUICK_FILTER_ORDERS, sameSort, savedButtonLit, type SavedFilterButton, type SavedFilters,
} from '../lib/saved-filter-buttons';
import { CoinIcon, FolderIcon } from './filter-chip-icons';

type Labels = { category: string | null; tag: string | null; collection: string | null };
type Patch = { name?: string; filters?: SavedFilters; sort?: ProductSort | null; search?: string | null };
type Editing = {
  buttons: readonly SavedFilterButton[]; labelsOf: (filters: SavedFilters) => Labels; matchNames: MatchNames;
  onUpdate: (id: string, patch: Patch) => void; onRemove: (id: string) => void;
};

const BookmarkIcon = createSvgIcon('BookmarkIcon', () => <Path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" />);
const SortIcon = createSvgIcon('SortIcon', () => <Path d="M3 9l4-4 4 4M7 5v14M21 15l-4 4-4-4M17 19V5" />);
export type MatchNames = (filters: SavedFilters, search?: string, sort?: ProductSort | null) => string[];
export const chip = 'min-h-11 flex-row items-center gap-1.5 rounded-full border px-3';

// TallyUI's catalogue header stands 12 px (px-3) in from the catalogue on each side.
const HEADER_GUTTERS = 24;
const RowWidth = createContext<number | undefined>(undefined);
/** The box around the catalogue, measured so that no saved button is wider than the bar. The bar scrolls sideways, so a
 * share of its own width caps nothing. Only the buttons draw again on a new width, not the Sale, as the split is dragged. */
export function SavedFilterArea(props: ViewProps) {
  const [width, setWidth] = useState<number>();
  return <RowWidth.Provider value={width ? width - HEADER_GUTTERS : undefined}>
    <View {...props} onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)} />
  </RowWidth.Provider>;
}

// v2's preview under a quick filter's conditions: how many products it would show (v2 stops at 200+), and the first five.
export function QuickFilterMatches({ testID, matchNames, filters, search, sort }: {
  testID: string; matchNames: MatchNames; filters: SavedFilters; search?: string; sort?: ProductSort | null;
}) {
  const { categoryId, onSale, tag, collection } = filters;
  const names = useMemo(() => matchNames({ categoryId, onSale, tag, collection }, search, sort),
    [matchNames, categoryId, onSale, tag, collection, search, sort]);
  const count = names.length >= 200 ? '200+' : names.length;
  const lines = names.length ? names.slice(0, 5) : ['No products match right now. You can still save this button.'];
  return <View>
    <Text testID={testID} className="text-sm font-medium">{`${count} ${count === 1 ? 'product' : 'products'} match on this device`}</Text>
    {lines.map((line, index) => <Text key={index} className="text-sm text-muted-foreground">{line}</Text>)}
  </View>;
}

// v2's Matching the search row, the same in New and Edit quick filter.
export function SearchTermRow({ testID, value, onChangeText }: { testID: string; value: string; onChangeText: (text: string) => void }) {
  return <View className="gap-1.5">
    <Text className="text-sm text-muted-foreground">Matching the search</Text>
    <Input><Input.Field testID={testID} accessibilityLabel="Matching the search" placeholder="Enter a search term…" value={value} onChangeText={onChangeText} /></Input>
  </View>;
}

// The one question before a quick filter goes, from its button's menu and from its Edit sheet.
function RemoveQuestion({ open, onOpenChange, onRemove }: { open: boolean; onOpenChange: (open: boolean) => void; onRemove: () => void }) {
  return <ConfirmDialog open={open} onOpenChange={onOpenChange} testID="delete-quick-filter"
    title="Delete quick filter?" description="This removes the quick filter from the filter bar."
    confirmLabel="Delete" onConfirm={onRemove} />;
}

function SavedButton({ button, index, lit, onApply, onEdit, onCustomise, onRemove }: {
  button: SavedFilterButton; index: number; lit: boolean; onApply: () => void; onEdit: () => void; onCustomise?: () => void; onRemove: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const maxWidth = useContext(RowWidth);
  const trigger = useRef<View & { open?: () => void }>(null);
  const opening = useRef(false);
  const openMenu = () => {
    opening.current = true;
    trigger.current?.open?.();
    opening.current = false;
  };
  const contextMenu = { onContextMenu: (event: { preventDefault(): void }) => { event.preventDefault(); openMenu(); } };
  return <><DropdownMenu open={open} onOpenChange={(next) => { if (!next || opening.current) setOpen(next); }}>
    <DropdownMenuTrigger ref={trigger} asChild onPress={onApply}>
      <Pressable role="button" testID={`saved-filter-${index}`} accessibilityLabel={button.name} aria-pressed={lit}
        accessibilityHint="Press and hold for more options" delayLongPress={400} onLongPress={openMenu} {...contextMenu}
        style={{ maxWidth }} className={`${chip} ${lit ? 'border-primary/30 bg-primary/10' : 'border-border bg-card'}`}>
        <Text numberOfLines={1} className={`min-w-0 shrink text-sm ${lit ? 'text-primary' : 'text-foreground'}`}>{button.name}</Text>
      </Pressable>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      <DropdownMenuItem testID="saved-filter-edit" onPress={onEdit}><Text>{`Edit "${button.name}"`}</Text></DropdownMenuItem>
      <DropdownMenuItem testID="saved-filter-customise" onPress={onCustomise}><Text>Customise filter bar</Text></DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem testID="saved-filter-remove" onPress={() => setDeleteOpen(true)}><Text className="text-destructive">Remove from bar</Text></DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
    <RemoveQuestion open={deleteOpen} onOpenChange={setDeleteOpen} onRemove={onRemove} />
  </>;
}

const orderOf = ({ sort }: { sort?: ProductSort | null }) => QUICK_FILTER_ORDERS.find((entry) => entry.sort && sameSort(entry.sort, sort));

// v2's Edit sheet: each change saves as it is made. The ticked rows are the conditions the button held when the sheet opened.
function EditQuickFilter({ button, original, labels, matchNames, onUpdate, onRemove, onClose }: {
  button: SavedFilterButton; original: SavedFilters; labels: Labels;
  matchNames: MatchNames; onUpdate: (patch: Patch) => void; onRemove: () => void; onClose: () => void;
}) {
  const [removing, setRemoving] = useState(false);
  const [name, setName] = useState(button.name);
  const [term, setTerm] = useState(button.search ?? '');
  const rows = ([
    ['categoryId', `In category: ${labels.category ?? original.categoryId}`], ['onSale', 'On Sale'],
    ['tag', `Tag: ${labels.tag ?? original.tag}`], ['collection', `Collection: ${labels.collection ?? original.collection}`],
  ] as const).filter(([key]) => original[key]);
  const typed = term.trim();
  const ticked = rows.filter(([key]) => button.filters[key]).length + (typed ? 1 : 0);
  // Blanking the button's only condition is held, so that it never shows everything: the saved term stays until
  // another condition or an Order by takes its place.
  const update = (patch: Patch) => onUpdate(!typed && button.search ? { ...patch, search: null } : patch);
  const order = orderOf(button) ?? QUICK_FILTER_ORDERS[0];
  return <DialogContent side="right" testID="edit-quick-filter-sheet" className="flex-col gap-4">
    <View className="flex-row items-center justify-between">
      <DialogTitle>{`Edit “${button.name}”`}</DialogTitle>
      <IconButton testID="edit-quick-filter-close" accessibilityLabel="Close" onPress={onClose}><XIcon size={24} /></IconButton>
    </View>
    <ScrollView testID="edit-quick-filter-body" keyboardShouldPersistTaps="handled" className="-mx-1 flex-1" contentContainerClassName="gap-4 px-1 pt-1">
    <View className="gap-1.5">
      <Text className="text-sm font-medium">Button name</Text>
      <Input><Input.Field testID="edit-quick-filter-name" accessibilityLabel="Button name" value={name} onChangeText={(text) => {
        setName(text);
        if (text.trim()) onUpdate({ name: text.trim() });
      }} /></Input>
    </View>
    <View className="gap-1">
      <Text className="text-sm font-medium">Show products that are…</Text>
      {rows.map(([key, label]) => {
        const checked = Boolean(button.filters[key]);
        return <View key={key} className="flex-row items-center gap-3 py-3 border-b border-border">
          <Checkbox testID={`edit-quick-filter-row-${key === 'categoryId' ? 'category' : key}`} accessibilityLabel={label} checked={checked}
            disabled={checked && ticked === 1}
            onCheckedChange={(next) => update({ filters: { ...button.filters, [key]: next ? original[key] : NO_SAVED_FILTERS[key] } })} />
          <Text>{label}</Text>
        </View>;
      })}
    </View>
    <SearchTermRow testID="edit-quick-filter-search" value={term} onChangeText={(text) => {
      setTerm(text);
      const search = text.trim() || null;
      if (search || anyFilter(button.filters) || button.sort) onUpdate({ search });
    }} />
    <QuickFilterMatches testID="edit-quick-filter-matches" matchNames={matchNames} filters={button.filters} search={button.search} sort={button.sort} />
    <View className="gap-1.5">
      <Text className="text-sm font-medium">Then</Text>
      <Text className="text-sm text-muted-foreground">Order by</Text>
      <Select value={{ value: order.id, label: order.label }} onValueChange={(option) => {
        const chosen = QUICK_FILTER_ORDERS.find((entry) => entry.id === option?.value);
        if (chosen) update({ sort: chosen.sort });
      }}>
        <SelectTrigger testID="edit-quick-filter-order" accessibilityLabel="Order by"><SelectValue placeholder="Order by" className="text-foreground" /></SelectTrigger>
        <SelectContent>
          {QUICK_FILTER_ORDERS.filter((entry) => ticked > 0 || entry.sort).map((entry) => <SelectItem key={entry.id} testID={`edit-quick-filter-order-${entry.id}`} value={entry.id} label={entry.label}>
            <Text>{entry.label}</Text>
          </SelectItem>)}
        </SelectContent>
      </Select>
    </View>
    <View>
      <ListRow size="sm" testID="edit-quick-filter-remove" className="border-b-0" onPress={() => setRemoving(true)}
        leading={<View className="text-destructive"><TrashIcon size={16} /></View>}>
        <Text className="font-medium text-destructive">Remove from bar</Text>
      </ListRow>
      <RemoveQuestion open={removing} onOpenChange={setRemoving} onRemove={() => { onRemove(); onClose(); }} />
    </View>
    </ScrollView>
    <View className="mt-auto flex-row justify-end gap-2 border-t border-border pt-4">
      <Button testID="edit-quick-filter-done" onPress={onClose}><Text>Done</Text></Button>
    </View>
  </DialogContent>;
}

// `editing` is the quick filter as it was when its sheet opened; the sheet closes when that filter is gone.
function EditQuickFilterDialog({ editing, onClose, buttons, labelsOf, matchNames, onUpdate, onRemove }: Editing & {
  editing: SavedFilterButton | null; onClose: () => void;
}) {
  const edited = editing && buttons.find((button) => button.id === editing.id);
  return <Dialog open={Boolean(edited)} onOpenChange={(next) => { if (!next) onClose(); }}>
    {editing && edited ? <EditQuickFilter key={editing.id} button={edited} original={editing.filters} labels={labelsOf(editing.filters)}
      matchNames={matchNames} onUpdate={(patch) => onUpdate(editing.id, patch)} onRemove={() => onRemove(editing.id)} onClose={onClose} /> : null}
  </Dialog>;
}

function QuickFilterRow({ button, index, labelsOf, onPress }: Pick<Editing, 'labelsOf'> & {
  button: SavedFilterButton; index: number; onPress: () => void;
}) {
  const { name, filters, search } = button;
  // Naming the picks reads the whole catalogue, so typing in the Edit sheet does not do it again for every row.
  const labels = useMemo(() => labelsOf(filters), [labelsOf, filters]);
  const order = orderOf(button);
  const line = [filters.categoryId && (labels.category ?? filters.categoryId), filters.onSale && 'On Sale',
    filters.tag && (labels.tag ?? filters.tag), filters.collection && (labels.collection ?? filters.collection),
    search && `“${search}”`, order && `Order by ${order.label}`].filter(Boolean).join(' · ');
  return <ListRow testID={`filter-bar-quick-${index}`} accessibilityLabel={line ? `${name}, ${line}` : name} onPress={onPress}
    trailing={<View className="text-muted-foreground"><ChevronRightIcon size={16} /></View>}>
    <Text numberOfLines={1}>{name}</Text>
    {line !== '' && <Text numberOfLines={1} className="text-sm text-muted-foreground">{line}</Text>}
  </ListRow>;
}

/** v2's list of the cashier's own quick filters in the Filter bar sheet; a press opens the Edit sheet over it. */
export function QuickFilterRows(props: Editing) {
  const [editing, setEditing] = useState<SavedFilterButton | null>(null);
  if (!props.buttons.length) return null;
  return <>
    <Text role="heading" className="mt-4 mb-1 text-sm font-semibold text-foreground">Quick filters</Text>
    {props.buttons.map((button, index) => <QuickFilterRow key={button.id} button={button} index={index} labelsOf={props.labelsOf}
      onPress={() => setEditing(button)} />)}
    <EditQuickFilterDialog {...props} editing={editing} onClose={() => setEditing(null)} />
  </>;
}

export function SavedFilterBar({ buttons, current, picked = current, livePicks = (filters) => filters, sort, query = '', labels, labelsOf, matchNames,
  onApply, onAdd, onRemove, onUpdate, onCustomise }: Editing & {
  current: SavedFilters; query?: string;
  picked?: SavedFilters; livePicks?: (filters: SavedFilters) => SavedFilters; sort?: ProductSort | null;
  labels: Labels;
  // The sort comes only with a tap that turns on a button with an Order by; without one the grid's sort is put back.
  onApply: (filters: SavedFilters, sort?: ProductSort | null, search?: string) => void;
  onAdd: (name: string, filters: SavedFilters, search?: string, sort?: ProductSort) => void;
  // v2's Customise filter bar in each saved button's menu opens the Filter bar sheet.
  onCustomise?: () => void;
}) {
  const [editing, setEditing] = useState<SavedFilterButton | null>(null);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [unchecked, setUnchecked] = useState<(keyof SavedFilters)[]>([]);
  const [searchTicked, setSearchTicked] = useState(false);
  const [sortTicked, setSortTicked] = useState(false);
  const term = query.trim();
  const active = livePicks(current);
  const kept = { categoryId: unchecked.includes('categoryId') ? null : active.categoryId,
    onSale: active.onSale && !unchecked.includes('onSale'), tag: unchecked.includes('tag') ? null : active.tag,
    collection: unchecked.includes('collection') ? null : active.collection };
  // v2 offers the grid's order only when it is not the usual one, and leaves it unticked.
  const order = sameSort(sort, DEFAULT_CATALOGUE_SORT) ? undefined : orderOf({ sort });
  const orderText = order && `Ordered by ${order.label} (the grid's order right now)`;
  const keptSort = sortTicked && order?.sort ? order.sort : undefined;
  const namePlaceholder = 'e.g. Sale wines';
  const rows = [
    ['categoryId', `In category: ${labels.category ?? active.categoryId}`, FolderIcon], ['onSale', 'On Sale', CoinIcon],
    ['tag', `Tag: ${labels.tag ?? active.tag}`, TagIcon], ['collection', `Collection: ${labels.collection ?? active.collection}`, FolderIcon],
  ] as const;
  return <View className="flex-row items-center gap-2">
    {buttons.map((button, index) => {
      const live = livePicks(button.filters);
      // As v2's, a tap follows the sort-aware lit state: an unlit chip turns on, even when only its sort is off.
      const lit = savedButtonLit(picked, button, live, sort, query);
      return <SavedButton key={button.id} button={button} index={index} lit={lit}
        onApply={() => lit ? onApply(NO_SAVED_FILTERS, undefined, '') : onApply(live, button.sort, button.search ?? '')}
        onEdit={() => setEditing(button)} onCustomise={onCustomise} onRemove={() => onRemove(button.id)} />;
    })}
    {(anyFilter(active) || term !== '') && <IconButton testID="save-as-button" accessibilityLabel="Save as button" onPress={() => {
      setName(''); setUnchecked([]); setSearchTicked(false); setSortTicked(false); setOpen(true);
    }}><View className="text-muted-foreground"><BookmarkIcon size={16} /></View></IconButton>}
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent side="right" testID="save-as-sheet" className="flex-col gap-4">
        <View className="flex-row items-center justify-between">
          <DialogTitle>Save as button</DialogTitle>
          <IconButton testID="save-as-close" accessibilityLabel="Close" onPress={() => setOpen(false)}><XIcon size={24} /></IconButton>
        </View>
        <ScrollView testID="save-as-body" keyboardShouldPersistTaps="handled" className="-mx-1 flex-1" contentContainerClassName="gap-4 px-1 pt-1">
        <View className="gap-1.5">
          <Text className="text-sm font-medium">Button name</Text>
          <Input><Input.Field testID="save-as-name" accessibilityLabel="Button name" autoFocus placeholder={namePlaceholder} value={name} onChangeText={setName} /></Input>
        </View>
        <View className="items-start">
          <Text className="text-xs font-medium uppercase tracking-wide text-muted-foreground">On the bar</Text>
          <View className="self-stretch rounded-md bg-muted p-3 items-start">
            <View testID="save-as-preview" className={`${chip} max-w-full border-dashed border-muted-foreground/40 bg-card`}>
              <Text numberOfLines={1} className={`min-w-0 shrink text-sm ${name.trim() ? 'text-foreground' : 'text-muted-foreground'}`}>{name.trim() || namePlaceholder}</Text>
            </View>
          </View>
        </View>
        <View className="gap-1">
          <Text className="text-sm font-medium">Keeps what is on screen now</Text>
          {rows.map(([key, label, Icon]) => active[key] ? <View key={key} className="flex-row items-center gap-3 py-3 border-b border-border">
            <Checkbox testID={`save-as-row-${key === 'categoryId' ? 'category' : key}`} accessibilityLabel={label} checked={!unchecked.includes(key)}
              onCheckedChange={(checked) => setUnchecked((prev) => checked ? prev.filter((item) => item !== key) : [...prev, key])} />
            <View className="text-foreground"><Icon size={16} /></View>
            <Text>{label}</Text>
          </View> : null)}
          {term !== '' && <View className="flex-row items-center gap-3 py-3 border-b border-border">
            <Checkbox testID="save-as-row-search" accessibilityLabel={`Search: ${term}`} checked={searchTicked} onCheckedChange={setSearchTicked} />
            <View className="text-foreground"><SearchIcon size={16} /></View>
            <Text>{`Search: ${term}`}</Text>
          </View>}
          {orderText && <View className="flex-row items-center gap-3 py-3 border-b border-border">
            <Checkbox testID="save-as-row-sort" accessibilityLabel={orderText} checked={sortTicked} onCheckedChange={setSortTicked} />
            <View className="text-foreground"><SortIcon size={16} /></View>
            <Text className="min-w-0 shrink">{orderText}</Text>
          </View>}
        </View>
        <QuickFilterMatches testID="save-as-matches" matchNames={matchNames} filters={kept} search={searchTicked ? term : undefined} sort={keptSort} />
        </ScrollView>
        <View className="mt-auto flex-row justify-end gap-2 border-t border-border pt-4">
          <Button variant="outline" testID="save-as-cancel" onPress={() => setOpen(false)}><Text>Cancel</Text></Button>
          <Button testID="save-as-add" disabled={!name.trim() || (!anyFilter(kept) && !searchTicked && !keptSort)} onPress={() => {
            if (keptSort) onAdd(name.trim(), kept, searchTicked ? term : undefined, keptSort);
            else if (searchTicked) onAdd(name.trim(), kept, term); else onAdd(name.trim(), kept);
            setOpen(false);
          }}>
            <Text>Add to bar</Text>
          </Button>
        </View>
      </DialogContent>
    </Dialog>
    <EditQuickFilterDialog editing={editing} onClose={() => setEditing(null)} buttons={buttons} labelsOf={labelsOf}
      matchNames={matchNames} onUpdate={onUpdate} onRemove={onRemove} />
  </View>;
}
