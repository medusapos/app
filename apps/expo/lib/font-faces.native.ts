import type { ThemeFontFamily } from '@tallyui/theme';

export async function loadFontFaces(families: readonly ThemeFontFamily[]): Promise<void> {
  // The expo-font plugin in app.json embeds the faces at build time.
  void families;
}
