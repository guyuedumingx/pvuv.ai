/**
 * Builds sdk/src/f.ts → sdk/dist/f.js AND copies it into
 * workers/console/public/f.js so `deploy:console` always ships a fresh `/f.js`.
 *
 * Both outputs are gitignored build artifacts; run `npm run build:sdk` before
 * deploying (`npm run deploy:console` invokes it automatically).
 * Target: small, fast, ES2020-compatible IIFE — no dependencies.
 */

import { build } from 'esbuild';
import { copyFileSync, mkdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const distFile = path.join(here, 'dist/f.js');
const consolePublicFile = path.join(root, 'workers/console/public/f.js');

await build({
  entryPoints: [path.join(here, 'src/f.ts')],
  outfile: distFile,
  bundle: true,
  minify: true,
  format: 'iife',
  target: 'es2020',
  legalComments: 'none',
});

const distSize = statSync(distFile).size;
if (distSize <= 0) {
  throw new Error(`sdk/build.mjs: built ${distFile} is empty`);
}

mkdirSync(path.dirname(consolePublicFile), { recursive: true });
copyFileSync(distFile, consolePublicFile);

const copiedSize = statSync(consolePublicFile).size;
if (copiedSize !== distSize) {
  throw new Error(`sdk/build.mjs: copied ${consolePublicFile} size mismatch (${copiedSize} !== ${distSize})`);
}

console.log(`built sdk/dist/f.js (${distSize} B) -> workers/console/public/f.js`);
