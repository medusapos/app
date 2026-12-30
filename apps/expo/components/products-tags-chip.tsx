import { useRef, useState, type KeyboardEvent } from 'react';
import { Platform, Pressable, ScrollView, View } from 'react-native';
import { CheckIcon, Popover, PopoverContent, PopoverTrigger, SearchInput, Text, XIcon } from '@tallyui/components';
import { FolderIcon } from './filter-chip-icons';
import {
  PRODUCTS_CATEGORIES_LABEL, PRODUCTS_CATEGORIES_NONE, PRODUCTS_CATEGORIES_REMOVE, PRODUCTS_CATEGORIES_SEARCH,
  PRODUCTS_COLLECTIONS_LABEL, PRODUCTS_COLLECTIONS_NONE, PRODUCTS_COLLECTIONS_SEARCH, PRODUCTS_TAGS_LABEL, PRODUCTS_TAGS_NONE,
  PRODUCTS_TAGS_SEARCH, type ProductTag,
} from '../lib/products-area';
import { matchesWords } from '../lib/search-words';
import { useIsPhoneWindow } from '../lib/use-is-phone';

// The chip's words and testID stems (`<id>`, `<id>-menu`, `<id>-search`, `<id>-remove`, `<item>-<entry id>`).
// `plainUpTo`: the longest list that opens without a search box; absent, the list always has one.
export type ChipCopy = { id: string; item: string; label: string; chosen: string; remove: string; search: string;
  none: string; titled?: boolean; icon: 'check' | 'folder'; plainUpTo?: number };
const TAGS_COPY: ChipCopy = { id: 'products-tags', item: 'products-tag', icon: 'folder', label: PRODUCTS_TAGS_LABEL, chosen: 'Tag',
  remove: 'Remove tag', search: PRODUCTS_TAGS_SEARCH, none: PRODUCTS_TAGS_NONE };
// The Collections chip: the same chip over the catalogue's Medusa product collections.
export const PRODUCTS_COLLECTIONS_COPY: ChipCopy = { id: 'products-collections', item: 'products-collection',
  label: PRODUCTS_COLLECTIONS_LABEL, chosen: 'Collection', remove: 'Remove collection', search: PRODUCTS_COLLECTIONS_SEARCH,
  none: PRODUCTS_COLLECTIONS_NONE, icon: 'folder' };
const CATEGORIES_COPY: ChipCopy = { id: 'products-categories', item: 'products-category', icon: 'folder',
  label: PRODUCTS_CATEGORIES_LABEL, chosen: PRODUCTS_CATEGORIES_LABEL, remove: PRODUCTS_CATEGORIES_REMOVE,
  search: PRODUCTS_CATEGORIES_SEARCH, none: PRODUCTS_CATEGORIES_NONE };

// Web, a list without a search box: opens on the chosen value, else the first. The menu is not placed yet at this point, so the
// page must not scroll to it; only the list itself scrolls, when the chosen value sits below its fold.
const focusChosen = (menu: View | null) => {
  const node = menu as unknown as HTMLElement | null;
  const row = node?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]') ?? node?.querySelector<HTMLElement>('[role="radio"]');
  if (!row) return;
  row.focus({ preventScroll: true });
  const list = row.parentElement?.parentElement;
  if (list) list.scrollTop = Math.max(0, row.offsetTop + row.offsetHeight - list.clientHeight);
};

// v2's Tags pill: a list of the catalogue's tags with a search box; one tag at a time, its value on the chip with a cross.
export function ProductsTagsChip({ tags, selectedId, onSelect, copy = TAGS_COPY, compact }: {
  tags: ProductTag[]; selectedId: string | null; onSelect: (id: string | null) => void; copy?: ChipCopy; compact?: boolean;
}) {
  return <PickerChip tags={tags} chosen={tags.filter((tag) => tag.id === selectedId)} onPress={onSelect} onClear={() => onSelect(null)}
    copy={copy} compact={compact} />;
}

// v2's Category pill: several categories at once, the list open while they are ticked. `selectedIds` is in the order chosen.
export function ProductsCategoriesChip({ categories, selectedIds, onChange }: {
  categories: ProductTag[]; selectedIds: string[]; onChange: (ids: string[]) => void;
}) {
  return <PickerChip multiple tags={categories} chosen={selectedIds.flatMap((id) => categories.find((category) => category.id === id) ?? [])}
    onPress={(id) => onChange(selectedIds.includes(id) ? selectedIds.filter((other) => other !== id) : [...selectedIds, id])}
    onClear={() => onChange([])} copy={CATEGORIES_COPY} />;
}

// The chip and its list. `multiple` ticks rows and stays open; without it a press picks one entry and closes the list.
function PickerChip({ tags, chosen, onPress, onClear, copy, compact, multiple }: {
  tags: ProductTag[]; chosen: ProductTag[]; onPress: (id: string) => void; onClear: () => void; copy: ChipCopy; compact?: boolean;
  multiple?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const phone = useIsPhoneWindow();
  const selected = chosen[0];
  const textColor = selected ? 'text-primary' : 'text-foreground';
  const height = compact ? 'h-[30px]' : 'min-h-11';
  // The search starts empty each time the list opens. Not cleared on closing: a phone's sheet still shows the list as it leaves.
  const openChange = (next: boolean) => {
    setOpen(next);
    if (next) setSearch('');
  };
  const plain = copy.plainUpTo !== undefined && tags.length <= copy.plainUpTo;
  const chip = useRef<View>(null);
  const query = plain ? '' : search.trim();
  const shown = query ? tags.filter((tag) => matchesWords(query, [tag.value])) : tags;
  const webKeys = Platform.OS === 'web' && {
    // Capture before react-native-web's TextInput stops keydown from bubbling.
    onKeyDownCapture(event: KeyboardEvent<HTMLElement>) {
      const { key, currentTarget, target, nativeEvent } = event;
      // react-native-web presses a checkbox on Enter only; Space must tick it too.
      if (key === ' ' && (target as HTMLElement).getAttribute('role') === 'checkbox') {
        event.preventDefault();
        (target as HTMLElement).click();
        return;
      }
      if (key !== 'ArrowDown' && key !== 'ArrowUp') return;
      if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || nativeEvent.isComposing || nativeEvent.keyCode === 229) return;
      const input = currentTarget.querySelector('input');
      const rows = Array.from(currentTarget.querySelectorAll<HTMLElement>('[role="radio"], [role="checkbox"]'));
      if (target === input) {
        if (key !== 'ArrowDown' || !rows.length) return;
        event.preventDefault();
        rows[0].focus();
        return;
      }
      const index = rows.findIndex((row) => row === target);
      if (index < 0) return;
      event.preventDefault();
      if (key === 'ArrowDown') rows[index + 1]?.focus();
      else if (index === 0) input?.focus();
      else rows[index - 1].focus();
    },
    ...(plain && { ref: focusChosen, onEscapeKeyDown: () => chip.current?.focus() }),
  };
  return <View className={`flex-row items-center rounded-full border ${selected ? 'border-primary/30 bg-primary/10' : 'border-border bg-card'}`}>
    <Popover open={open} onOpenChange={openChange}>
      <PopoverTrigger asChild ref={chip}>
        <Pressable testID={copy.id} role="button" hitSlop={compact ? { top: 7, bottom: 7 } : undefined}
          className={`${height} flex-row items-center gap-1.5 pl-3 ${selected ? 'pr-[3px]' : 'pr-3'}`}
          accessibilityLabel={selected ? `${copy.chosen}: ${chosen.map((tag) => tag.value).join(', ')}` : copy.label}>
          <View testID={`${copy.id}-icon-${copy.icon}`} className={textColor}>
            {copy.icon === 'check' ? <CheckIcon size={16} /> : <FolderIcon size={16} />}
          </View>
          <Text className={`text-sm ${textColor}`}>
            {selected && copy.titled ? `${copy.chosen}: ${selected.value}` : selected?.value ?? copy.label}
            {chosen.length > 1 ? ` +${chosen.length - 1}` : ''}
          </Text>
        </Pressable>
      </PopoverTrigger>
      {/* On a phone a bottom sheet, which drops the width; only the list scrolls, so the search field stays in view. */}
      <PopoverContent sheetScroll={false} testID={`${copy.id}-menu`} align="start" className="gap-2 p-2" style={{ width: 320 }} {...webKeys}>
        {plain ? null : <SearchInput autoFocus value={search} onChangeText={setSearch} placeholder={copy.search}
          accessibilityLabel={copy.search} testID={`${copy.id}-search`} />}
        <ScrollView style={phone ? { flexGrow: 0, flexShrink: 1 } : { maxHeight: 280 }} keyboardShouldPersistTaps="handled">
          {shown.length ? shown.map((tag) => <Pressable key={tag.id} testID={`${copy.item}-${tag.id}`} role={multiple ? 'checkbox' : 'radio'}
            aria-checked={chosen.includes(tag)} className={`rounded-md px-2 py-2 ${chosen.includes(tag) ? 'bg-muted' : ''}${multiple ? ' flex-row items-center gap-2' : ''}`}
            onPress={() => {
              onPress(tag.id);
              if (!multiple) openChange(false);
            }}>
            <Text className={`text-sm text-popover-foreground${multiple ? ' flex-1' : ''}`}>{tag.value}</Text>
            {multiple && chosen.includes(tag) ? <CheckIcon size={16} /> : null}
          </Pressable>) : <Text className="px-2 py-2 text-sm text-muted-foreground">{copy.none}</Text>}
        </ScrollView>
      </PopoverContent>
    </Popover>
    {selected ? <Pressable testID={`${copy.id}-remove`} role="button" accessibilityLabel={copy.remove}
      hitSlop={compact ? { top: 7, bottom: 7, left: 8, right: 8 } : 8}
      className={`${height} items-center justify-center pl-[3px] pr-3 text-primary`} onPress={onClear}>
      <XIcon size={14} />
    </Pressable> : null}
  </View>;
}
