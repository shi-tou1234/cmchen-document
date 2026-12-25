'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const scriptDir = __dirname;
const root = path.join(scriptDir, '..');
const direct = new Set(['test-pen.js', 'test-real-input.js', 'test-lazy-render.js', 'test-textlayer-select.js']);
const core = [
  'test-reading.js', 'test-retrieval.js', 'test-search-queue.js', 'test-research-notes.js',
  'test-pdf-cmap.js', 'test-pdf-ocr.js', 'test-textlayer-select.js',
  'test-reader-rotate-split.js', 'test-native-annos.js', 'test-export-highlight.js',
  'test-backup-restore.js', 'test-bridge-contract.js',
  'test-settings.js', 'test-close-behavior.js',
];

const all = process.argv.includes('--all');
const extended = process.argv.includes('--extended');
const scripts = all
  ? fs.readdirSync(scriptDir).filter((name) => /^test-.*\.js$/.test(name) && name !== 'test-packaged.js')
  : core;
const failures = [];
for (const name of scripts) {
  const file = path.join(scriptDir, name);
  const executable = direct.has(name) ? require('electron') : process.execPath;
  const args = [file];
  if (extended && name === 'test-retrieval.js') args.push('--extended');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  console.log('\n' + name);
  const result = spawnSync(executable, args, { cwd: root, env, stdio: 'inherit', timeout: 360_000 });
  if (result.error) console.error(result.error.message);
  if (result.status !== 0) failures.push(name);
}
console.log('\n' + (scripts.length - failures.length) + '/' + scripts.length + ' suites passed');
if (failures.length) {
  console.error(failures.join('\n'));
  process.exitCode = 1;
}
