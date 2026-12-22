#!/usr/bin/env node
// scripts/install-git-hooks.mjs
//
// One-shot setup so every contributor shares the same git hooks. Points git at
// the version-controlled .githooks directory and marks the hook executable
// (needed on POSIX; harmless on Windows). Safe to run repeatedly.
//
//   node scripts/install-git-hooks.mjs
//
// Add to onboarding / a "postinstall" step if desired.
//
// What the pre-push hook does once installed: it judges the TIP TREE of each ref you
// push, once, against the remote sha it replaces — not every commit in the range. It
// must finish in under three minutes and reports each step's result. Per-commit
// judging was removed on 2026-09-05 after #7184, where a 15-commit push meant 15
// scratch checkouts and ~45 minutes; master moved three times in that window and the
// push was rejected non-fast-forward, so each retry judged a longer range. Because
// only the tip is judged, a fix committed on top of a bad earlier commit is enough.

import { spawnSync } from '../src/managed-child-process.js';
import { chmodSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
// Every hook in .githooks/ — core.hooksPath activates the whole directory, so a
// hook added here must also be made executable or POSIX clones silently skip it.
const hookPaths = ['pre-commit', 'pre-push'].map((name) => join(repoRoot, '.githooks', name));

function run(args) {
  return spawnSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    ...(process.platform === 'win32' && { windowsHide: true }),
  });
}

// Confirm we're inside a git repo before touching config.
const inside = run(['rev-parse', '--is-inside-work-tree']);
if (inside.status !== 0 || (inside.stdout || '').trim() !== 'true') {
  console.error('[install-git-hooks] Not a git repository — skipping. (Run inside the Orbit repo.)');
  process.exit(0); // graceful: never block install just because git is absent
}

const res = run(['config', 'core.hooksPath', '.githooks']);
if (res.status !== 0) {
  console.error(
    '[install-git-hooks] Failed to set core.hooksPath: ' +
      ((res.stderr || '').trim() || `git exited ${res.status}`)
  );
  console.error('[install-git-hooks] You can set it manually: git config core.hooksPath .githooks');
  process.exit(1);
}

// Make the hook executable for POSIX shells. chmod is a no-op effect on Windows
// but must not throw the install.
for (const hookPath of hookPaths) {
  try {
    if (existsSync(hookPath)) chmodSync(hookPath, 0o755);
  } catch {
    /* non-fatal on filesystems without POSIX perms */
  }
}

const verify = run(['config', '--get', 'core.hooksPath']);
console.error(
  '[install-git-hooks] core.hooksPath = ' + ((verify.stdout || '').trim() || '(unset)')
);
console.error('[install-git-hooks] Repository guards installed (canonical-branch, parse, scope, duplicate-function, and performance hot-path checks).');
