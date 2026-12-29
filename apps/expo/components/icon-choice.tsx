import type { ReactNode } from 'react';
import { View } from 'react-native';
import { CheckIcon, createSvgIcon, IconSetProvider, RadioGroup, RadioGroupItem, SearchIcon, SettingsIcon, ShoppingCartIcon, Text } from '@tallyui/components';
import { defaultStorage } from '../lib/session';
import { ICON_CHOICES, ICON_LABELS, iconSetFor, isIconChoice, useIconChoice } from '../lib/icon-choice';
import { SavedMark, useSavedMark } from './saved-mark';

// v2's preview, grid and list included. TallyUI exports no grid or list component, so these draw the row's set's viewGrid and
// viewList; every row sits inside a full ICON_SETS family (iconSetFor), so the empty fallback is never drawn.
const ViewGridIcon = createSvgIcon('ViewGridIcon', () => null, 'viewGrid');
const ViewListIcon = createSvgIcon('ViewListIcon', () => null, 'viewList');
const PREVIEW = [ShoppingCartIcon, SearchIcon, ViewGridIcon, ViewListIcon, SettingsIcon, CheckIcon];

export function AppIconSetProvider({ children }: { children: ReactNode }) {
  const { choice } = useIconChoice(defaultStorage());
  return <IconSetProvider set={iconSetFor(choice)}>{children}</IconSetProvider>;
}

export function IconPicker() {
  const { choice, save } = useIconChoice(defaultStorage());
  const { mark, show } = useSavedMark();
  const choose = (id: typeof choice) => { if (id !== choice) show(save(id)); };
  return <View testID="settings-icons" className="gap-2 border-t border-border p-4">
    <Text className="text-base font-semibold text-foreground">Icons</Text>
    <Text className="text-sm text-muted-foreground">The icon family the app uses on this device. Match theme follows the theme you chose. Saved on this till only.</Text>
    <View className="flex-row items-center gap-2">
      <Text testID="settings-icons-current" className="shrink text-sm text-muted-foreground">Current icons: {ICON_LABELS[choice]}</Text>
      {mark && <SavedMark name="icons" outcome={mark} />}
    </View>
    <RadioGroup value={choice} aria-label="Icons" className="gap-0"
      onValueChange={(value) => { if (isIconChoice(value)) choose(value); }}>
      {ICON_CHOICES.map((id) => <View key={id} className="min-h-11 flex-row items-center gap-3 py-2">
        <RadioGroupItem value={id} testID={`icon-choice-${id}`} aria-label={ICON_LABELS[id]} />
        <Text className="flex-1 text-sm text-foreground" onPress={() => choose(id)}>{ICON_LABELS[id]}</Text>
        <IconSetProvider set={iconSetFor(id)}>
          <View testID={`icon-preview-${id}`} className="flex-row gap-2">
            {PREVIEW.map((Glyph) => <Glyph key={Glyph.displayName} size={20} className="text-foreground" />)}
          </View>
        </IconSetProvider>
      </View>)}
    </RadioGroup>
  </View>;
}
