/**
 * Builds sdk/src/f.ts → sdk/dist/f.js (deployed to js.pvuv.ai).
 *
 * dist/ is gitignored build output; run `npm run build:sdk` before deploying.
 * Target: small, fast, ES2019-compatible IIFE — no dependencies.
 */

import { build } from 'esbuild';
import { copyFileSync, mkdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const outFile = path.join(here, 'dist/f.js');
const consolePublicDir = path.join(repoRoot, 'workers/console/public');
const consoleFjs = path.join(consolePublicDir, 'f.js');

await build({
  entryPoints: [path.join(here, 'src/f.ts')],
  outfile: outFile,
  bundle: true,
  minify: true,
  format: 'iife',
  target: 'es2020',
  legalComments: 'none',
});

mkdirSync(consolePublicDir, { recursive: true });
copyFileSync(outFile, consoleFjs);

const size = statSync(consoleFjs).size;
console.log(`built sdk/dist/f.js and synced workers/console/public/f.js (${size} bytes)`);
