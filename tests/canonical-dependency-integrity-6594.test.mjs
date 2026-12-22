import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CANONICAL_DEPENDENCY_CANARY,
  CANONICAL_DEPENDENCY_INTEGRITY_ERROR_CODE,
  CANONICAL_DEPENDENCY_INTEGRITY_TELEMETRY_EVENT,
  assertCanonicalDependencyIntegrity,
  checkCanonicalDependencyIntegrity,
  rearmCanonicalDependencyIntegrityMonitor,
  resetCanonicalDependencyIntegrityMonitor,
  resetCanonicalDependencyIntegrityForTests,
  setCanonicalDependencyIntegrityAlarmHandler,
  setCanonicalDependencyIntegrityCanaryReaderForTests,
  startCanonicalDependencyIntegrityMonitor,
} from '../src/canonical-dependency-integrity.js';
import { provisionSessionWorktree } from '../src/session-worktree-isolation.js';
import { linkCanonicalDependencies } from '../src/worktree-linked-dependencies.js';
import {
  ISOLATION_TELEMETRY_EVENTS,
  dependencyTreeFingerprintAsync,
  prepareRunClaimContextAsync,
  recordIsolationTelemetry,
} from '../src/worktree-run-isolation.js';
import { DatabaseSync } from './helpers/sqlite.mjs';

const roots = [];

function fixture({ dependencies = { 'left-pad': '^1.0.0' }, installed = ['left-pad'], extraManifest = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-canonical-integrity-'));
  roots.push(root);
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({
    name: 'canonical-integrity-fixture',
    version: '1.0.0',
    dependencies,
    ...extraManifest,
  }, null, 2)}\n`, 'utf8');
  for (const packageName of installed) {
    const packageRoot = join(root, 'node_modules', ...packageName.split('/'));
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(join(packageRoot, 'package.json'), `${JSON.stringify({ name: packageName, version: '1.0.0' })}\n`, 'utf8');
  }
  return root;
}

async function waitForHealthy(root, timeoutMs = 2_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const status = checkCanonicalDependencyIntegrity(root);
    if (status.healthy) return status;
    await new Promise(resolveWait => setTimeout(resolveWait, 20));
  }
  assert.fail(`canonical dependency monitor did not recover within ${timeoutMs}ms`);
}

test.afterEach(() => {
  resetCanonicalDependencyIntegrityForTests();
  setCanonicalDependencyIntegrityAlarmHandler(null);
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

test('Prompt #6594: a deleted canary raises one sticky actionable alarm and is not recreated', () => {
  const root = fixture();
  const alarms = [];
  setCanonicalDependencyIntegrityAlarmHandler(alarm => alarms.push(alarm));

  const started = startCanonicalDependencyIntegrityMonitor({ projectRoot: root, pollIntervalMs: 60_000, installQuietMs: 0 });
  const canaryPath = join(root, 'node_modules', CANONICAL_DEPENDENCY_CANARY);
  assert.equal(started.healthy, true);
  assert.equal(existsSync(canaryPath), true);

  rmSync(canaryPath);
  const first = checkCanonicalDependencyIntegrity(root);
  const second = checkCanonicalDependencyIntegrity(root);
  assert.equal(first.healthy, false);
  assert.equal(second.healthy, false);
  assert.equal(first.code, CANONICAL_DEPENDENCY_INTEGRITY_ERROR_CODE);
  assert.equal(alarms.length, 1);
  assert.equal(alarms[0].severity, 'critical');
  assert.match(alarms[0].message, /canary file is absent \(ENOENT\)/i);
  assert.doesNotMatch(alarms[0].message, /removed or changed/i);
  assert.match(alarms[0].message, /orbit_rearm_dependency_guard/i);
  assert.equal(existsSync(canaryPath), false);
  assert.throws(
    () => assertCanonicalDependencyIntegrity({ projectRoot: root }),
    error => error?.code === CANONICAL_DEPENDENCY_INTEGRITY_ERROR_CODE,
  );
});

test('Prompt #7012: transient canary read failures retry before latching and retain the errno', async () => {
  const root = fixture();
  const alarms = [];
  let reads = 0;
  setCanonicalDependencyIntegrityAlarmHandler(alarm => alarms.push(alarm));
  setCanonicalDependencyIntegrityCanaryReaderForTests((path, encoding) => {
    reads += 1;
    if (reads === 1) {
      const error = new Error('fixture file is busy');
      error.code = 'EBUSY';
      throw error;
    }
    return readFileSync(path, encoding);
  });

  const first = startCanonicalDependencyIntegrityMonitor({
    projectRoot: root,
    pollIntervalMs: 60_000,
    readRetryBackoffMs: 1,
  });
  assert.equal(first.healthy, false);
  assert.equal(first.transient, true);
  assert.equal(first.errno, 'EBUSY');
  assert.equal(first.retryAttempt, 1);
  assert.equal(alarms.length, 0, 'the first read failure must not latch or alarm');

  await new Promise(resolveWait => setTimeout(resolveWait, 15));
  const recovered = checkCanonicalDependencyIntegrity(root);
  assert.equal(recovered.healthy, true);
  assert.ok(reads >= 2);
  assert.equal(alarms.length, 0);
});

test('Prompt #7012: exhausted canary read retries report a read failure and errno', async () => {
  const root = fixture();
  const alarms = [];
  setCanonicalDependencyIntegrityAlarmHandler(alarm => alarms.push(alarm));
  setCanonicalDependencyIntegrityCanaryReaderForTests(() => {
    const error = new Error('fixture descriptor limit');
    error.code = 'EMFILE';
    throw error;
  });

  const first = startCanonicalDependencyIntegrityMonitor({
    projectRoot: root,
    pollIntervalMs: 60_000,
    readRetryAttempts: 3,
    readRetryBackoffMs: 1,
  });
  assert.equal(first.transient, true);
  for (let attempt = 0; attempt < 20 && alarms.length === 0; attempt += 1) {
    await new Promise(resolveWait => setTimeout(resolveWait, 5));
  }
  const failed = checkCanonicalDependencyIntegrity(root);
  assert.equal(failed.healthy, false);
  assert.equal(failed.transient, false);
  assert.equal(failed.retryAttempt, 3);
  assert.equal(failed.errno, 'EMFILE');
  assert.match(failed.message, /could not be read: EMFILE/i);
  assert.doesNotMatch(failed.message, /removed or changed/i);
  assert.equal(alarms.length, 1);
});

test('Prompt #7012: a partial or malformed canary reports a parse failure after bounded retries', async () => {
  const root = fixture();
  const alarms = [];
  setCanonicalDependencyIntegrityAlarmHandler(alarm => alarms.push(alarm));
  startCanonicalDependencyIntegrityMonitor({
    projectRoot: root,
    pollIntervalMs: 60_000,
    readRetryAttempts: 3,
    readRetryBackoffMs: 1,
  });
  const canaryPath = join(root, 'node_modules', CANONICAL_DEPENDENCY_CANARY);
  writeFileSync(canaryPath, '{"kind":"orbit-canonical', 'utf8');

  const first = checkCanonicalDependencyIntegrity(root);
  assert.equal(first.failureKind, 'canary-parse');
  assert.equal(first.errno, 'INVALID_JSON');
  assert.equal(first.transient, true);
  assert.doesNotMatch(first.message, /removed or changed/i);
  for (let attempt = 0; attempt < 20 && alarms.length === 0; attempt += 1) {
    await new Promise(resolveWait => setTimeout(resolveWait, 5));
  }
  const failed = checkCanonicalDependencyIntegrity(root);
  assert.equal(failed.transient, false);
  assert.match(failed.message, /could not be parsed: INVALID_JSON/i);
  assert.equal(alarms.length, 1);
});

test('Prompt #7012: re-arm refuses a genuinely missing declared package', () => {
  const root = fixture();
  startCanonicalDependencyIntegrityMonitor({ projectRoot: root, pollIntervalMs: 60_000 });
  rmSync(join(root, 'node_modules', 'left-pad'), { recursive: true, force: true });
  const damaged = checkCanonicalDependencyIntegrity(root);
  assert.equal(damaged.healthy, false);
  assert.deepEqual(damaged.missingPackages, ['left-pad']);

  const rearm = rearmCanonicalDependencyIntegrityMonitor({ projectRoot: root });
  assert.equal(rearm.rearmed, false);
  assert.equal(rearm.reason, 'package-verification-failed');
  assert.deepEqual(rearm.status.missingPackages, ['left-pad']);
  assert.throws(
    () => assertCanonicalDependencyIntegrity({ projectRoot: root }),
    error => error?.code === CANONICAL_DEPENDENCY_INTEGRITY_ERROR_CODE,
  );
});

test('Prompt #7012: explicit healthy re-arm rewrites the canary and restarts monitoring', () => {
  const root = fixture();
  startCanonicalDependencyIntegrityMonitor({ projectRoot: root, pollIntervalMs: 60_000 });
  const canaryPath = join(root, 'node_modules', CANONICAL_DEPENDENCY_CANARY);
  const oldNonce = JSON.parse(readFileSync(canaryPath, 'utf8')).nonce;
  rmSync(canaryPath);
  assert.equal(checkCanonicalDependencyIntegrity(root).failureKind, 'canary-absent');

  const rearm = rearmCanonicalDependencyIntegrityMonitor({ projectRoot: root });
  assert.equal(rearm.rearmed, true);
  assert.equal(rearm.monitorActive, true);
  const newNonce = JSON.parse(readFileSync(canaryPath, 'utf8')).nonce;
  assert.notEqual(newNonce, oldNonce);
  assert.equal(assertCanonicalDependencyIntegrity({ projectRoot: root }).healthy, true);

  rmSync(canaryPath);
  const monitoredAgain = checkCanonicalDependencyIntegrity(root);
  assert.equal(monitoredAgain.failureKind, 'canary-absent');
});

test('Prompt #6594: declared production, native, and Electron packages are integrity requirements', () => {
  const root = fixture({
    dependencies: { alpha: '^1.0.0' },
    installed: ['alpha', 'native-addon'],
    extraManifest: { devDependencies: { electron: '^40.0.0' } },
  });
  const result = startCanonicalDependencyIntegrityMonitor({
    projectRoot: root,
    nativeModules: [{ name: 'native-addon' }],
  });
  assert.equal(result.healthy, false);
  assert.deepEqual(result.missingPackages, ['electron']);
  assert.equal(existsSync(join(root, 'node_modules', CANONICAL_DEPENDENCY_CANARY)), false);
});

test('Prompt #6594: a clean process restart replaces its own stale canary without an alarm', () => {
  const root = fixture();
  const first = startCanonicalDependencyIntegrityMonitor({ projectRoot: root, pollIntervalMs: 60_000 });
  assert.equal(first.healthy, true);
  resetCanonicalDependencyIntegrityForTests();
  const alarms = [];
  setCanonicalDependencyIntegrityAlarmHandler(alarm => alarms.push(alarm));
  const restarted = startCanonicalDependencyIntegrityMonitor({ projectRoot: root, pollIntervalMs: 60_000 });
  assert.equal(restarted.healthy, true);
  assert.equal(alarms.length, 0);
});

test('Prompt #7031: reinstalling missing canonical dependencies self-heals after two stable reads', async () => {
  const root = fixture({ installed: [] });
  const alarms = [];
  setCanonicalDependencyIntegrityAlarmHandler(alarm => alarms.push(alarm));
  const failed = startCanonicalDependencyIntegrityMonitor({ projectRoot: root, pollIntervalMs: 250 });
  assert.equal(failed.healthy, false);
  assert.equal(alarms.length, 1);

  const packageRoot = join(root, 'node_modules', 'left-pad');
  mkdirSync(packageRoot, { recursive: true });
  writeFileSync(join(packageRoot, 'package.json'), '{"name":"left-pad","version":"1.0.0"}\n', 'utf8');
  assert.equal(checkCanonicalDependencyIntegrity(root).healthy, false, 'the first clean read must remain latched');
  const recovered = await waitForHealthy(root);
  assert.equal(recovered.healthy, true);
  assert.equal(recovered.code, null);
  assert.equal(existsSync(join(root, 'node_modules', CANONICAL_DEPENDENCY_CANARY)), true);
  assert.equal(alarms.length, 1, 'recovery must not emit a duplicate failure banner');
});

test('Prompt #7031: a repaired canary failure renews its nonce after two stable reads', async () => {
  const root = fixture();
  startCanonicalDependencyIntegrityMonitor({ projectRoot: root, pollIntervalMs: 250 });
  const canaryPath = join(root, 'node_modules', CANONICAL_DEPENDENCY_CANARY);
  const oldNonce = JSON.parse(readFileSync(canaryPath, 'utf8')).nonce;
  rmSync(canaryPath);

  assert.equal(checkCanonicalDependencyIntegrity(root).failureKind, 'canary-absent');
  assert.equal(checkCanonicalDependencyIntegrity(root).healthy, false, 'first renewable read remains latched');
  assert.equal((await waitForHealthy(root)).healthy, true);
  const newNonce = JSON.parse(readFileSync(canaryPath, 'utf8')).nonce;
  assert.notEqual(newNonce, oldNonce);
});

test('Prompt #7031: one transient clean read cannot clear real dependency damage', async () => {
  const root = fixture({ installed: [] });
  startCanonicalDependencyIntegrityMonitor({ projectRoot: root, pollIntervalMs: 250 });
  const packageRoot = join(root, 'node_modules', 'left-pad');

  mkdirSync(packageRoot, { recursive: true });
  writeFileSync(join(packageRoot, 'package.json'), '{"name":"left-pad","version":"1.0.0"}\n', 'utf8');
  assert.equal(checkCanonicalDependencyIntegrity(root).healthy, false, 'first clean read only starts recovery');
  assert.equal(checkCanonicalDependencyIntegrity(root).healthy, false, 'an immediate second read is not stable');

  rmSync(packageRoot, { recursive: true, force: true });
  await new Promise(resolveWait => setTimeout(resolveWait, 300));
  const stillDamaged = checkCanonicalDependencyIntegrity(root);
  assert.equal(stillDamaged.healthy, false);
  assert.deepEqual(stillDamaged.missingPackages, ['left-pad']);
  const refusedReset = resetCanonicalDependencyIntegrityMonitor({ projectRoot: root });
  assert.equal(refusedReset.rearmed, false);
  assert.deepEqual(refusedReset.status.missingPackages, ['left-pad']);

  mkdirSync(packageRoot, { recursive: true });
  writeFileSync(join(packageRoot, 'package.json'), '{"name":"left-pad","version":"1.0.0"}\n', 'utf8');
  assert.equal(checkCanonicalDependencyIntegrity(root).healthy, false, 'repair starts a new stability window');
  assert.equal((await waitForHealthy(root)).healthy, true);
});

test('Prompt #7031: production reset re-arms exactly the requested project', () => {
  const firstRoot = fixture();
  const secondRoot = fixture();
  startCanonicalDependencyIntegrityMonitor({ projectRoot: firstRoot, pollIntervalMs: 60_000 });
  startCanonicalDependencyIntegrityMonitor({ projectRoot: secondRoot, pollIntervalMs: 60_000 });
  rmSync(join(firstRoot, 'node_modules', CANONICAL_DEPENDENCY_CANARY));
  rmSync(join(secondRoot, 'node_modules', CANONICAL_DEPENDENCY_CANARY));
  assert.equal(checkCanonicalDependencyIntegrity(firstRoot).healthy, false);
  assert.equal(checkCanonicalDependencyIntegrity(secondRoot).healthy, false);

  const reset = resetCanonicalDependencyIntegrityMonitor({ projectRoot: firstRoot });
  assert.equal(reset.rearmed, true);
  assert.equal(checkCanonicalDependencyIntegrity(firstRoot).healthy, true);
  assert.equal(checkCanonicalDependencyIntegrity(secondRoot).healthy, false);
});

test('Prompt #7015: a missing fingerprint runtime emits one canonical integrity alarm before helper spawn', async () => {
  const root = fixture();
  const alarms = [];
  let fingerprintSpawns = 0;
  setCanonicalDependencyIntegrityAlarmHandler(alarm => alarms.push(alarm));
  await assert.rejects(
    dependencyTreeFingerprintAsync(root, {
      execPath: join(root, 'missing-electron.exe'),
      execFileImpl: () => { fingerprintSpawns += 1; },
    }),
    error => error?.code === CANONICAL_DEPENDENCY_INTEGRITY_ERROR_CODE,
  );
  await assert.rejects(
    dependencyTreeFingerprintAsync(root, {
      execPath: join(root, 'missing-electron.exe'),
      execFileImpl: () => { fingerprintSpawns += 1; },
    }),
    error => error?.code === CANONICAL_DEPENDENCY_INTEGRITY_ERROR_CODE,
  );
  assert.equal(fingerprintSpawns, 0);
  assert.equal(alarms.length, 1);
  assert.match(alarms[0].reason, /fingerprint runtime binary/i);
  assert.match(alarms[0].message, /without an app restart/i);
});

test('Prompt #7031: restoring the fingerprint runtime clears its failure after stable reads', async () => {
  const root = fixture();
  const runtimePath = join(root, 'electron.exe');
  writeFileSync(runtimePath, 'runtime-v1', 'utf8');
  let runtimeSpawns = 0;
  const runtimeSpawnImpl = () => {
    runtimeSpawns += 1;
    return { status: 0, stdout: '', stderr: '' };
  };
  const alarms = [];
  setCanonicalDependencyIntegrityAlarmHandler(alarm => alarms.push(alarm));
  assert.equal(startCanonicalDependencyIntegrityMonitor({
    projectRoot: root,
    runtimePath,
    runtimeSpawnImpl,
    pollIntervalMs: 250,
  }).healthy, true);
  assert.equal(runtimeSpawns, 1);
  assert.equal(checkCanonicalDependencyIntegrity(root).healthy, true);
  assert.equal(runtimeSpawns, 1, 'an unchanged executable identity must reuse its spawnability proof');

  rmSync(runtimePath);
  assert.equal(checkCanonicalDependencyIntegrity(root).healthy, false);
  assert.equal(alarms.length, 1);
  writeFileSync(runtimePath, 'runtime-v2-restored', 'utf8');
  assert.equal(checkCanonicalDependencyIntegrity(root).healthy, false);
  assert.equal((await waitForHealthy(root)).healthy, true);
  assert.equal(runtimeSpawns, 2, 'a restored executable must be proved spawnable before recovery');
  assert.equal(alarms.length, 1);
});

test('Prompt #6594: link mode refuses before creating a dependency target', () => {
  const root = fixture({ installed: [] });
  const worktreePath = join(root, '.worktrees', 'run-q34a');
  mkdirSync(worktreePath, { recursive: true });
  const result = linkCanonicalDependencies(root, worktreePath);
  assert.equal(result.status, 'link_failed');
  assert.equal(result.reasonCode, CANONICAL_DEPENDENCY_INTEGRITY_ERROR_CODE);
  assert.match(result.error, /canonical dependency tree/i);
  assert.equal(existsSync(join(worktreePath, 'node_modules')), false);
});

test('Prompt #6594: claim admission refuses damaged link dependencies before Git probes', async () => {
  const root = fixture({ installed: [] });
  let gitCalls = 0;
  await assert.rejects(
    prepareRunClaimContextAsync({
      projectRoot: root,
      projectEntry: { settings: { worktree: { isolation: 'required', dependencyMode: 'link', nativeModules: [] } } },
      runGit: async () => { gitCalls += 1; throw new Error('Git must not run'); },
    }),
    error => error?.code === CANONICAL_DEPENDENCY_INTEGRITY_ERROR_CODE,
  );
  assert.equal(gitCalls, 0);
});

test('Prompt #6594: session provisioning refuses damaged dependencies before Git or worktree mutation', async () => {
  const root = fixture({ installed: [] });
  let gitCalls = 0;
  await assert.rejects(
    provisionSessionWorktree({
      projectRoot: root,
      sessionId: 'damaged-canonical',
      runGit: async () => { gitCalls += 1; throw new Error('Git must not run'); },
    }),
    error => error?.code === CANONICAL_DEPENDENCY_INTEGRITY_ERROR_CODE,
  );
  assert.equal(gitCalls, 0);
  assert.equal(existsSync(join(root, '.worktrees')), false);
});

test('Prompt #6594: the canonical canary is never mirrored into a linked worktree', () => {
  const root = fixture();
  const worktreePath = join(root, '.worktrees', 'run-q34a');
  mkdirSync(worktreePath, { recursive: true });
  startCanonicalDependencyIntegrityMonitor({ projectRoot: root, pollIntervalMs: 60_000 });
  const result = linkCanonicalDependencies(root, worktreePath);
  assert.equal(result.status, 'linked');
  assert.equal(existsSync(join(root, 'node_modules', CANONICAL_DEPENDENCY_CANARY)), true);
  assert.equal(existsSync(join(worktreePath, 'node_modules', CANONICAL_DEPENDENCY_CANARY)), false);
});

test('Prompt #6594: critical dependency alarms are accepted by durable isolation telemetry', () => {
  assert.equal(ISOLATION_TELEMETRY_EVENTS.includes(CANONICAL_DEPENDENCY_INTEGRITY_TELEMETRY_EVENT), true);
  const db = new DatabaseSync(':memory:');
  try {
    const telemetry = recordIsolationTelemetry(db, {
      slug: 'fixture',
      eventType: CANONICAL_DEPENDENCY_INTEGRITY_TELEMETRY_EVENT,
      severity: 'critical',
      detail: 'canonical dependency damage',
    });
    assert.equal(telemetry.severity, 'critical');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM worktree_isolation_telemetry').get().count, 1);
  } finally {
    db.close();
  }
});

test('Prompt #6594: startup alarms are wired to the critical dashboard notification path', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const spawn = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(server, /_setCanonicalDependencyIntegrityAlarmHandler\(\(alarm\) =>/);
  assert.match(server, /severity: 'critical'/);
  assert.match(server, /_isoRecordTelemetry\(getDb\(\)/);
  assert.match(server, /dependencyMode !== 'link' && !fsExistsSync\(join\(project\.path, 'node_modules'\)\)/);
  assert.match(server, /canDispatch: \(\) =>/);
  assert.match(server, /reason: 'canonical_dependency_integrity'/);
  assert.match(server, /runtimePath: process\.execPath/);
  assert.match(server, /runtimePath: alarm\.runtimePath/);
  assert.match(spawn, /poolError\?\.code === CANONICAL_DEPENDENCY_INTEGRITY_ERROR_CODE[\s\S]*?_poolRecoveryBlockedReason = poolError\.message;[\s\S]*?} else {[\s\S]*?_activatePlainWorktreeFallback\('pool-warmup'/);
  assert.match(dashboard, /evt\.severity === 'error' \|\| evt\.severity === 'critical'/);
  assert.match(dashboard, /dedupeKey: `worktree-isolation\|\$\{evt\.id \|\|/);
});
