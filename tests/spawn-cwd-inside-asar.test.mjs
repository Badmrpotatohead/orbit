// A packaged build could not provision worktree pool slots. The dependency
// fingerprint helper and the canonical dependency guard both spawned the app's
// own binary with a working directory that lives inside resources/app.asar —
// the guard used the project root, the helper used its own module directory.
//
// Electron reads that archive through a patched fs, so those paths stat as
// directories and every existence check passed. The operating system cannot
// chdir into an archive, so spawnSync returned ENOENT against a binary that was
// plainly on disk. The guard then reported "the fingerprint runtime binary is
// not spawnable" with an empty missing-package list, and slot assignment fell
// back to a full per-worktree install, which timed out worktree preparation at
// 180 s and leaked the half-built worktree's slot.
//
// The observed failure (2026-09-07, packaged 2.163.30): fifteen ENOENT spawns
// across three projects in twenty-five minutes, five provisioning timeouts,
// twenty-four failed cleanups, five ownerless slots.
//
// Nothing here spawns a real process. Every spawn is injected so the assertion
// is on the cwd that production would have handed the operating system.
import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve, sep } from 'node:path';

import { isArchivePath, spawnableDirectory } from '../src/spawnable-directory.js';
import { assertCanonicalDependencyRuntime } from '../src/canonical-dependency-integrity.js';
import { dependencyTreeFingerprint } from '../src/worktree-run-isolation.js';

const ASAR_ROOT = resolve('C:/Users/x/AppData/Local/Programs/code-orbit/App/resources/app.asar');
const REAL_DIR = dirname(process.execPath);

test('an app.asar segment is an archive path; app.asar.unpacked is not', () => {
  assert.equal(isArchivePath(ASAR_ROOT), true);
  assert.equal(isArchivePath(`${ASAR_ROOT}${sep}src`), true);
  assert.equal(isArchivePath(`${ASAR_ROOT}.unpacked${sep}src`), false);
  assert.equal(isArchivePath(REAL_DIR), false);
});

test('spawnableDirectory skips archive candidates and returns a real directory', () => {
  assert.equal(spawnableDirectory(ASAR_ROOT, REAL_DIR), REAL_DIR);
  // With no usable candidate at all it still answers a directory that exists.
  const answer = spawnableDirectory(ASAR_ROOT);
  assert.equal(isArchivePath(answer), false);
  assert.equal(answer, REAL_DIR);
});

test('the dependency guard never spawns with a cwd inside the archive', () => {
  let observedCwd = null;
  const result = assertCanonicalDependencyRuntime({
    projectRoot: ASAR_ROOT,
    runtimeSpawnImpl: (_exe, _args, options) => {
      observedCwd = options.cwd;
      return { status: 0 };
    },
  });
  assert.equal(result.healthy, true);
  assert.equal(isArchivePath(observedCwd), false, `guard spawned inside the archive: ${observedCwd}`);
});

test('the fingerprint helper never spawns with a cwd inside the archive', () => {
  let observedCwd = null;
  try {
    dependencyTreeFingerprint('C:/some/worktree', {
      platform: 'win32',
      spawnImpl: (_exe, _args, options) => {
        observedCwd = options.cwd;
        return { status: 1, stdout: '', stderr: 'stopped by the test' };
      },
    });
  } catch { /* the helper is expected to reject the fake non-zero result */ }
  assert.notEqual(observedCwd, null, 'the helper never spawned');
  assert.equal(isArchivePath(observedCwd), false, `helper spawned inside the archive: ${observedCwd}`);
});
