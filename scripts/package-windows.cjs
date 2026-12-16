'use strict';

const { basename, dirname, join, resolve } = require('node:path');
const { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');

if (process.argv.length !== 3 || process.argv[2] !== '--v01') {
  throw new Error('This source tree only builds --v01. Older packages, including R6, are preserved.');
}
if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('Package PinTask v0.1 on Windows x64.');
}

const root = resolve(__dirname, '..');
const { main, dependencies, version, productName } = require('../package.json');
const release = join(root, 'release');
const name = 'pintask-v01';
const destination = join(release, 'PinTask-v0.1-win32-x64');

function canReplaceDestination() {
  const entry = lstatSync(destination, { throwIfNoEntry: false });
  if (!entry) return false;
  if (!entry.isDirectory()) {
    throw new Error('Refusing to replace an unrecognized package directory.');
  }
  const existing = JSON.parse(readFileSync(join(destination, 'resources', 'app', 'package.json'), 'utf8'));
  if (existing.name !== name || existing.version !== version || existing.productName !== productName) {
    throw new Error('Refusing to replace an unrecognized package directory.');
  }
  return true;
}

canReplaceDestination();
const electronPath = require('electron');
const runtime = dirname(electronPath);
mkdirSync(release, { recursive: true });
const staging = mkdtempSync(join(release, '.pintask-stage-'));
const previous = join(staging, 'previous');
const payload = join(staging, 'ready');

try {
  cpSync(runtime, payload, { recursive: true });
  renameSync(join(payload, basename(electronPath)), join(payload, 'PinTask.exe'));
  rmSync(join(payload, 'resources', 'default_app.asar'));

  const app = join(payload, 'resources', 'app');
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, 'package.json'), JSON.stringify({
    name, version, productName,
    main, dependencies,
  }, null, 2));
  cpSync(join(root, 'dist'), join(app, 'dist'), { recursive: true });
  cpSync(join(root, 'ui'), join(app, 'ui'), {
    recursive: true, filter: source => !source.endsWith('.tsx') && !source.endsWith('.ts') && !source.endsWith('-preview.html'),
  });
  for (const asset of ['pin-scope-picker.html', 'pin-scope-preview.css', 'pin-scope-preview.js']) {
    if (!existsSync(join(app, 'ui', asset))) throw new Error(`Missing runtime scope picker asset: ${asset}`);
  }
  for (const dependency of ['koffi', join('@koromix', `koffi-win32-${process.arch}`)]) {
    const source = join(root, 'node_modules', dependency);
    if (!existsSync(source)) throw new Error(`Missing native pin display dependency: ${dependency}`);
    cpSync(source, join(app, 'node_modules', dependency), { recursive: true });
  }

  if (canReplaceDestination()) renameSync(destination, previous);
  try {
    renameSync(payload, destination);
  } catch (error) {
    if (existsSync(previous)) renameSync(previous, destination);
    throw error;
  }
  console.log(join(destination, 'PinTask.exe'));
} finally {
  // Keep the previous build if swapping failed and it could not be restored.
  if (existsSync(previous) && !existsSync(destination)) {
    console.error(`Previous build preserved at ${previous}`);
  } else {
    rmSync(staging, { recursive: true, force: true });
  }
}
