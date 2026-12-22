import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CANONICAL_DEPENDENCY_CANARY,
  checkCanonicalDependencyIntegrity,
  rearmCanonicalDependencyIntegrityMonitor,
  resetCanonicalDependencyIntegrityForTests,
  setCanonicalDependencyIntegrityAlarmHandler,
  startCanonicalDependencyIntegrityMonitor,
} from '../src/canonical-dependency-integrity.js';

// Two registered projects can share one physical node_modules — a Windows junction,
// a symlink, or Orbit's linked dependency mirroring. They then share the canary FILE
// while holding two monitors. Before #7075 each monitor armed with its own randomUUID
// and wrote it over the other's, so both read a nonce they had not minted and tripped
// NONCE_MISMATCH, which is non-retryable, on both projects, permanently. That is what
// worldgen (junctioned to Image Studio's node_modules) did on 2026-09-03: 68 CRITICAL
// alarms each, alternating every 10 seconds, with both trees completely intact.

const roots = [];

function projectWithDependencies(installed = ['left-pad']) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-shared-tree-owner-'));
  roots.push(root);
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({
    name: 'shared-tree-owner',
    version: '1.0.0',
    dependencies: Object.fromEntries(installed.map(name => [name, '^1.0.0'])),
  }, null, 2)}\n`, 'utf8');
  for (const packageName of installed) {
    const packageRoot = join(root, 'node_modules', ...packageName.split('/'));
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(join(packageRoot, 'package.json'), `${JSON.stringify({ name: packageName, version: '1.0.0' })}\n`, 'utf8');
  }
  return root;
}

// The borrower is the worldgen shape: no manifest of its own, node_modules pointing
// at another project's tree. 'junction' is what Windows actually creates and needs no
// elevation; POSIX ignores the type and makes a directory symlink.
function projectBorrowing(ownerRoot) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-shared-tree-borrower-'));
  roots.push(root);
  symlinkSync(join(ownerRoot, 'node_modules'), join(root, 'node_modules'), 'junction');
  return root;
}

async function waitForHealthy(root, label, timeoutMs = 3_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (checkCanonicalDependencyIntegrity(root).healthy) return;
    await new Promise(done => setTimeout(done, 10));
  }
  assert.fail(`${label} never recovered within ${timeoutMs}ms`);
}

function canaryNonce(root) {
  return JSON.parse(readFileSync(join(root, 'node_modules', CANONICAL_DEPENDENCY_CANARY), 'utf8')).nonce;
}

test.afterEach(() => {
  resetCanonicalDependencyIntegrityForTests();
  setCanonicalDependencyIntegrityAlarmHandler(null);
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

test('#7075: two projects sharing one node_modules stay healthy and raise no alarm', () => {
  const owner = projectWithDependencies();
  const borrower = projectBorrowing(owner);
  const alarms = [];
  setCanonicalDependencyIntegrityAlarmHandler(alarm => alarms.push(alarm));

  assert.equal(startCanonicalDependencyIntegrityMonitor({ projectRoot: owner }).healthy, true);
  const armedNonce = canaryNonce(owner);
  assert.equal(startCanonicalDependencyIntegrityMonitor({ projectRoot: borrower }).healthy, true);

  assert.equal(canaryNonce(owner), armedNonce,
    'the second monitor must adopt the existing nonce, never overwrite the shared canary');

  // The alternating clobber only showed itself on the NEXT inspection of each side.
  for (let round = 0; round < 3; round += 1) {
    assert.equal(checkCanonicalDependencyIntegrity(owner).healthy, true, `owner unhealthy on round ${round}`);
    assert.equal(checkCanonicalDependencyIntegrity(borrower).healthy, true, `borrower unhealthy on round ${round}`);
  }
  assert.deepEqual(alarms, [], 'a shared dependency tree is not damage and must raise no alarm');
});

test('#7075: re-arming one sharer lets the other recover instead of stranding it', async () => {
  const owner = projectWithDependencies();
  const borrower = projectBorrowing(owner);
  // Recovery needs two clean inspections a poll apart; keep the poll short so the
  // test measures the nonce behaviour rather than the wall clock.
  startCanonicalDependencyIntegrityMonitor({ projectRoot: owner, pollIntervalMs: 20 });
  startCanonicalDependencyIntegrityMonitor({ projectRoot: borrower, pollIntervalMs: 20 });
  const armedNonce = canaryNonce(owner);

  // Delete the shared canary: both projects trip, which is correct. Re-arming the
  // owner mints a fresh nonce for the directory both of them watch.
  rmSync(join(owner, 'node_modules', CANONICAL_DEPENDENCY_CANARY), { force: true });
  assert.equal(checkCanonicalDependencyIntegrity(owner).healthy, false);
  assert.equal(checkCanonicalDependencyIntegrity(borrower).healthy, false);

  const rearmed = rearmCanonicalDependencyIntegrityMonitor({ projectRoot: owner });
  assert.equal(rearmed.status.healthy, true, 'the owner must re-arm against an intact tree');
  assert.notEqual(canaryNonce(owner), armedNonce, 'a re-arm must mint a fresh nonce');

  // The borrower's own recovery path re-arms after two clean inspections. Pre-fix that
  // re-arm minted ANOTHER nonce and wrote it over the owner's, which is why neither
  // side could ever converge; now it adopts the nonce already on disk.
  await waitForHealthy(borrower, 'the borrower');
  assert.equal(canaryNonce(owner), canaryNonce(borrower),
    'both projects read one canary file and must agree on its nonce');
  assert.equal(checkCanonicalDependencyIntegrity(owner).healthy, true,
    "the borrower's recovery must not knock the owner back out");
});

test('#7075: a gutted shared tree still trips every project that shares it', () => {
  const owner = projectWithDependencies();
  const borrower = projectBorrowing(owner);
  startCanonicalDependencyIntegrityMonitor({ projectRoot: owner });
  startCanonicalDependencyIntegrityMonitor({ projectRoot: borrower });

  rmSync(join(owner, 'node_modules', CANONICAL_DEPENDENCY_CANARY), { force: true });

  assert.equal(checkCanonicalDependencyIntegrity(owner).healthy, false,
    'sharing a tree must not weaken the guard for the owner');
  assert.equal(checkCanonicalDependencyIntegrity(borrower).healthy, false,
    'sharing a tree must not weaken the guard for the borrower');
});
