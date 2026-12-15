#!/usr/bin/env node
/**
 * Blocking pre-deploy & post-build integrity check for pvuv-console assets.
 *
 * Ensures `workers/console/public/f.js` (which is gitignored to avoid stale
 * checked-in builds) exists, is non-trivial (> 5 KB), and is byte-for-byte
 * identical (SHA-256) to `sdk/dist/f.js`, plus verifies critical console
 * static files exist. Exits non-zero on any failure to block broken deploys.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const MIN_FJS_BYTES = 5 * 1024;
const REQUIRED_CONSOLE_FILES = [
  'site.html',
  'sites.html',
  'town-core.js',
  'i18n.js',
];

function parseRootArg(argv) {
  const idx = argv.indexOf('--root');
  if (idx >= 0 && argv[idx + 1]) return path.resolve(argv[idx + 1]);
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function fail(msg) {
  console.error(`verify-console-assets: FAIL — ${msg}`);
  console.error('  Run `npm run build:sdk` to rebuild sdk/dist/f.js and sync workers/console/public/f.js.');
  process.exit(1);
}

const repoRoot = parseRootArg(process.argv.slice(2));
const sdkFjs = path.join(repoRoot, 'sdk/dist/f.js');
const consolePublicDir = path.join(repoRoot, 'workers/console/public');
const consoleFjs = path.join(consolePublicDir, 'f.js');

if (!existsSync(sdkFjs) || !statSync(sdkFjs).isFile()) {
  fail(`missing built SDK file: ${sdkFjs}`);
}
if (!existsSync(consoleFjs) || !statSync(consoleFjs).isFile()) {
  fail(`missing console loader asset: ${consoleFjs}`);
}

const sdkBuf = readFileSync(sdkFjs);
const pubBuf = readFileSync(consoleFjs);

if (sdkBuf.length <= MIN_FJS_BYTES) {
  fail(`sdk/dist/f.js is unexpectedly small (${sdkBuf.length} bytes <= ${MIN_FJS_BYTES} bytes)`);
}
if (pubBuf.length <= MIN_FJS_BYTES) {
  fail(`workers/console/public/f.js is unexpectedly small (${pubBuf.length} bytes <= ${MIN_FJS_BYTES} bytes)`);
}

const sdkHash = sha256(sdkBuf);
const pubHash = sha256(pubBuf);
if (sdkHash !== pubHash) {
  fail(
    `SHA-256 mismatch between sdk/dist/f.js (${sdkHash.slice(0, 12)}, ${sdkBuf.length}B) `
    + `and workers/console/public/f.js (${pubHash.slice(0, 12)}, ${pubBuf.length}B)`,
  );
}

for (const rel of REQUIRED_CONSOLE_FILES) {
  const full = path.join(consolePublicDir, rel);
  if (!existsSync(full) || !statSync(full).isFile() || statSync(full).size === 0) {
    fail(`missing or empty required console asset: ${full}`);
  }
}

console.log(
  `verify-console-assets: OK — workers/console/public/f.js matches sdk/dist/f.js `
  + `(${pubBuf.length} bytes, sha256=${pubHash.slice(0, 16)}…)`,
);
