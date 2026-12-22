#!/usr/bin/env node
// Runs the Tailwind build (`npm run build:css`) ONLY when an input is newer than the
// generated output. `prestart` previously ran build:css unconditionally (~9s of Tailwind
// minify) on every `npm start`, even when nothing affecting the CSS had changed. This guard
// compares the generated file's mtime against everything the build depends on — the input
// CSS, both tailwind config files, and the configured content sources (src/dashboard.html,
// src/*.js, src/*.html, src/modules/**/*.js) — and skips the rebuild when the output is newest.
// On any uncertainty (missing output, stat error) it errs toward rebuilding.

import { statSync, readdirSync, utimesSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from '../src/managed-child-process.js';
import { npmCliPath } from './npm-cli-path.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url))); // scripts/ -> project root
const src = join(root, 'src');
const output = join(src, 'dashboard.generated.css');

function mtime(p) {
  try { return statSync(p).mtimeMs || 0; } catch { return 0; }
}

// Newest mtime among direct files (non-recursive) in `dir` matching one of `exts`.
function newestTopLevel(dir, exts) {
  let newest = 0;
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isFile() && exts.some(x => e.name.endsWith(x))) newest = Math.max(newest, mtime(join(dir, e.name)));
    }
  } catch { /* dir missing — ignore */ }
  return newest;
}

// Newest mtime among files matching `exts` anywhere under `dir` (recursive).
function newestRecursive(dir, exts) {
  let newest = 0;
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) newest = Math.max(newest, newestRecursive(full, exts));
      else if (exts.some(x => e.name.endsWith(x))) newest = Math.max(newest, mtime(full));
    }
  } catch { /* dir missing — ignore */ }
  return newest;
}

function runBuild(reason) {
  console.log(`[build:css] ${reason} — running Tailwind build`);
  const res = spawnSync(process.execPath, [npmCliPath(), 'run', 'build:css'], {
    cwd: root,
    stdio: 'inherit',
  });
  // Tailwind does NOT rewrite the output when the generated CSS is byte-identical, leaving its
  // mtime older than the inputs — which would make this guard rebuild on every launch forever.
  // Stamp the output's mtime to "now" on a successful build so the next run can skip correctly.
  if (res.status === 0) {
    try { const now = new Date(); utimesSync(output, now, now); } catch { /* best-effort */ }
  }
  process.exit(res.status == null ? 1 : res.status);
}

const outMtime = mtime(output);
if (!outMtime) runBuild('generated CSS missing');

const newestInput = Math.max(
  mtime(join(src, 'dashboard.tailwind.css')),
  mtime(join(root, 'tailwind.config.js')),
  mtime(join(root, 'tailwind.config.cjs')),
  newestTopLevel(src, ['.js', '.html']),          // content: ./src/*.js, ./src/*.html (incl. dashboard.html)
  newestRecursive(join(src, 'modules'), ['.js']), // content: ./src/modules/**/*.js
);

if (newestInput > outMtime) {
  runBuild('CSS inputs changed since last build');
} else {
  console.log('[build:css] generated CSS is up to date — skipping Tailwind rebuild');
}
