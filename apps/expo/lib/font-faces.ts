import { FONT_FACES, type ThemeFontFamily } from '@tallyui/theme';

// Expo web serves apps/expo/public at the root.
export const FONTS_PATH = '/fonts/';
const loadedFamilies = new Set<ThemeFontFamily>();

export async function loadFontFaces(families: readonly ThemeFontFamily[]): Promise<void> {
  if (!globalThis.FontFace || !globalThis.document?.fonts) {
    throw new Error('FontFace and document.fonts are required to load bundled fonts');
  }
  await Promise.all(families.map(async (family) => {
    if (loadedFamilies.has(family)) return;
    await Promise.all(FONT_FACES[family].map(async ({ file, weight, style }) => {
      const face = new FontFace(family, `url(${FONTS_PATH}${file})`, {
        weight: String(weight), style: style ?? 'normal', display: 'swap',
      });
      await face.load();
      // Expo's tsconfig has dom without dom.iterable, which declares add.
      (document.fonts as FontFaceSet & { add(font: FontFace): FontFaceSet }).add(face);
    }));
    loadedFamilies.add(family);
  }));
}
