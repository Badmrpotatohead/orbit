import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { withoutAsar } from '../src/no-asar-fs.js';
import { computeDependencyTreeFingerprint } from '../src/worktree-dependency-fingerprint.js';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function makeWorktree() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-asar-fs-'));
  const releaseDir = join(root, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'Resources');
  mkdirSync(releaseDir, { recursive: true });
  // A plain FILE whose name ends in .asar — the shape Electron's fs wrapper
  // reinterprets as a directory.
  writeFileSync(join(releaseDir, 'default_app.asar'), 'not a real archive', 'utf8');
  return root;
}

test('withoutAsar sets the opt-out for the callback and restores the prior value', () => {
  const before = process.noAsar;
  let observed = null;

  const returned = withoutAsar(() => {
    observed = process.noAsar;
    return 'result';
  });

  assert.equal(observed, true, 'the callback must run with asar virtualization off');
  assert.equal(returned, 'result');
  assert.equal(process.noAsar, before, 'the flag must not leak past the callback');
});

test('withoutAsar restores the prior value even when the callback throws', () => {
  const before = process.noAsar;

  assert.throws(() => withoutAsar(() => { throw new Error('boom'); }), /boom/);
  assert.equal(process.noAsar, before);
});

// The defect: under Electron a `.asar` file is virtualized into a directory
// whose synthesized entries carry a per-process mtime. Hashing orbit's own
// node_modules therefore produced a different digest in every process, so the
// fingerprint the pool worker stored never matched the one the main process
// recomputed at assignment and the slot was rejected as 'dependency-dirty'.
test('the dependency fingerprint is stable across repeated measurement', () => {
  const root = makeWorktree();
  try {
    const first = computeDependencyTreeFingerprint(root);
    const second = computeDependencyTreeFingerprint(root);

    assert.equal(typeof first, 'string');
    assert.equal(first, second);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the fingerprint observes the physical tree regardless of ambient asar state', () => {
  const root = makeWorktree();
  const before = process.noAsar;
  try {
    const physical = withoutAsar(() => computeDependencyTreeFingerprint(root));
    process.noAsar = false;
    const ambient = computeDependencyTreeFingerprint(root);

    assert.equal(ambient, physical);
  } finally {
    process.noAsar = before;
    rmSync(root, { recursive: true, force: true });
  }
});

// Guard against the opt-out being dropped from either site again. Both were
// reachable only from inside Electron, so no plain-Node test run can observe
// the failure they caused.
test('both dependency-tree fs sites keep the asar opt-out', () => {
  const fingerprintSource = readFileSync(join(projectRoot, 'src', 'worktree-dependency-fingerprint.js'), 'utf8');
  assert.match(fingerprintSource, /withoutAsar\(/, 'computeDependencyTreeFingerprint must hash the physical tree');

  const isolationSource = readFileSync(join(projectRoot, 'src', 'worktree-run-isolation.js'), 'utf8');
  const rebuildRemoval = isolationSource.slice(isolationSource.indexOf('function schedulePoolRebuild'));
  // The rebuild removal runs in a helper process (off the server thread); the
  // helper is where the delete must run with asar virtualization off.
  assert.match(rebuildRemoval, /await removeRunOrPoolTreeAsync\(\s*dependencyPath/, 'the pool rebuild removal must use the off-thread helper');
  const helperSource = readFileSync(join(projectRoot, 'src', 'worktree-tree-remove-helper.js'), 'utf8');
  assert.match(helperSource, /withoutAsar\(\(\) => removeRunOrPoolTree\(/, 'the removal helper must delete with asar virtualization off');
});
