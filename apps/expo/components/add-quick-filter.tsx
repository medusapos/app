import { useState } from 'react';
import { ScrollView, View } from 'react-native';
import {
  Button, ChevronRightIcon, Dialog, DialogContent, DialogTitle, IconButton, Input, ListRow, PlusIcon,
  ChevronDownIcon, Combobox, ComboboxContent, ComboboxInput, ComboboxItem, ComboboxList, ComboboxTrigger,
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue, TagIcon, Text, WarehouseIcon, XIcon,
} from '@tallyui/components';
import type { ProductSort } from '@tallyui/pos';
import {
  PRODUCTS_CATEGORIES_NONE, PRODUCTS_CATEGORIES_SEARCH, PRODUCTS_COLLECTIONS_NONE, PRODUCTS_COLLECTIONS_SEARCH,
  PRODUCTS_TAGS_NONE, PRODUCTS_TAGS_SEARCH,
} from '../lib/products-area';
import { anyFilter, NO_SAVED_FILTERS, QUICK_FILTER_ORDERS, type SavedFilters } from '../lib/saved-filter-buttons';
import { matchesWords } from '../lib/search-words';
import { CoinIcon, FolderIcon } from './filter-chip-icons';
import { chip, QuickFilterMatches, SearchTermRow, type MatchNames } from './saved-filter-buttons';

export type QuickFilterOptions = Record<'category' | 'tag' | 'collection', readonly { id: string; name: string }[]>;

// v2's Under a price, Best sellers and New arrivals have no corresponding filter or sort field here.
const starters = [
  ['category', 'A category', 'One tap straight to a category', 'category', FolderIcon],
  ['sale-in-category', 'On sale in a category', 'Sale wines, sale shoes…', 'category', CoinIcon],
  ['low-stock', 'Low stock', 'Fewest left first', null, WarehouseIcon],
  ['tag', 'A tag', 'Gluten free, Local, Gift…', 'tag', TagIcon],
] as const;
const conditions = [['category', 'In category'], ['onSale', 'On sale'], ['tag', 'Tagged'], ['collection', 'In collection']] as const;

const pickerWords = {
  category: { searchLabel: PRODUCTS_CATEGORIES_SEARCH, emptyLabel: PRODUCTS_CATEGORIES_NONE },
  tag: { searchLabel: PRODUCTS_TAGS_SEARCH, emptyLabel: PRODUCTS_TAGS_NONE },
  collection: { searchLabel: PRODUCTS_COLLECTIONS_SEARCH, emptyLabel: PRODUCTS_COLLECTIONS_NONE },
};

/** Values are positions in `items`, whose first is Any; `index` is -1 while a starter waits for a choice. */
function FilterPicker({ items, index, waiting, label, testID, onPick, searchLabel, emptyLabel }: {
  items: readonly { id: string | null; name: string }[]; searchLabel: string; emptyLabel: string;
  index: number; waiting: boolean; label: string; testID: string; onPick: (index: number) => void }) {
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(false);
  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) setSearch('');
  };
  const typed = search.trim();
  const rows = items.map((item, i) => ({ ...item, i })).filter(({ id, name }) => !typed || (id !== null && matchesWords(typed, [name])));
  const picked = { value: String(index), label: items[index]?.name ?? 'Choose…' };
  return <Combobox open={open} onOpenChange={onOpenChange} value={picked}
    onValueChange={(next) => { if (next) onPick(Number(next.value)); }} searchValue={search} onSearchValueChange={setSearch}>
    <ComboboxTrigger testID={testID} accessibilityLabel={label}>
      <Text className={`text-sm ${waiting ? 'text-primary' : 'text-foreground'}`}>{picked.label}</Text>
      <View aria-hidden className="ml-2 shrink-0 opacity-50"><ChevronDownIcon size={16} /></View>
    </ComboboxTrigger>
    <ComboboxContent>
      <View className="border-b border-border px-2 py-1.5"><ComboboxInput testID={`${testID}-search`}
        accessibilityLabel={searchLabel} placeholder={searchLabel} onSubmitEditing={() => {
          if (!typed || !rows[0]) return;
          onPick(rows[0].i);
          onOpenChange(false);
        }} /></View>
      <ComboboxList>
        {rows.map(({ id, name, i }) => <ComboboxItem key={i} testID={`${testID}-${id ?? 'any'}`} value={String(i)} label={name}>
          <Text className="text-sm text-popover-foreground">{name}</Text></ComboboxItem>)}
        {!rows.length && <View testID={`${testID}-none`} className="items-center py-6">
          <Text className="text-sm text-muted-foreground">{emptyLabel}</Text></View>}
      </ComboboxList>
    </ComboboxContent>
  </Combobox>;
}

export function AddQuickFilter({ options, matchNames, onAdd }: {
  options: () => QuickFilterOptions;
  matchNames: MatchNames;
  onAdd: (name: string, filters: SavedFilters, search?: string, sort?: ProductSort) => void;
}) {
  const [step, setStep] = useState<'starters' | 'editor' | null>(null);
  const [name, setName] = useState('');
  const [filters, setFilters] = useState(NO_SAVED_FILTERS);
  const [text, setText] = useState('');
  const search = text.trim() || undefined;
  const [waiting, setWaiting] = useState<keyof QuickFilterOptions | null>(null);
  const [order, setOrder] = useState(QUICK_FILTER_ORDERS[0]);
  const lists = step && options();
  const start = (id: string, pending: keyof QuickFilterOptions | null) => {
    setName(id === 'low-stock' ? 'Low stock' : '');
    setOrder(id === 'low-stock' ? QUICK_FILTER_ORDERS.find((entry) => entry.id === 'stock-asc')! : QUICK_FILTER_ORDERS[0]);
    setFilters({ ...NO_SAVED_FILTERS, onSale: id === 'sale-in-category' });
    setText('');
    setWaiting(pending);
    setStep('editor');
  };
  return <>
    <ListRow size="sm" testID="product-settings-add-quick-filter" onPress={() => setStep('starters')}
      leading={<View className="text-primary"><PlusIcon size={16} /></View>}>
      <Text className="font-medium text-primary">Add quick filter</Text>
    </ListRow>
    <Dialog open={step !== null} onOpenChange={(open) => { if (!open) setStep(null); }}>
      {lists && <DialogContent side="right" testID="add-quick-filter-sheet" className="flex-col gap-4">
        <View className="flex-row items-center justify-between">
          <DialogTitle>New quick filter</DialogTitle>
          <IconButton testID="add-quick-filter-close" accessibilityLabel="Close" onPress={() => setStep(null)}><XIcon size={24} /></IconButton>
        </View>
        <ScrollView className="-mx-1 flex-1" contentContainerClassName="gap-4 px-1 pt-1">
          {step === 'starters' ? <>
            <Text className="text-muted-foreground">Start from one of these, then change what you like.</Text>
            <View>
              {starters.map(([id, title, line, pending, Icon]) => pending && !lists[pending].length ? null :
                <ListRow key={id} testID={`quick-filter-starter-${id}`} onPress={() => start(id, pending)}
                  leading={<View className="text-foreground"><Icon size={16} /></View>}
                  trailing={<View className="text-muted-foreground"><ChevronRightIcon size={16} /></View>}>
                  <Text>{title}</Text>
                  <Text className="text-sm text-muted-foreground">{line}</Text>
                </ListRow>)}
              <ListRow size="sm" testID="quick-filter-start-scratch" onPress={() => start('scratch', null)}
                leading={<View className="text-primary"><PlusIcon size={16} /></View>}>
                <Text className="font-medium text-primary">Start from scratch</Text>
              </ListRow>
            </View>
          </> : <>
            <View className="gap-1.5">
              <Text className="text-sm font-medium">Button name</Text>
              <Input><Input.Field testID="add-quick-filter-name" accessibilityLabel="Button name" placeholder="e.g. Sale wines" value={name} onChangeText={setName} /></Input>
            </View>
            <View className="items-start">
              <Text className="text-xs font-medium uppercase tracking-wide text-muted-foreground">On the bar</Text>
              <View className="self-stretch rounded-md bg-muted p-3 items-start">
                <View testID="add-quick-filter-preview" className={`${chip} max-w-full border-dashed border-muted-foreground/40 bg-card`}>
                  <Text numberOfLines={1} className={`min-w-0 shrink text-sm ${name.trim() ? 'text-foreground' : 'text-muted-foreground'}`}>{name.trim() || 'e.g. Sale wines'}</Text>
                </View>
              </View>
            </View>
            <Text className="text-sm font-medium">Show products that are…</Text>
            {conditions.map(([field, label]) => {
              if (field !== 'onSale' && !lists[field].length) return null;
              const key = field === 'category' ? 'categoryId' : field;
              const items = field === 'onSale' ? [{ id: 'either', name: 'Either' }, { id: 'yes', name: 'Yes' }]
                : [{ id: null, name: 'Any' }, ...lists[field]];
              // Use positions for Select values so a term named by the id "any" stays distinct from Any.
              const index = field === waiting ? -1 : field === 'onSale' ? Number(filters.onSale) : items.findIndex(({ id }) => id === filters[key]);
              const testID = `add-quick-filter-${field}`;
              const pick = (i: number) => {
                const { id } = items[i];
                setFilters({ ...filters, [key]: field === 'onSale' ? id === 'yes' : id });
                if (field === waiting) setWaiting(null);
              };
              return <View key={field} className="gap-1.5">
                <Text className="text-sm text-muted-foreground">{label}</Text>
                {field !== 'onSale' ? <FilterPicker {...pickerWords[field]} items={items} index={index} waiting={field === waiting} label={label} testID={testID} onPick={pick} />
                : <Select value={{ value: String(index), label: items[index]?.name ?? 'Choose…' }} onValueChange={({ value }) => pick(Number(value))}>
                  <SelectTrigger testID={testID} accessibilityLabel={label}>
                    <SelectValue placeholder={label} className="text-foreground" />
                  </SelectTrigger>
                  <SelectContent>
                    {items.map(({ id, name }, i) => <SelectItem key={i} testID={`${testID}-${id ?? 'any'}`} value={String(i)} label={name}>
                      <Text>{name}</Text>
                    </SelectItem>)}
                  </SelectContent>
                </Select>}
              </View>;
            })}
            <SearchTermRow testID="add-quick-filter-search" value={text} onChangeText={setText} />
            <QuickFilterMatches testID="add-quick-filter-matches" matchNames={matchNames} filters={filters} search={search} sort={order.sort} />
            <View className="gap-1.5">
              <Text className="text-sm font-medium">Then</Text>
              <Text className="text-sm text-muted-foreground">Order by</Text>
              <Select value={{ value: order.id, label: order.label }} onValueChange={({ value }) => {
                setOrder(QUICK_FILTER_ORDERS.find((entry) => entry.id === value)!);
              }}>
                <SelectTrigger testID="add-quick-filter-order" accessibilityLabel="Order by"><SelectValue placeholder="Order by" className="text-foreground" /></SelectTrigger>
                <SelectContent>
                  {QUICK_FILTER_ORDERS.map((entry) => <SelectItem key={entry.id} testID={`add-quick-filter-order-${entry.id}`} value={entry.id} label={entry.label}>
                    <Text>{entry.label}</Text>
                  </SelectItem>)}
                </SelectContent>
              </Select>
            </View>
          </>}
        </ScrollView>
        <View className="mt-auto flex-row justify-end gap-2 border-t border-border pt-4">
          <Button variant="outline" testID="add-quick-filter-cancel" onPress={() => setStep(null)}><Text>Cancel</Text></Button>
          <Button testID="add-quick-filter-add" disabled={step !== 'editor' || !name.trim() || !!waiting || (!anyFilter(filters) && !search && !order.sort)} onPress={() => {
            onAdd(name.trim(), filters, search, order.sort ?? undefined);
            setStep(null);
          }}><Text>Add to bar</Text></Button>
        </View>
      </DialogContent>}
    </Dialog>
  </>;
}
