#!/usr/bin/env node
// scripts/dependency-tree-preflight.mjs
//
// One fail-fast answer to "does this checkout have the dependency tree?", shared
// by the pre-push hook, run-pre-push-at-refs.mjs and the Electron test runners.
//
// Why (#8015): Claude Code desktop creates worktrees under .claude/worktrees/<name>
// with a plain `git worktree add`, so they have no node_modules — unlike Orbit's
// own session and run worktrees, which get the hardlink dependency mirror. On
// 2026-10-05 a push from one of them printed "dependency tree is missing", then
// marked six gates FAILED and advised regenerating baselines; the identical
// commit passed every gate from the canonical checkout. The test runner died
// with a bare ENOENT on node_modules/electron/path.txt. Neither said what was
// actually wrong or what to do. Decision record:
// context/worktree-dependencies-8015.md.
//
// This file must import nothing outside node: builtins and src/managed-child-process.js;
// it runs precisely when node_modules is absent.
import { execFileSync } from '../src/managed-child-process.js';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DECISION_RECORD = 'context/worktree-dependencies-8015.md';

function isDirectory(target) {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

// Lists what is missing; an empty list means the checkout is usable.
// `electron` also requires the binary the test runner spawns.
export function inspectDependencyTree(repoRoot = DEFAULT_REPO_ROOT, { electron = false } = {}) {
  const nodeModules = path.join(repoRoot, 'node_modules');
  if (!isDirectory(nodeModules)) return [nodeModules];
  if (!electron) return [];
  const electronDir = path.join(nodeModules, 'electron');
  const pathFile = path.join(electronDir, 'path.txt');
  if (!existsSync(pathFile)) return [pathFile];
  const binary = path.join(electronDir, 'dist', readFileSync(pathFile, 'utf8').trim());
  return existsSync(binary) ? [] : [binary];
}

function gitOutput(repoRoot, args) {
  try {
    return String(execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: process.platform === 'win32',
    })).trim() || null;
  } catch {
    return null;
  }
}

// The checkout that owns the shared .git directory, when it is a different
// checkout from this one and actually has the dependency tree.
export function canonicalCheckoutWithDependencies(repoRoot = DEFAULT_REPO_ROOT) {
  const commonDir = gitOutput(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!commonDir || path.basename(commonDir) !== '.git') return null;
  const canonical = path.dirname(path.resolve(commonDir));
  const here = path.resolve(repoRoot);
  const same = process.platform === 'win32'
    ? canonical.toLowerCase() === here.toLowerCase()
    : canonical === here;
  if (same || !isDirectory(path.join(canonical, 'node_modules'))) return null;
  return canonical;
}

const PURPOSES = {
  'pre-push': {
    headline: 'Push blocked: dependencies missing. No gate ran, so nothing failed and there is no baseline to regenerate.',
    blocked: 'The pre-push gates run the CI fast checks, which need the dependency tree.',
  },
  test: {
    headline: 'Tests not run: dependencies missing.',
    blocked: 'The test runner launches the Electron binary from node_modules.',
  },
};

export function dependencyTreeMissingMessage({
  purpose = 'test',
  repoRoot = DEFAULT_REPO_ROOT,
  missing = [],
  canonicalRoot = canonicalCheckoutWithDependencies(repoRoot),
  remote = null,
} = {}) {
  const { headline, blocked } = PURPOSES[purpose] || PURPOSES.test;
  const branch = gitOutput(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const lines = [
    '',
    `[dependencies] ${headline}`,
    `  The dependency tree is missing in this checkout: ${repoRoot}`,
    ...missing.map((item) => `    missing: ${item}`),
    `  ${blocked}`,
    '  Checkouts made with a plain `git worktree add` (Claude Code desktop creates',
    '  .claude/worktrees/<name> this way) have no node_modules. Orbit session worktrees',
    '  get the hardlink dependency mirror; these do not.',
    '',
    '  Supported remedies:',
  ];
  if (purpose === 'pre-push') {
    const target = canonicalRoot || '<canonical checkout>';
    const ref = branch || '<branch>';
    lines.push(
      '    - Push the same branch from the checkout that has the dependency tree. Every',
      '      worktree shares the same branches, so nothing needs to be checked out there:',
      `        git -C "${target}" push ${remote || 'origin'} ${ref}`,
      '    - Or do the work in an Orbit session worktree (orbit_start_worktree_session),',
      '      which comes with the dependency mirror.',
    );
  } else {
    lines.push(
      '    - Run the tests in an Orbit session worktree (orbit_start_worktree_session),',
      '      which comes with the dependency mirror.',
      '    - Or commit, push from the checkout that has the dependency tree, and let CI run them:',
      `        git -C "${canonicalRoot || '<canonical checkout>'}" push ${remote || 'origin'} ${branch || '<branch>'}`,
    );
  }
  lines.push(
    '',
    '  Do NOT run npm install / npm ci / npm update in a worktree: a linked worktree',
    '  shares files with the canonical dependency tree, and an install can corrupt it.',
    `  Decision record: ${DECISION_RECORD}`,
    '',
  );
  return lines.join('\n');
}

// Returns true when usable; otherwise prints the block to stderr and returns false.
export function checkDependencyTree({ purpose = 'test', repoRoot = DEFAULT_REPO_ROOT, electron = false, remote = null, log = console.error } = {}) {
  const missing = inspectDependencyTree(repoRoot, { electron });
  if (!missing.length) return true;
  log(dependencyTreeMissingMessage({ purpose, repoRoot, missing, remote }));
  return false;
}

function argumentValue(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] || null : null;
}

// CLI, for the shell hook:
//   node scripts/dependency-tree-preflight.mjs --purpose pre-push [--remote origin] [--electron]
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const ok = checkDependencyTree({
    purpose: argumentValue(argv, '--purpose') || 'test',
    electron: argv.includes('--electron'),
    remote: argumentValue(argv, '--remote'),
  });
  process.exitCode = ok ? 0 : 1;
}
