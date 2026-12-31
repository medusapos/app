import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkScriptNames, renameScripts } from './web-file-names.mjs';

const JS = '/_expo/static/js/web/';
const here = dirname(fileURLToPath(import.meta.url));
const md5 = (text: string) => createHash('md5').update(text).digest('hex');
/** The path `expo export` could give a script: a hash that is not its content's. */
const old = (base: string, seed = base) => `${JS}${base}-${md5(`source of ${seed}`)}.js`;

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'web-file-names-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(files: Record<string, string>, name = 'dist') {
  const dist = join(root, name);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dist, path)), { recursive: true });
    writeFileSync(join(dist, path), text);
  }
  return dist;
}
const read = (dist: string): Record<string, string> => Object.fromEntries(
  readdirSync(dist, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name)).sort()
    .map(file => [file.slice(dist.length), readFileSync(file, 'utf8')]));
/** The final path of the one script with this base name. */
function named(dist: string, base: string) {
  const found = Object.keys(read(dist)).filter(path => path.startsWith(`${JS}${base}-`) && path.length === old(base).length);
  expect(found).toHaveLength(1);
  return found[0]!;
}

const LOWEST = old('jspdf.es');
/** index.html -> entry -> later-screens -> jspdf.es, with a script beside the chain. */
const chain = (lowest: string) => ({
  '/index.html': `<script src="${old('__common')}" defer></script><script src="${old('entry')}" defer></script>`,
  '/metadata.json': '{"version":0}',
  [old('entry')]: `load("${old('later-screens')}")`,
  [old('later-screens')]: `load("${LOWEST}")`,
  [LOWEST]: lowest,
  [old('__common')]: 'common é',
});

/** The export must be refused with this message and stay as it was. */
function refused(files: Record<string, string>, message: string | RegExp) {
  const dist = write(files);
  expect(() => renameScripts(dist)).toThrow(message);
  expect(read(dist)).toEqual(files);
}

describe('renameScripts', () => {
  it('gives a changed script and every script above it another name, and no other', () => {
    const [one, two] = [write(chain('one'), 'one'), write(chain('two'), 'two')];
    renameScripts(one);
    renameScripts(two);
    for (const base of ['jspdf.es', 'later-screens', 'entry']) expect(named(one, base)).not.toBe(named(two, base));
    expect(named(one, '__common')).toBe(named(two, '__common'));
    for (const dist of [one, two]) {
      const files = read(dist);
      expect(files['/index.html']).toBe(
        `<script src="${named(dist, '__common')}" defer></script><script src="${named(dist, 'entry')}" defer></script>`);
      expect(files[named(dist, 'entry')]).toBe(`load("${named(dist, 'later-screens')}")`);
      expect(files[named(dist, 'later-screens')]).toBe(`load("${named(dist, 'jspdf.es')}")`);
      for (const [path, text] of Object.entries(files)) if (path.startsWith(JS)) expect(path).toContain(`-${md5(text)}.js`);
      expect(Object.keys(files)).toHaveLength(6);
    }
  });

  it('gives the same names for the same input, and changes nothing the second time', () => {
    const [one, two] = [write(chain('same'), 'one'), write(chain('same'), 'two')];
    expect(renameScripts(one)).toHaveLength(4);
    renameScripts(two);
    const files = read(one);
    expect(read(two)).toEqual(files);
    expect(renameScripts(one)).toEqual([]);
    expect(read(one)).toEqual(files);
  });

  it('tells scripts with one base name apart, and follows a script named twice and by two others', () => {
    const [first, second] = [old('index', 'first'), old('index', 'second')];
    const dist = write({
      '/index.html': old('__expo-metro-runtime'),
      '/deep/files.json': JSON.stringify({ start: first }),
      [old('__expo-metro-runtime')]: `["${first}","${second}","${first}"]`,
      [old('other')]: `["${second}"]`,
      [first]: 'first',
      [second]: 'second',
    });
    renameScripts(dist);
    const [newFirst, newSecond] = [`${JS}index-${md5('first')}.js`, `${JS}index-${md5('second')}.js`];
    const files = read(dist);
    expect(files[newFirst]).toBe('first');
    expect(files[newSecond]).toBe('second');
    expect(files[named(dist, '__expo-metro-runtime')]).toBe(`["${newFirst}","${newSecond}","${newFirst}"]`);
    expect(files[named(dist, 'other')]).toBe(`["${newSecond}"]`);
    expect(files['/deep/files.json']).toBe(JSON.stringify({ start: newFirst }));
    expect(files['/index.html']).toBe(named(dist, '__expo-metro-runtime'));
  });

  it('stops when there is no script', () => refused({ '/index.html': '', '/x.js': '' }, 'No script under'));
  it('stops at a script without a hash', () => refused({ [`${JS}entry.js`]: '' }, `${JS}entry.js`));
  it('stops at a script that is not in the export', () =>
    refused({ [old('entry')]: `"${old('gone')}"` }, `${old('entry')} names ${old('gone')}`));
  it('stops at scripts that name each other in a circle', () =>
    refused({ [old('a')]: `"${old('b')}"`, [old('b')]: `"${old('a')}"` }, `${old('a')} -> ${old('b')} -> ${old('a')}`));
  it('stops at a script that names itself', () =>
    refused({ [old('a')]: `"${old('a')}"` }, `${old('a')} -> ${old('a')}`));
  it.each([
    ['a script outside the folder', '/worker.js', LOWEST],
    ['a script, without its folder', old('entry'), LOWEST.slice(JS.length)],
    ['a page, without its folder', '/index.html', LOWEST.slice(JS.length)],
    ['a json file, without its folder', '/files.json', LOWEST.slice(JS.length)],
  ])('stops when an old name is left in %s', (_, path, text) =>
    refused({ [LOWEST]: 'lowest', [path]: text }, `still names ${LOWEST}`));
});

describe('--check', () => {
  const check = (dist: string, script = join(here, 'web-file-names.mjs')) =>
    spawnSync(process.execPath, [script, '--check', dist], { encoding: 'utf8' });

  it('fails before the renaming and passes after it, through a symlink too', () => {
    const dist = write(chain('one'));
    symlinkSync(here, join(root, 'linked'));
    for (const script of [undefined, join(root, 'linked', 'web-file-names.mjs')]) {
      expect(check(dist, script)).toMatchObject({ status: 1, stderr: expect.stringContaining(old('entry')) });
    }
    renameScripts(dist);
    expect(check(dist)).toMatchObject({ status: 0, stderr: '' });
  });

  it('names a script changed by one byte, and a script that is not there', () => {
    const dist = write(chain('one'));
    renameScripts(dist);
    const lowest = named(dist, 'jspdf.es');
    writeFileSync(join(dist, lowest), 'onf');
    expect(checkScriptNames(dist)).toEqual([expect.stringContaining(lowest)]);
    rmSync(join(dist, lowest));
    expect(checkScriptNames(dist)).toEqual([`${named(dist, 'later-screens')} names ${lowest}, which is not in the export`]);
  });

  it('passes an export without the folder, and says so', () =>
    expect(check(write({ '/x.js': '' }))).toMatchObject({ status: 0, stdout: expect.stringContaining('nothing to check') }));
});

describe('export-web.mjs', () => {
  function run(status: number, ...args: string[]) {
    write({ '/expo': `#!/bin/sh\necho "expo $*"\nexit ${status}\n` }, 'bin');
    chmodSync(join(root, 'bin/expo'), 0o755);
    const env = { ...process.env, PATH: join(root, 'bin') + delimiter + process.env.PATH };
    return spawnSync(process.execPath, [join(here, 'export-web.mjs'), ...args], { cwd: root, env, encoding: 'utf8' });
  }

  it('passes its arguments on and renames the scripts in dist', () => {
    const dist = write(chain('one'));
    expect(run(0, '--clear')).toMatchObject({ status: 0, stdout: expect.stringContaining('expo export --platform web --clear\n') });
    expect(checkScriptNames(dist)).toEqual([]);
  });

  it('ends with the exit code of a failed export and renames nothing', () => {
    const dist = write(chain('one'));
    expect(run(7).status).toBe(7);
    expect(read(dist)).toEqual(chain('one'));
  });

  it('fails when the renaming fails', () => {
    write({ '/index.html': '' });
    expect(run(0)).toMatchObject({ status: 1, stderr: expect.stringContaining('No script under') });
  });

  it.each([['--output-dir', 'out'], ['--output-dir=out']])('refuses %s', (...args) => {
    const dist = write(chain('one'));
    const result = run(0, ...args);
    expect(result).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining('--output-dir') });
    expect(read(dist)).toEqual(chain('one'));
  });
});
