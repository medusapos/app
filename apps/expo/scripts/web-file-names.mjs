// `expo export` names a script after its source before the paths of the scripts it loads later are filled in, so two
// exports can share a script name with different content, under a year-long cache header (#2245, ADR 0005). Here each
// script is named after its final bytes, from the scripts that name no other script up to the start file.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const FOLDER = '/_expo/static/js/';
const REFERENCE = /\/_expo\/static\/js\/[^"'`\s\\<>?#,;&]+\.js(?![\w-])/g;
const NAME = /^(.+)-[0-9a-f]{32}\.js$/;

const md5 = text => createHash('md5').update(text, 'latin1').digest('hex');
const isScript = path => path.startsWith(FOLDER) && path.endsWith('.js');
const fileName = path => path.slice(path.lastIndexOf('/') + 1);

/** Every .js, .html and .json file: its path from the export's root, as a page writes it, and its text. */
function readExport(dist) {
  // latin1 keeps every byte as it is, whatever the file holds.
  return new Map(readdirSync(dist, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /\.(js|html|json)$/.test(entry.name))
    .map(entry => join(entry.parentPath, entry.name))
    .map(file => [`/${relative(dist, file).split(sep).join('/')}`, readFileSync(file, 'latin1')]));
}

const missingReferences = files => [...files].flatMap(([path, text]) =>
  [...new Set(text.match(REFERENCE))].filter(name => !files.has(name))
    .map(name => `${path} names ${name}, which is not in the export`));

/** Everything wrong with the script names of an export, one line each; null when it has no script folder. */
export function checkScriptNames(dist) {
  const files = readExport(dist);
  if (!readdirSync(dist, { recursive: true }).includes(join('_expo', 'static', 'js'))) return null;
  const misnamed = [...files].filter(([path, text]) => isScript(path) && !path.endsWith(`-${md5(text)}.js`))
    .map(([path, text]) => `${path} is not named after its content (md5 ${md5(text)})`);
  return [...misnamed, ...missingReferences(files)];
}

/** Renames the scripts of an export and returns [old path, new path] of each. Writes nothing until all checks pass. */
export function renameScripts(dist) {
  const files = readExport(dist);
  const scripts = [...files.keys()].filter(isScript);
  if (!scripts.length) throw new Error(`No script under ${join(dist, FOLDER)}`);
  const unnamed = scripts.find(path => !NAME.test(fileName(path)));
  if (unnamed) throw new Error(`${unnamed}: the name does not end in -<32 hex>.js`);
  const missing = missingReferences(files);
  if (missing.length) throw new Error(missing.join('\n'));

  const renamed = new Map();
  const output = new Map();
  const withFinalNames = (text, open) => text.replace(REFERENCE, path => finalName(path, open));
  function finalName(path, open) {
    if (open.includes(path)) throw new Error(`Scripts name each other in a circle: ${[...open, path].join(' -> ')}`);
    if (!renamed.has(path)) {
      const text = withFinalNames(files.get(path), [...open, path]);
      const name = `${fileName(path).match(NAME)[1]}-${md5(text)}.js`;
      renamed.set(path, path.slice(0, -fileName(path).length) + name);
      output.set(renamed.get(path), text);
    }
    return renamed.get(path);
  }
  for (const path of scripts) finalName(path, []);
  for (const [path, text] of files) {
    if (!isScript(path)) output.set(path, path.endsWith('.js') ? text : withFinalNames(text, []));
  }

  const names = new Set([...output.keys()].map(fileName));
  const gone = scripts.filter(path => !output.has(path));
  for (const [path, text] of output) {
    const old = gone.find(script => text.includes(script) || (!names.has(fileName(script)) && text.includes(fileName(script))));
    if (old) throw new Error(`${path} still names ${old}, which is now ${renamed.get(old)}`);
  }

  for (const [path, text] of output) {
    if (files.get(path) !== text) writeFileSync(join(dist, path), text, 'latin1');
  }
  for (const path of gone) rmSync(join(dist, path));
  return [...renamed].filter(([from, to]) => from !== to);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const check = args[0] === '--check';
  const [dist, ...rest] = check ? args.slice(1) : args;
  if (!dist || dist.startsWith('-') || rest.length) throw new Error('Usage: web-file-names.mjs [--check] <dist>');
  if (check) {
    const problems = checkScriptNames(dist);
    for (const problem of problems ?? []) console.error(`web file names: ${problem}`);
    if (problems?.length) process.exitCode = 1;
    else console.log(problems ? 'web file names ok' : `web file names: no ${FOLDER} folder in ${dist}, nothing to check`);
  } else {
    for (const [from, to] of renameScripts(dist)) console.log(`${from} -> ${fileName(to)}`);
  }
}
