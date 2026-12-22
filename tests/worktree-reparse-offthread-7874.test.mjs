// #7874 — the reparse walk runs on the scan executor worker.
// A 100ms interval must keep firing while a large tree is scanned, and a
// junction nested several directories deep must be recorded without a descent.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runScanTaskInWorker, resetScanExecutorForTests } from '../src/scan-executor.js';
import { scanReparsePoints } from '../src/worktree-reaper.js';

const roots = [];

function makeDirectoryLink(linkPath, targetPath) {
  mkdirSync(join(linkPath, '..'), { recursive: true });
  if (process.platform === 'win32') {
    execFileSync('cmd', ['/c', 'mklink', '/J', linkPath, targetPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  } else {
    symlinkSync(targetPath, linkPath, 'dir');
  }
}

test.after(async () => {
  await resetScanExecutorForTests();
  for (const root of roots) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* scratch */ }
  }
});

test('a junction nested several levels deep is found by the worker and not descended through', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-7874-junction-'));
  roots.push(root);
  const target = join(root, 'canonical-modules');
  mkdirSync(target, { recursive: true });
  for (let i = 0; i < 40; i += 1) writeFileSync(join(target, `pkg-${i}.js`), 'module.exports = {};\n');

  const host = join(root, 'tree', '.orbit', 'tmp', 'git-reconcile');
  mkdirSync(host, { recursive: true });
  const link = join(host, 'node_modules');
  makeDirectoryLink(link, target);

  const scan = await runScanTaskInWorker('worktree-reparse-scan', { root: join(root, 'tree'), maxEntries: 1_000_000 });
  assert.equal(scan.ok, true, scan.error || 'worker scan failed');
  const found = scan.points.find(point => point.path.replace(/\\/g, '/').endsWith('git-reconcile/node_modules'));
  assert.ok(found, `nested junction missing from ${scan.points.map(point => point.path).join(', ')}`);
  assert.ok(found.depth >= 4, `nested junction depth was ${found.depth}`);
  // The target holds 40 files. Following the junction would count them.
  assert.ok(scan.scanned < 20, `the worker descended through the junction (scanned ${scan.scanned})`);

  const viaExport = await scanReparsePoints(join(root, 'tree'));
  assert.equal(viaExport.ok, true);
  assert.equal(viaExport.points.length, scan.points.length);
});

test('the main thread keeps ticking while a 100k-entry tree is scanned', { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-7874-wide-'));
  roots.push(root);
  const dirs = 200;
  const filesPerDir = 500;
  for (let d = 0; d < dirs; d += 1) {
    const dir = join(root, `d${d}`);
    mkdirSync(dir);
    for (let f = 0; f < filesPerDir; f += 1) writeFileSync(join(dir, `f${f}`), '');
  }

  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 100);
  const started = Date.now();
  let scan;
  try {
    scan = await scanReparsePoints(root);
  } finally {
    clearInterval(timer);
  }
  const elapsed = Date.now() - started;
  assert.equal(scan.ok, true, scan.error || 'scan failed');
  assert.ok(scan.scanned >= 100_000, `scanned ${scan.scanned}, need at least 100000 entries`);
  assert.ok(elapsed >= 200, `scan finished in ${elapsed}ms; too fast to observe the interval`);
  // setInterval is not phase-aligned with the scan, so require a clear majority
  // of the 100ms ticks. A main-thread walk produces none.
  const minimumTicks = Math.max(3, Math.floor(elapsed / 100) - 8);
  assert.ok(ticks >= minimumTicks, `main thread produced ${ticks} ticks in ${elapsed}ms (wanted at least ${minimumTicks})`);
});
