// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';

vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }] }));

const app = path.resolve(__dirname, '..');
const read = (file: string) => readFileSync(path.join(app, file), 'utf8');
/** Each `export { a, b } from 'x'` of a file, as [x, [a, b]]. */
const exportsOf = (file: string) => [...read(file).matchAll(/^export \{([^}]*)\} from '([^']+)';/gm)]
  .map(([, names, from]) => [from, names.split(',').map((name) => name.trim()).filter(Boolean)] as const);
const components = path.join(app, 'node_modules/@tallyui/components');
const web = exportsOf('lib/first-screen.web.ts');

it('the web build names the same values as first-screen.ts', () => {
  const [[from, names], ...others] = exportsOf('lib/first-screen.ts');
  expect(from).toBe('@tallyui/components');
  expect(others).toEqual([]);
  expect(names.length).toBeGreaterThan(0);
  expect(web.flatMap(([, own]) => own).sort()).toEqual([...names].sort());
});

it.each(web)('%s is a file of the installed package with those exports', async (from, names) => {
  const base = from.replace('@tallyui/components', components);
  const file = [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find(existsSync);
  expect(file, from).toBeDefined();
  const [module, barrel] = await Promise.all([import(/* @vite-ignore */ file!), import('@tallyui/components')]);
  for (const name of names) {
    expect(module[name], name).toBeDefined();
    expect(module[name], name).toBe((barrel as Record<string, unknown>)[name]);
  }
});

// One value import from the package in any of these puts all of it back in the JavaScript index.html loads.
it.each([
  'app/_layout.tsx', 'app/login.tsx',
  ...['account-button', 'about-dialog', 'app-frame', 'app-scale', 'app-text', 'clear-local-data', 'crash-boundary', 'font-choice', 'gate-screen',
    'icon-choice', 'live-tab-gate', 'register-close', 'saved-mark', 'shortcuts-sheet', 'sign-in-again', 'later-screen',
    'setting-not-saved-toast', 'offline-toast', 'customer-saved-toast',
  ].map((name) => `components/${name}.tsx`),
  'lib/icon-choice.ts', 'lib/settings-layout.tsx',
])('%s takes no value from @tallyui/components', (file) => {
  const imports = read(file).match(/^(?:import|export)\b[^;]*?from '@tallyui\/components[^']*'/gm) ?? [];
  expect(imports.filter((line) => !/^(?:import|export) type\b/.test(line))).toEqual([]);
});
