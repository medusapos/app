import { useState, type ReactNode } from 'react';
import { Pressable, ScrollView, Text, useWindowDimensions, View } from 'react-native';
import { Button, Calendar, InfoCircleIcon, Popover, PopoverContent, PopoverTrigger, Select, SelectContent, SelectItem, SelectTrigger, Text as TableText, XIcon } from '@tallyui/components';
import { TextClassContext } from '@tallyui/primitives';
import { DATE_PRESETS, presetRange, type DayRange } from '@tallyui/pos';
import { COUPON_DATE_PRESET_LABELS, COUPON_TYPE_OPTIONS, couponEndDay, expiresPillLabel, type CouponFilters } from '../lib/coupon-filters';
import { COUPON_STATUS_OPTIONS } from '../lib/coupon-status';
import { CalendarIcon, PercentageIcon } from './filter-chip-icons';

// Copy of TU's Chip/SelectPill/DatePill, including PillIcon, from order-filter-bar.tsx and filter-pills.tsx; swap when TU exports them.
const chipClass = (on: boolean) => `min-h-11 flex-row items-center gap-1.5 rounded-full border px-3 ${on ? 'border-primary/30 bg-primary/10' : 'border-border bg-card'}`;
// Copies of WIDE_MIN_WIDTH and POPOVER_HEIGHT_CAP from TU's date-range-menu.tsx.
const WIDE_MIN_WIDTH = 768;
const POPOVER_HEIGHT_CAP = 0.92;
const TRIGGER_RESET = 'h-auto min-h-11 w-auto justify-start rounded-none border-0 bg-transparent px-0 py-0';

function Chip({ id, on, label, icon, onClear, trigger }: {
  icon?: ReactNode;
  id: string; on: boolean; label: string; onClear: () => void; trigger: (text: ReactNode) => ReactNode;
}) {
  const color = on ? 'text-primary' : 'text-foreground';
  const labelText = <Text className={`text-sm ${color}`}>{label}</Text>;
  return <View className={chipClass(on)}>
    {trigger(icon ? <View className="flex-row items-center gap-1.5">
      <TextClassContext.Provider value={color}><View testID={`${id}-icon`} className={color} aria-hidden importantForAccessibility="no-hide-descendants">{icon}</View></TextClassContext.Provider>
      {labelText}</View> : labelText)}
    {on && <Pressable testID={`${id}-remove`} role="button" accessibilityLabel="Remove" hitSlop={8} onPress={onClear}
      className="min-h-11 min-w-8 items-center justify-center text-primary"><XIcon size={14} /></Pressable>}
  </View>;
}

function SelectPill<Value extends string>({ id, placeholder, options, value, icon, onPick, onClear }: {
  icon?: ReactNode;
  id: string; placeholder: string; options: readonly { value: Value; label: string }[];
  value?: Value; onPick: (value: Value) => void; onClear: () => void;
}) {
  const selected = options.find(option => option.value === value);
  return <Select value={selected}>
    <Chip id={id} on={!!selected} label={selected?.label ?? placeholder} onClear={onClear}
      icon={icon}
      trigger={text => <SelectTrigger testID={id} className={TRIGGER_RESET}>{text}</SelectTrigger>} />
    <SelectContent testID={`${id}-menu`}>{options.map(option =>
      <SelectItem key={option.value} testID={`${id}-${option.value.toLowerCase()}`} value={option.value} label={option.label} onPress={() => onPick(option.value)}>
        <Text className="text-sm text-popover-foreground">{option.label}</Text>
      </SelectItem>)}</SelectContent>
  </Select>;
}

function DatePill({ value, onPick, onClear }: { value?: DayRange; onPick: (range: DayRange) => void; onClear: () => void }) {
  const id = 'coupons-filter-expires';
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<DayRange | null>(value ?? null);
  const [calendarKey, setCalendarKey] = useState(0);
  const { width, height } = useWindowDimensions();
  const wide = width >= WIDE_MIN_WIDTH;
  const now = new Date();
  const choose = (range: DayRange) => {
    setDraft(range);
    setCalendarKey(key => key + 1); // Show the preset's starting month and forget any first tap.
  };
  const presets = DATE_PRESETS.map(preset => {
    const range = presetRange(preset, now, 'device');
    const on = draft?.from === range.from && draft.to === range.to;
    return <Pressable key={preset} testID={`${id}-preset-${preset}`} accessibilityRole="button" aria-selected={on}
      className={chipClass(on)} onPress={() => choose(range)}>
      <Text className={`text-sm ${on ? 'text-primary' : 'text-foreground'}`}>{COUPON_DATE_PRESET_LABELS[preset]}</Text>
    </Pressable>;
  });
  return <Popover open={open} onOpenChange={next => { if (next) setDraft(value ?? null); setOpen(next); }}>
    <Chip id={id} on={!!value} label={value ? expiresPillLabel(value) : 'Expires'} onClear={onClear}
      icon={<CalendarIcon size={16} />}
      trigger={text => <PopoverTrigger testID={id} role="button" className="min-h-11 flex-row items-center">{text}</PopoverTrigger>} />
    <PopoverContent testID={`${id}-popover`} align="start" className="w-auto p-2" sheetScroll={false}
      style={{ maxHeight: Math.floor(height * POPOVER_HEIGHT_CAP) }}>
      <ScrollView testID={`${id}-body`} style={{ flexGrow: 0, flexShrink: 1 }}>
        <View className={wide ? 'flex-row items-start gap-2' : ''}>
          {wide ? <View className="gap-1">{presets}</View>
            : <ScrollView testID={`${id}-presets`} horizontal showsHorizontalScrollIndicator={false}
              className="pb-1" contentContainerClassName="flex-row items-center gap-2 px-2 py-1">{presets}</ScrollView>}
          <View className={wide ? '' : 'w-full max-w-[360px] self-center'}>
            <Calendar key={calendarKey} testID={`${id}-calendar`} mode="range" value={draft} onChange={setDraft} today={couponEndDay(now.toISOString())} />
          </View>
        </View>
      </ScrollView>
      <View className="flex-row justify-end pt-2">
        <Pressable testID={`${id}-done`} accessibilityRole="button" onPress={() => { setOpen(false); if (draft) onPick(draft); }}
          className="h-11 justify-center rounded-md bg-primary px-4 active:opacity-90"><Text className="text-sm font-medium text-primary-foreground">Done</Text></Pressable>
      </View>
    </PopoverContent>
  </Popover>;
}

export function CouponFilterBar({ value, onChange, showStatus = false }: { value: CouponFilters; onChange: (next: CouponFilters) => void; showStatus?: boolean }) {
  const setCount = Number(showStatus && value.status !== undefined) + Number(value.type !== undefined) + Number(value.expires !== undefined);
  return <View testID="coupons-filters" className="flex-row items-center gap-2">
    <ScrollView horizontal showsHorizontalScrollIndicator={false} className="flex-1" contentContainerClassName="flex-row items-center gap-2">
      {showStatus && <SelectPill id="coupons-filter-status" placeholder="Status" options={COUPON_STATUS_OPTIONS.map(label => ({ value: label, label }))}
        icon={<InfoCircleIcon size={16} />}
        value={value.status} onPick={status => onChange({ ...value, status })} onClear={() => onChange({ ...value, status: undefined })} />}
      <SelectPill id="coupons-filter-type" placeholder="Discount Type" options={COUPON_TYPE_OPTIONS}
        icon={<PercentageIcon size={16} />}
        value={value.type} onPick={type => onChange({ ...value, type })} onClear={() => onChange({ ...value, type: undefined })} />
      <DatePill value={value.expires} onPick={expires => onChange({ ...value, expires })} onClear={() => onChange({ ...value, expires: undefined })} />
      {setCount >= 2 && <Button variant="ghost" size="sm" testID="coupons-filter-clear-all" accessibilityLabel="Clear all filters" onPress={() => onChange({})}>
        <TableText>Clear all</TableText>
      </Button>}
    </ScrollView>
  </View>;
}
