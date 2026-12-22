#!/usr/bin/env node
// Run every lint, report every failure.
//
// This was an `&&` chain, which stops at the first non-zero exit. One long-standing
// red step therefore hid every check behind it: no-direct-git-spawn has been failing
// on unmigrated debt, so lint:windows-cmd-launches and lint:test-portable-roots never
// ran under `npm run lint` at all, and nobody could tell — the chain's output looked
// like a single honest failure rather than one failure plus two skipped checks.
//
// A node wrapper rather than `;` or `|| true` in the script, for the same reason
// lint-report.mjs is one: the shell forms are not portable to the Windows dev
// machines this repo is developed on.
import { spawnSync } from '../src/managed-child-process.js';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

const LINTS = [
  { name: 'eslint-report', script: 'lint-report.mjs' },
  { name: 'no-direct-git-spawn', script: 'lint-no-direct-git-spawn.mjs' },
  { name: 'managed-child-process', script: 'lint-managed-child-process.mjs' },
  { name: 'windows-cmd-launches', script: 'lint-windows-cmd-launches.mjs' },
  { name: 'test-portable-roots', script: 'lint-test-portable-roots.mjs' },
];

const forwarded = process.argv.slice(2);
const failed = [];

for (const lint of LINTS) {
  console.log(`\n─── ${lint.name} ${'─'.repeat(Math.max(0, 60 - lint.name.length))}`);
  const result = spawnSync(process.execPath, [join(repoRoot, 'scripts', lint.script), ...forwarded], {
    cwd: repoRoot,
    stdio: 'inherit',
    windowsHide: process.platform === 'win32',
  });
  // A signal death reports status null; treat anything that is not a clean 0 as failure
  // rather than letting `null !== 0` quietly read as success.
  if (result.status !== 0) failed.push({ name: lint.name, status: result.status, signal: result.signal });
}

console.log(`\n${'═'.repeat(64)}`);
if (failed.length === 0) {
  console.log(`lint: all ${LINTS.length} checks passed.`);
  process.exit(0);
}

console.error(`lint: ${failed.length} of ${LINTS.length} check(s) failed:`);
for (const entry of failed) {
  console.error(`  - ${entry.name}${entry.signal ? ` (killed by ${entry.signal})` : ` (exit ${entry.status})`}`);
}
console.error(`${LINTS.length - failed.length} passed. Every check ran; none were skipped.`);
process.exit(1);
