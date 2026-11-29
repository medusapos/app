import { Buffer } from 'node:buffer';
import { existsSync, readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { FONT_FACES, THEME_FONT_FAMILIES } from '@tallyui/theme';
import { expect, it, vi } from 'vitest';
import { loadFontFaces } from '../lib/font-faces.native';

const root = new URL('../', import.meta.url);
type Plugin = [string, { ios: { fonts: string[] }; android: { fonts: unknown[] } }];
const app: { expo: { plugins: (string | Plugin)[] } } = JSON.parse(readFileSync(new URL('app.json', root), 'utf8'));
const options = app.expo.plugins.find((entry): entry is Plugin => Array.isArray(entry) && entry[0] === 'expo-font')![1];

function fontTraits(font: Buffer) {
  const tables = new Map<string, number>();
  for (let index = 0; index < font.readUInt16BE(4); index++) {
    const record = 12 + index * 16;
    tables.set(font.toString('ascii', record, record + 4), font.readUInt32BE(record + 8));
  }
  const name = tables.get('name')!;
  const strings = name + font.readUInt16BE(name + 4);
  const names = new Map<number, string>();
  for (let index = 0; index < font.readUInt16BE(name + 2); index++) {
    const record = name + 6 + index * 12;
    const id = font.readUInt16BE(record + 6);
    if (font.readUInt16BE(record) !== 3 || font.readUInt16BE(record + 4) !== 0x409 || (id !== 16 && id !== 1)) continue;
    const start = strings + font.readUInt16BE(record + 10);
    const bytes = font.subarray(start, start + font.readUInt16BE(record + 8));
    names.set(id, Buffer.from(bytes).swap16().toString('utf16le'));
  }
  const os2 = tables.get('OS/2')!;
  return {
    family: names.get(16) ?? names.get(1),
    weight: font.readUInt16BE(os2 + 4),
    italic: Boolean(font.readUInt16BE(os2 + 62) & 1),
  };
}

it('F1 app.json embeds every FONT_FACES file for iOS, and each file exists', () => {
  const paths = Object.values(FONT_FACES).flatMap(faces => faces.map(({ file }) => `./public/fonts/${file}`));
  expect(options.ios.fonts).toEqual(paths);
  for (const path of paths) expect(existsSync(new URL(path, root)), path).toBe(true);
});

it("F2 app.json gives Android one font family per theme family with each face's weight and style", () => {
  expect(options.android.fonts).toEqual(Object.values(THEME_FONT_FAMILIES).map(fontFamily => ({
    fontFamily,
    fontDefinitions: FONT_FACES[fontFamily].map(({ file, weight, style }) => ({
      path: `./public/fonts/${file}`, weight, style: style ?? 'normal',
    })),
  })));
});

it('F3 app.json has no top-level expo-font fonts list', () => {
  expect(options).not.toHaveProperty('fonts');
});

it("F4 every bundled face's typographic family, weight class and italic bit match FONT_FACES", () => {
  for (const [family, faces] of Object.entries(FONT_FACES)) {
    for (const { file, weight, style } of faces) {
      const font = readFileSync(new URL(`./public/fonts/${file}`, root));
      expect(fontTraits(font), file).toEqual({ family, weight, italic: style === 'italic' });
    }
  }
});

it('F5 the native loader resolves for every family without FontFace or document', async () => {
  vi.stubGlobal('FontFace', undefined);
  vi.stubGlobal('document', undefined);
  try {
    await expect(loadFontFaces(Object.values(THEME_FONT_FAMILIES))).resolves.toBeUndefined();
  } finally { vi.unstubAllGlobals(); }
});
