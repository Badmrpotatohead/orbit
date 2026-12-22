#!/usr/bin/env node
// Verify the canonical dependency tree matches package.json.
//
// WHY THIS EXISTS
// On 2026-09-05 a bare `npm install --no-save --ignore-scripts` ran with its cwd
// set to this repo root. npm reconciled the tree and retired 17 of 40 production
// dependencies (everything alphabetically from @electron/rebuild through dotenv).
// Orbit kept serving for roughly an hour on already-loaded modules, then died,
// and the cause was invisible until someone read npm's own logs. It was the third
// occurrence in two days.
//
// A `preinstall` guard in package.json cannot catch this: the offending command
// passes --ignore-scripts, which skips it. So the tree has to be CHECKED rather
// than protected.
//
// Usage:
//   node scripts/check-dependency-integrity.mjs            # human output, exit 1 if broken
//   node scripts/check-dependency-integrity.mjs --json     # machine output
//   node scripts/check-dependency-integrity.mjs --dev      # also check devDependencies
//   node scripts/check-dependency-integrity.mjs --quiet    # only speak up on failure
//
// Zero dependencies on purpose — it has to run correctly in exactly the situation
// where the dependency tree is broken.

import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const flags = new Set(process.argv.slice(2));
const asJson = flags.has('--json');
const includeDev = flags.has('--dev');
const quiet = flags.has('--quiet');

function readPackageJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

const pkg = readPackageJson(join(repoRoot, 'package.json'));
if (!pkg) {
  console.error('dependency integrity: cannot read package.json — wrong directory?');
  process.exit(2);
}

const declared = { ...(pkg.dependencies || {}) };
if (includeDev) Object.assign(declared, pkg.devDependencies || {});

const nodeModules = join(repoRoot, 'node_modules');
const treeExists = existsSync(nodeModules);

const missing = [];
const hollow = [];

for (const name of Object.keys(declared)) {
  // Scoped names are real nested directories: @scope/name -> node_modules/@scope/name
  const dir = join(nodeModules, ...name.split('/'));
  if (!existsSync(dir)) { missing.push(name); continue; }
  let isDir = false;
  try { isDir = statSync(dir).isDirectory(); } catch { /* treated as missing below */ }
  if (!isDir) { missing.push(name); continue; }
  // Present but empty, or lacking its own manifest, is a half-retired package —
  // npm marks entries "retired" before deleting, so an interrupted run leaves these.
  if (!existsSync(join(dir, 'package.json'))) {
    let entries = [];
    try { entries = readdirSync(dir); } catch { /* ignore */ }
    hollow.push({ name, entries: entries.length });
  }
}

const total = Object.keys(declared).length;
const healthy = missing.length === 0 && hollow.length === 0 && treeExists;

const report = {
  ok: healthy,
  repoRoot,
  nodeModulesPresent: treeExists,
  declared: total,
  present: total - missing.length,
  missing,
  hollow,
  checkedDevDependencies: includeDev,
  checkedAt: new Date().toISOString(),
};

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(healthy ? 0 : 1);
}

if (healthy) {
  if (!quiet) console.log(`dependency integrity OK — ${total}/${total} declared packages present`);
  process.exit(0);
}

console.error('');
console.error('  DEPENDENCY TREE IS INCOMPLETE');
console.error(`  ${repoRoot}`);
console.error('');
if (!treeExists) {
  console.error('  node_modules does not exist at all.');
} else {
  console.error(`  ${missing.length} of ${total} declared packages are missing:`);
  for (const name of missing) console.error(`    - ${name}`);
  if (hollow.length) {
    console.error('');
    console.error(`  ${hollow.length} present but hollow (no package.json — a half-finished install):`);
    for (const h of hollow) console.error(`    - ${h.name} (${h.entries} entries)`);
  }
}
console.error('');
console.error('  Orbit will not boot without these. Close Orbit completely, then:');
console.error('');
console.error(`      cd "${repoRoot}" && npm ci`);
console.error('');
console.error('  Do NOT run this while Orbit is open — it holds locks on the native');
console.error('  modules and the install will half-fail the same way.');
console.error('');
console.error('  To find what damaged the tree, check npm\'s own logs for a run whose');
console.error('  cwd is this repo root:');
console.error('');
console.error('      node scripts/watch-npm-installs.mjs --scan');
console.error('');
process.exit(1);
