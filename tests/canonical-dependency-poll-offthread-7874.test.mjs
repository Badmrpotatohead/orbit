// #7874 — the 5s canonical dependency poll inspects on the scan executor.
// A saturated executor skips the tick and must not change the verdict.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_CANONICAL_DEPENDENCY_POLL_MS,
  getCanonicalDependencyIntegrityStatus,
  resetCanonicalDependencyIntegrityForTests,
  startCanonicalDependencyIntegrityMonitor,
} from '../src/canonical-dependency-integrity.js';
import { resetScanExecutorForTests, runScanTaskInWorker, scanExecutorDiagnostics } from '../src/scan-executor.js';

const roots = [];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-7874-dep-'));
  roots.push(root);
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({
    name: 'poll-offthread',
    dependencies: { leftpad: '1.0.0' },
  })}\n`);
  mkdirSync(join(root, 'node_modules', 'leftpad'), { recursive: true });
  writeFileSync(join(root, 'node_modules', 'leftpad', 'package.json'), '{"name":"leftpad","version":"1.0.0"}\n');
  return root;
}

test.after(async () => {
  resetCanonicalDependencyIntegrityForTests();
  await resetScanExecutorForTests();
  for (const root of roots) {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* scratch */ }
  }
});

test('the poll interval is unchanged and a saturated executor does not flip a healthy tree', async () => {
  assert.equal(DEFAULT_CANONICAL_DEPENDENCY_POLL_MS, 5_000);
  const root = fixture();
  const hangScript = join(root, 'hang.cjs');
  writeFileSync(hangScript, 'setTimeout(() => {}, 1000);\n');
  const hangs = [];
  try {
    for (let i = 0; i < 4; i += 1) {
      hangs.push(runScanTaskInWorker('dependency-tree-fingerprint', {
        helperPath: hangScript, worktreePath: root,
        timeoutMs: 30_000,
      }).catch(() => {}));
    }
    const deadline = Date.now() + 10_000;
    while (scanExecutorDiagnostics().inFlight < 4 && Date.now() < deadline) {
      await new Promise(resolveWait => setTimeout(resolveWait, 20));
    }
    assert.equal(scanExecutorDiagnostics().inFlight, 4);

    const started = startCanonicalDependencyIntegrityMonitor({ projectRoot: root, pollIntervalMs: 40 });
    assert.equal(started.healthy, true);
    assert.equal(started.message, null);
    await new Promise(resolveWait => setTimeout(resolveWait, 250));
    const status = getCanonicalDependencyIntegrityStatus(root);
    assert.equal(status.healthy, true, status.message || status.reason || 'poll changed the verdict');
    assert.equal(status.state, 'healthy');
    assert.equal(status.message, null);
  } finally {
    await Promise.all(hangs);
    await resetScanExecutorForTests();
    resetCanonicalDependencyIntegrityForTests();
  }
});
