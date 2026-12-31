// The web export (`build:web`, which runs this through pnpm, so `expo` is on PATH), then the scripts' final names.
import { spawnSync } from 'node:child_process';
import { renameScripts } from './web-file-names.mjs';

const args = process.argv.slice(2);
if (args.some(arg => /^--output-dir(=|$)/.test(arg))) {
  console.error('build:web takes no --output-dir: it renames the scripts in dist.');
  process.exit(1);
}
const { error, status } = spawnSync('expo', ['export', '--platform', 'web', ...args], { stdio: 'inherit' });
if (error) throw error;
if (status !== 0) process.exit(status ?? 1);
console.log(`Named ${renameScripts('dist').length} scripts after their final content.`);
