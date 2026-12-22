// tests/canary-ephemeral-worktree-6509.test.mjs
// The permission canary must not draw from the dependency pool.
//
// Measured 2026-08-17: the canary queried worktree_dependency_pool for a slot in
// state='available' AND owner_queue_row_id IS NULL. A `dependencyMode: 'none'`
// project has zero slots, so worldgen #53 (q10709) could never launch on grok,
// and under load the canary lost slot races against real runs. Canaries do not
// count against the slot limit: each probe gets its own throwaway directory.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  preflightNativeHarnessBeforeSlot,
  preflightNativeHarnessBeforeSlotAsync,
} from '../src/runner-permission-preflight.js';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

const FULL_ACCESS = { settings: { agentHarnesses: { codewhale: { permissionPosture: 'full-access' } } } };

function scratch(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function stubCodewhale(dir) {
  const executable = join(dir, 'codewhale.exe');
  writeFileSync(executable, 'stub');
  return executable;
}

function baseOptions(dir, overrides = {}) {
  return {
    runner: 'codewhale',
    config: FULL_ACCESS,
    model: 'deepseek-v4-pro',
    env: { DEEPSEEK_API_KEY: 'test' },
    codewhaleBinary: stubCodewhale(dir),
    explicitAuthAvailable: true,
    versionSpawnSync: () => ({ status: 0, stdout: 'codewhale 0.9.7' }),
    ...overrides,
  };
}

const PASS = { ok: true, status: 'passed', writesAvailable: true, shellAvailable: true };

test('canary provisions its own worktree for a dependencyMode:none project (no pool slot required)', () => {
  const dir = scratch('orbit-canary-none-');
  const canaryRoot = scratch('orbit-canary-root-');
  try {
    let observedCwd = null;
    // No canaryWorktree is supplied and no dependency pool exists — exactly the
    // worldgen shape that previously produced "No isolated worktree is
    // available for the permission canary."
    const result = preflightNativeHarnessBeforeSlot(baseOptions(dir, {
      canaryRootDir: canaryRoot,
      runCanary: ({ cwd }) => { observedCwd = cwd; return PASS; },
    }));
    assert.equal(result.ok, true, result.reason || 'preflight must pass without pool inventory');
    assert.ok(observedCwd, 'the canary must have been given a cwd');
    assert.equal(resolve(observedCwd).startsWith(resolve(canaryRoot)), true,
      `canary cwd ${observedCwd} must live under the ephemeral root`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(canaryRoot, { recursive: true, force: true });
  }
});

test('canary never targets the canonical checkout', () => {
  const dir = scratch('orbit-canary-canonical-');
  const canaryRoot = scratch('orbit-canary-root-');
  try {
    let observedCwd = null;
    preflightNativeHarnessBeforeSlot(baseOptions(dir, {
      projectSlug: 'orbit',
      canaryRootDir: canaryRoot,
      runCanary: ({ cwd }) => { observedCwd = cwd; return PASS; },
    }));
    const cwd = resolve(observedCwd);
    assert.notEqual(cwd, resolve(repoRoot));
    assert.equal(cwd.startsWith(resolve(repoRoot)), false,
      'the canary must never run inside the canonical checkout');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(canaryRoot, { recursive: true, force: true });
  }
});

test('canary consumes no dependency-pool inventory', () => {
  // Structural guard: the launch path no longer reads worktree_dependency_pool
  // to place the canary, and the preflight module has no database access at all.
  const spawnSource = readFileSync(join(repoRoot, 'src', 'spawn', 'spawn-claude-code.js'), 'utf8');
  assert.equal(spawnSource.includes('_preflightCanaryWorktree'), false,
    'the canary pool lookup must be gone from the launch path');
  const preflightSource = readFileSync(join(repoRoot, 'src', 'runner-permission-preflight.js'), 'utf8');
  assert.equal(/worktree_dependency_pool/.test(preflightSource), false);
  assert.equal(/getDb|DatabaseSync|prepare\(/.test(preflightSource), false,
    'the canary preflight must not be able to claim pool inventory');
});

test('the ephemeral canary worktree is removed after a passing probe', () => {
  const dir = scratch('orbit-canary-cleanup-pass-');
  const canaryRoot = scratch('orbit-canary-root-');
  try {
    let observedCwd = null;
    const result = preflightNativeHarnessBeforeSlot(baseOptions(dir, {
      canaryRootDir: canaryRoot,
      runCanary: ({ cwd }) => { observedCwd = cwd; return PASS; },
    }));
    assert.equal(result.ok, true);
    assert.equal(existsSync(observedCwd), false, 'the probe directory must be gone');
    assert.deepEqual(readdirSync(canaryRoot), [], 'no probe residue may remain');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(canaryRoot, { recursive: true, force: true });
  }
});

test('the ephemeral canary worktree is removed after a failing probe and after a throw', async () => {
  const dir = scratch('orbit-canary-cleanup-fail-');
  const canaryRoot = scratch('orbit-canary-root-');
  try {
    const failed = await preflightNativeHarnessBeforeSlotAsync(baseOptions(dir, {
      canaryRootDir: canaryRoot,
      runCanaryAsync: async () => ({ ok: false, status: 'failed', reason: 'denied', writesAvailable: false, shellAvailable: false }),
    }));
    assert.equal(failed.ok, false);
    assert.deepEqual(readdirSync(canaryRoot), [], 'a failed probe must leave nothing behind');

    await assert.rejects(preflightNativeHarnessBeforeSlotAsync(baseOptions(dir, {
      canaryRootDir: canaryRoot,
      runCanaryAsync: async () => { throw new Error('canary exploded'); },
    })), /canary exploded/);
    assert.deepEqual(readdirSync(canaryRoot), [], 'a thrown probe must leave nothing behind');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(canaryRoot, { recursive: true, force: true });
  }
});

test('canary cleanup does not follow a node_modules junction (no git worktree remove)', () => {
  const dir = scratch('orbit-canary-junction-');
  const canaryRoot = scratch('orbit-canary-root-');
  const canonicalModules = join(dir, 'canonical-node-modules');
  mkdirSync(canonicalModules, { recursive: true });
  const sentinel = join(canonicalModules, 'sentinel.txt');
  writeFileSync(sentinel, 'canonical dependency payload');
  try {
    let observedCwd = null;
    preflightNativeHarnessBeforeSlot(baseOptions(dir, {
      canaryRootDir: canaryRoot,
      runCanary: ({ cwd }) => {
        observedCwd = cwd;
        // Reproduce the landmine: a node_modules junction pointing at the
        // canonical dependency tree. `git worktree remove` is the one removal
        // that traverses this; a recursive delete unlinks the junction only.
        symlinkSync(canonicalModules, join(cwd, 'node_modules'),
          process.platform === 'win32' ? 'junction' : 'dir');
        return PASS;
      },
    }));
    assert.ok(observedCwd);
    assert.equal(existsSync(observedCwd), false, 'the probe directory must be gone');
    assert.equal(existsSync(sentinel), true,
      'the junction target must survive canary cleanup');
    assert.equal(readFileSync(sentinel, 'utf8'), 'canonical dependency payload');

    // And the preflight module contains no git worktree removal at all.
    const preflightSource = readFileSync(join(repoRoot, 'src', 'runner-permission-preflight.js'), 'utf8');
    assert.equal(/['"]worktree['"]\s*,\s*['"]remove['"]/.test(preflightSource), false,
      'the canary must never call git worktree remove');
    assert.equal(/node:child_process/.test(preflightSource), false,
      'the canary preflight must not be able to spawn git at all');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(canaryRoot, { recursive: true, force: true });
  }
});
