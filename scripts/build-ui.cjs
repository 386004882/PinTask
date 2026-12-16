'use strict';

const { buildSync } = require('esbuild');
const { resolve } = require('node:path');
const { copyFileSync } = require('node:fs');

const root = resolve(__dirname, '..');
buildSync({
  entryPoints: [resolve(root, 'ui', 'inbox.tsx')],
  outfile: resolve(root, 'ui', 'inbox.js'),
  bundle: true,
  platform: 'browser',
  format: 'iife',
  tsconfig: resolve(root, 'tsconfig.renderer.json'),
  jsx: 'automatic',
  target: 'chrome150',
  minify: true,
  legalComments: 'linked',
  define: { 'process.env.NODE_ENV': '"production"' },
});
for (const dependency of ['react', 'react-dom', 'scheduler']) {
  copyFileSync(resolve(root, 'node_modules', dependency, 'LICENSE'),
    resolve(root, 'ui', `${dependency}-LICENSE.txt`));
}
