import { useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { Path } from 'react-native-svg';
import { CheckIcon, createSvgIcon, Popover, PopoverContent, PopoverTrigger, SearchInput, Text, XIcon } from '@tallyui/components';
import {
  PRODUCTS_COLLECTIONS_LABEL, PRODUCTS_COLLECTIONS_NONE, PRODUCTS_COLLECTIONS_SEARCH, PRODUCTS_TAGS_LABEL, PRODUCTS_TAGS_NONE,
  PRODUCTS_TAGS_SEARCH, type ProductTag,
} from '../lib/products-area';

const FolderIcon = createSvgIcon('FolderIcon', () => (
  <Path d="M5 4h4l3 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2" />
), 'category');

// The chip's words and testID stems (`<id>`, `<id>-menu`, `<id>-search`, `<id>-remove`, `<item>-<entry id>`).
export type ChipCopy = { id: string; item: string; label: string; chosen: string; remove: string; search: string;
  none: string; titled?: boolean; icon: 'check' | 'folder' };
const TAGS_COPY: ChipCopy = { id: 'products-tags', item: 'products-tag', icon: 'folder', label: PRODUCTS_TAGS_LABEL, chosen: 'Tag',
  remove: 'Remove tag', search: PRODUCTS_TAGS_SEARCH, none: PRODUCTS_TAGS_NONE };
// The Collections chip: the same chip over the catalogue's Medusa product collections.
export const PRODUCTS_COLLECTIONS_COPY: ChipCopy = { id: 'products-collections', item: 'products-collection',
  label: PRODUCTS_COLLECTIONS_LABEL, chosen: 'Collection', remove: 'Remove collection', search: PRODUCTS_COLLECTIONS_SEARCH,
  none: PRODUCTS_COLLECTIONS_NONE, icon: 'folder' };

// v2's Tags pill: a list of the catalogue's tags with a search box; one tag at a time, its value on the chip with a cross.
export function ProductsTagsChip({ tags, selectedId, onSelect, copy = TAGS_COPY }: {
  tags: ProductTag[]; selectedId: string | null; onSelect: (id: string | null) => void; copy?: ChipCopy;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const selected = tags.find((tag) => tag.id === selectedId) ?? null;
  const textColor = selected ? 'text-primary' : 'text-foreground';
  // The search starts empty each time the list opens.
  const openChange = (next: boolean) => {
    setOpen(next);
    if (!next) setSearch('');
  };
  const query = search.trim().toLowerCase();
  const shown = query ? tags.filter((tag) => tag.value.toLowerCase().includes(query)) : tags;
  return <View className={`flex-row items-center rounded-full border ${selected ? 'border-primary/30 bg-primary/10' : 'border-border bg-card'}`}>
    <Popover open={open} onOpenChange={openChange}>
      <PopoverTrigger asChild>
        <Pressable testID={copy.id} role="button"
          className={`min-h-11 flex-row items-center gap-1.5 pl-3 ${selected ? 'pr-[3px]' : 'pr-3'}`}
          accessibilityLabel={selected ? `${copy.chosen}: ${selected.value}` : copy.label}>
          <View testID={`${copy.id}-icon-${copy.icon}`} className={textColor}>
            {copy.icon === 'check' ? <CheckIcon size={16} /> : <FolderIcon size={16} />}
          </View>
          <Text className={`text-sm ${textColor}`}>
            {selected && copy.titled ? `${copy.chosen}: ${selected.value}` : selected?.value ?? copy.label}
          </Text>
        </Pressable>
      </PopoverTrigger>
      <PopoverContent testID={`${copy.id}-menu`} align="start" className="gap-2 p-2" style={{ width: 240 }}>
        <SearchInput value={search} onChangeText={setSearch} placeholder={copy.search}
          accessibilityLabel={copy.search} testID={`${copy.id}-search`} />
        <ScrollView style={{ maxHeight: 280 }} keyboardShouldPersistTaps="handled">
          {shown.length ? shown.map((tag) => <Pressable key={tag.id} testID={`${copy.item}-${tag.id}`} role="radio"
            aria-checked={tag.id === selected?.id} className={`rounded-md px-2 py-2 ${tag.id === selected?.id ? 'bg-accent' : ''}`}
            onPress={() => {
              onSelect(tag.id);
              openChange(false);
            }}>
            <Text className="text-sm text-popover-foreground">{tag.value}</Text>
          </Pressable>) : <Text className="px-2 py-2 text-sm text-muted-foreground">{copy.none}</Text>}
        </ScrollView>
      </PopoverContent>
    </Popover>
    {selected ? <Pressable testID={`${copy.id}-remove`} role="button" accessibilityLabel={copy.remove} hitSlop={8}
      className="min-h-11 items-center justify-center pl-[3px] pr-3 text-primary" onPress={() => onSelect(null)}>
      <XIcon size={14} />
    </Pressable> : null}
  </View>;
}
