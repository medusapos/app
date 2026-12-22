import { useState, type ReactNode } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { AppText as Text } from './app-text';
import { CheckIcon, ChevronDownIcon, DateRangeMenu, Popover, PopoverContent, PopoverTrigger, XIcon } from '@tallyui/components';
import { TextClassContext } from '@tallyui/primitives';
import { UserStarIcon } from './filter-chip-icons';
import type { ClosureFilters } from '../lib/reports';

type Option = { value: string; label: string };

function CashierChip({ id, value, options, onChange }: { id: string; value: string; options: Option[]; onChange: (value: string) => void }) {
  return <FilterMenuChip value={value} defaultValue="all" options={options} onChange={onChange} icon={UserStarIcon}
    ids={{ trigger: id, menu: `${id}-menu`, row: (value) => `${id}-option-${value}`, clear: `${id}-remove` }} />;
}

// Shared filter chip following v2's menu-chip.tsx.
export function FilterMenuChip({ value, defaultValue, options, onChange, icon: Icon, ids, triggerLabel }: {
  value: string; defaultValue: string; options: Option[]; onChange: (value: string) => void;
  icon: typeof UserStarIcon; triggerLabel?: string;
  ids: { trigger: string; menu: string; row: (value: string) => string; clear: string };
}) {
  const [open, setOpen] = useState(false);
  const chosen = options.find((option) => option.value === value);
  const active = value !== defaultValue;
  const color = active ? 'text-primary' : 'text-foreground';
  return <Popover open={open} onOpenChange={setOpen}>
    <View className={`min-h-11 flex-row items-center rounded-full border ${active ? 'border-primary/30 bg-primary/10' : 'border-border bg-card'}`}>
      <PopoverTrigger testID={ids.trigger} accessibilityLabel={triggerLabel}
        className={`min-h-11 flex-row items-center gap-1.5 pl-3 ${active ? 'pr-[3px]' : 'pr-3'}`}>
        <TextClassContext.Provider value={color}><Icon size={16} /></TextClassContext.Provider>
        <Text className={`text-sm ${color}`}>{chosen?.label ?? value}</Text>
      </PopoverTrigger>
      {active && <Pressable testID={ids.clear} role="button" accessibilityLabel="Remove" hitSlop={8}
        className="min-h-11 items-center justify-center pl-[3px] pr-3 text-primary" onPress={() => onChange(defaultValue)}>
        <XIcon size={14} />
      </Pressable>}
    </View>
    <PopoverContent testID={ids.menu} align="start" className="p-1">
      <ScrollView className="max-h-96">
        {options.map((option) => {
          const checked = option.value === value;
          return <Pressable key={option.value} testID={ids.row(option.value)} role="radio" aria-checked={checked}
            className={`min-h-11 flex-row items-center gap-2 rounded-md px-3 py-2 ${checked ? 'bg-muted' : ''}`}
            onPress={() => { setOpen(false); if (!checked) onChange(option.value); }}>
            <Text className="flex-1 text-sm text-popover-foreground">{option.label}</Text>
            {checked && <CheckIcon size={16} />}
          </Pressable>;
        })}
      </ScrollView>
    </PopoverContent>
  </Popover>;
}

/** v2's Closures header: the store · register as the view's title, a ⌄ after it, and an inline list. */
export function ClosureRegisterSelect({ value, options, onChange }: { value: string; options: Option[]; onChange: (registerId: string) => void }) {
  const [open, setOpen] = useState(false);
  const chosen = options.find((option) => option.value === value);
  return <View className="shrink gap-1">
    <Pressable testID="closures-register" accessibilityRole="button" onPress={() => setOpen(!open)}
      className="min-h-11 flex-row items-center gap-1">
      <Text numberOfLines={1} className="text-lg font-semibold text-foreground">{chosen?.label ?? value}</Text>
      <View className="text-muted-foreground"><ChevronDownIcon size={18} /></View>
    </Pressable>
    {open ? <View className="rounded-md border border-border bg-card py-1">
      {options.map((option) => <Pressable key={option.value} testID={`closures-register-option-${option.value}`} accessibilityRole="radio"
        accessibilityState={{ checked: option.value === value }}
        className={option.value === value ? 'px-3 py-2 bg-muted' : 'px-3 py-2'}
        onPress={() => { setOpen(false); onChange(option.value); }}>
        <Text className="text-sm text-foreground">{option.label}</Text>
      </Pressable>)}
    </View> : null}
  </View>;
}

/** v2's Closures filter row: period, cashier, and Export CSV (the trailing element) at its right end. */
export function ClosureFiltersBar({ filters, onChange, cashierOptions, trailing }: {
  filters: ClosureFilters; onChange: (next: ClosureFilters) => void; cashierOptions: Option[]; trailing?: ReactNode;
}) {
  return <View testID="closures-filters" className="flex-row flex-wrap items-start gap-2">
    <DateRangeMenu testID="closures-period" timezone="device" value={{ preset: filters.preset, range: filters.range }}
      onChange={(next) => onChange({ ...filters, preset: next.preset, range: next.range })} />
    <CashierChip id="closures-cashier" value={filters.cashierId ?? 'all'}
      options={[{ value: 'all', label: 'All cashiers' }, ...cashierOptions]}
      onChange={(value) => onChange({ ...filters, cashierId: value === 'all' ? null : value })} />
    {trailing ? <View className="ml-auto">{trailing}</View> : null}
  </View>;
}
