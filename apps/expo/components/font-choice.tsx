import { useEffect, type ReactNode } from 'react';
import { Platform, View } from 'react-native';
import { FontProvider, RadioGroup, RadioGroupItem, Text } from '@tallyui/components';
import { familiesForType, fontFamilyStyle, TYPE_SETS, type ThemeType } from '@tallyui/theme';
import { defaultStorage } from '../lib/session';
import { FONT_CHOICES, FONT_LABELS, isFontChoice, loadFontFaces, useFontChoice } from '../lib/font-choice';

export function AppFontProvider({ children }: { children: ReactNode }) {
  const { choice } = useFontChoice(defaultStorage());
  return <FontProvider font={choice} loadFonts={loadFontFaces}>{children}</FontProvider>;
}

export function FontPicker() {
  const { choice, save } = useFontChoice(defaultStorage());
  useEffect(() => {
    const families = [...new Set(FONT_CHOICES.flatMap((id) => familiesForType(TYPE_SETS[id])))];
    void loadFontFaces(families).catch(() => { /* A failed preview just shows the fallback face. */ });
  }, []);
  return <View testID="settings-font" className="gap-2 border-t border-border p-4">
    <Text className="text-base font-semibold text-foreground">Fonts</Text>
    <Text className="text-sm text-muted-foreground">The typeface this till's text uses. Saved on this till only.</Text>
    <Text className="text-sm text-muted-foreground">Current fonts: {FONT_LABELS[choice]}</Text>
    <RadioGroup value={choice} aria-label="Font" className="gap-0"
      onValueChange={(value) => { if (isFontChoice(value) && value !== choice) save(value); }}>
      {FONT_CHOICES.map((id) => {
        const type: ThemeType = TYPE_SETS[id];
        const sample = `text-lg text-foreground${id === 'system' ? ' font-sans' : ''}`;
        return <View key={id} className="min-h-11 flex-row items-center gap-3 py-2">
          <RadioGroupItem value={id} testID={`font-choice-${id}`} aria-label={FONT_LABELS[id]} />
          <Text className="min-w-0 flex-1 text-sm text-foreground" numberOfLines={1}
            onPress={() => { if (id !== choice) save(id); }}>{FONT_LABELS[id]}</Text>
          <View testID={`font-samples-${id}`} aria-hidden className="flex-row items-center gap-3 shrink-0">
            <Text testID={`font-preview-${id}`} className={sample}
              style={fontFamilyStyle(type.body, Platform.OS === 'web')}>Aa</Text>
            <Text testID={`font-preview-${id}-number`} className={`${sample} tabular-nums`}
              style={fontFamilyStyle(type.num, Platform.OS === 'web')}>12.50</Text>
            <Text testID={`font-preview-${id}-total`} className={`${sample} font-semibold${type.displayItalic ? ' italic' : ''}`}
              style={fontFamilyStyle(type.display, Platform.OS === 'web')}>Total</Text>
          </View>
        </View>;
      })}
    </RadioGroup>
  </View>;
}
