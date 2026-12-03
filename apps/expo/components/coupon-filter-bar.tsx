import { useState, type ReactNode } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { Calendar, Popover, PopoverContent, PopoverTrigger, Select, SelectContent, SelectItem, SelectTrigger, XIcon } from '@tallyui/components';
import type { DayRange } from '@tallyui/pos';
import { COUPON_TYPE_OPTIONS, couponEndDay, type CouponFilters } from '../lib/coupon-filters';

// Copy of TU's Chip/SelectPill/DatePill from order-filter-bar.tsx and filter-pills.tsx; swap when TU exports them.
const chipClass = (on: boolean) => `min-h-11 flex-row items-center gap-1.5 rounded-full border px-3 ${on ? 'border-primary/30 bg-primary/10' : 'border-border bg-card'}`;
const TRIGGER_RESET = 'h-auto min-h-11 w-auto justify-start rounded-none border-0 bg-transparent px-0 py-0';

function Chip({ id, on, label, onClear, trigger }: {
  id: string; on: boolean; label: string; onClear: () => void; trigger: (text: ReactNode) => ReactNode;
}) {
  return <View className={chipClass(on)}>
    {trigger(<Text className={`text-sm ${on ? 'text-primary' : 'text-foreground'}`}>{label}</Text>)}
    {on && <Pressable testID={`${id}-remove`} role="button" accessibilityLabel="Remove" hitSlop={8} onPress={onClear}
      className="min-h-11 min-w-8 items-center justify-center text-primary"><XIcon size={14} /></Pressable>}
  </View>;
}

function SelectPill({ value, onPick, onClear }: {
  value: CouponFilters['type']; onPick: (type: NonNullable<CouponFilters['type']>) => void; onClear: () => void;
}) {
  const id = 'coupons-filter-type';
  const selected = COUPON_TYPE_OPTIONS.find(option => option.value === value);
  return <Select value={selected}>
    <Chip id={id} on={!!selected} label={selected?.label ?? 'Discount Type'} onClear={onClear}
      trigger={text => <SelectTrigger testID={id} className={TRIGGER_RESET}>{text}</SelectTrigger>} />
    <SelectContent testID={`${id}-menu`}>{COUPON_TYPE_OPTIONS.map(option =>
      <SelectItem key={option.value} testID={`${id}-${option.value}`} value={option.value} label={option.label} onPress={() => onPick(option.value)}>
        <Text className="text-sm text-popover-foreground">{option.label}</Text>
      </SelectItem>)}</SelectContent>
  </Select>;
}

function rangeLabel({ from, to }: DayRange) {
  const format = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  if (from === to) return format(from);
  if (from.slice(0, 7) === to.slice(0, 7)) return `${Number(from.slice(8))}–${format(to)}`;
  return `${format(from)} – ${format(to)}`;
}

function DatePill({ value, onPick, onClear }: { value?: DayRange; onPick: (range: DayRange) => void; onClear: () => void }) {
  const id = 'coupons-filter-expires';
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<DayRange | null>(value ?? null);
  return <Popover open={open} onOpenChange={next => { if (next) setDraft(value ?? null); setOpen(next); }}>
    <Chip id={id} on={!!value} label={value ? rangeLabel(value) : 'Expires'} onClear={onClear}
      trigger={text => <PopoverTrigger testID={id} role="button" className="min-h-11 flex-row items-center">{text}</PopoverTrigger>} />
    <PopoverContent testID={`${id}-popover`} align="start" className="w-auto p-2">
      <Calendar testID={`${id}-calendar`} mode="range" value={draft} onChange={setDraft} today={couponEndDay(new Date().toISOString())} />
      <View className="flex-row justify-end pt-2">
        <Pressable testID={`${id}-done`} accessibilityRole="button" onPress={() => { setOpen(false); if (draft) onPick(draft); }}
          className="h-10 justify-center rounded-md bg-primary px-4 active:opacity-90"><Text className="text-sm font-medium text-primary-foreground">Done</Text></Pressable>
      </View>
    </PopoverContent>
  </Popover>;
}

export function CouponFilterBar({ value, onChange }: { value: CouponFilters; onChange: (next: CouponFilters) => void }) {
  return <View testID="coupons-filters" className="flex-row items-center gap-2">
    <ScrollView horizontal showsHorizontalScrollIndicator={false} className="flex-1" contentContainerClassName="flex-row items-center gap-2">
      <SelectPill value={value.type} onPick={type => onChange({ ...value, type })} onClear={() => onChange({ ...value, type: undefined })} />
      <DatePill value={value.expires} onPick={expires => onChange({ ...value, expires })} onClear={() => onChange({ ...value, expires: undefined })} />
    </ScrollView>
  </View>;
}
