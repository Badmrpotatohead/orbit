import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
// Runtime-selecting DatabaseSync: `node:sqlite` does not exist under Electron's
// bundled Node 20, and scripts/run-electron-node-test.mjs is the only sanctioned
// runner. See tests/helpers/sqlite.mjs.
import { DatabaseSync } from './helpers/sqlite.mjs';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';
import { killServerPidExact, killServerPidTree } from '../src/server-manager.js';
import { getVerifiedRunnerPaths } from '../src/termination-path-inventory.js';
import { ensureProcessOwnershipSchema } from '../src/verified-process-ownership.js';
import {
  aggregateVerifiedRunnerCleanup,
  prepareVerifiedRunnerLaunch,
  reconcileVerifiedRunnerProcesses,
  registerVerifiedRunnerProcess,
} from '../src/verified-process-runtime.js';

const electronSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
const serverManagerSource = readFileSync(new URL('../src/server-manager.js', import.meta.url), 'utf8');
const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

function functionSlice(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0, `missing production marker: ${startMarker}`);
  assert.ok(end > start, `missing production end marker: ${endMarker}`);
  return source.slice(start, end);
}

function fakeSpawnRecorder(calls) {
  return (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('exit', 0));
    return child;
  };
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return predicate();
}

async function readFirstLine(stream, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('child did not report readiness')), timeoutMs);
    const onData = (chunk) => {
      buffer += chunk.toString();
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      clearTimeout(timer);
      stream.off('data', onData);
      resolve(buffer.slice(0, newline).trim());
    };
    stream.on('data', onData);
  });
}

async function launchServerWithExternalCodex() {
  const externalProgram = "process.title='external-codex'; setInterval(() => {}, 1000);";
  const parentProgram = `
    const { spawn } = require('node:child_process');
    const external = spawn(${JSON.stringify(process.execPath)}, ['-e', ${JSON.stringify(externalProgram)}], {
      detached: true, stdio: 'ignore', windowsHide: true
    });
    external.unref();
    process.stdout.write(String(external.pid) + '\\n');
    setInterval(() => {}, 1000);
  `;
  const server = spawn(process.execPath, ['-e', parentProgram], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const externalPid = Number(await readFirstLine(server.stdout));
  assert.ok(Number.isSafeInteger(externalPid) && externalPid > 0);
  return { server, externalPid };
}

async function stopExact(pid) {
  if (!pid || !isAlive(pid)) return;
  await killServerPidExact(pid, { waitMs: 2_000 });
  await waitFor(() => !isAlive(pid), 5_000);
}

test('Electron awaits verified cleanup and records the structured aggregate before server termination', async () => {
  const shutdown = functionSlice(electronSource, 'async function _shutdownServerAndChildren()', '// ── Window bounds persistence');
  const serverStopIndex = shutdown.indexOf('cleanupTimeoutMs: QUIT_GRACEFUL_CHECK_TIMEOUT_MS');
  const cleanupLogIndex = shutdown.indexOf('verified runner cleanup settled');
  assert.ok(serverStopIndex >= 0 && cleanupLogIndex > serverStopIndex);
  assert.doesNotMatch(shutdown, /app\._killAllActiveChildren|app\._verifiedRunnerCleanup/);

  const aggregate = aggregateVerifiedRunnerCleanup([
    { sessionId: 'owned', pid: 101, result: { ok: true } },
    { sessionId: 'gone', pid: 102, result: { ok: true, alreadyGone: true } },
    { sessionId: 'refused', pid: 103, result: { ok: false, reason: 'ownership-tuple-mismatch' } },
    { sessionId: 'unknown', pid: 104, result: { ok: false, reason: 'process-identity-unknown' } },
    { sessionId: 'failed', pid: 105, result: { ok: false, reason: 'termination-exception' } },
  ]);
  assert.deepEqual(
    Object.fromEntries(['verifiedTermination', 'alreadyGone', 'refused', 'unknown', 'failed'].map(key => [key, aggregate[key].length])),
    { verifiedTermination: 1, alreadyGone: 1, refused: 1, unknown: 1, failed: 1 },
  );
  assert.equal(aggregate.survivors.length, 3);
  assert.equal(aggregate.complete, false);
});

test('Windows regular shutdown targets an exact PID while emergency fallback kills the managed tree', async () => {
  const calls = [];
  const result = await killServerPidExact(6492, {
    platform: 'win32',
    waitMs: 100,
    spawnProcess: fakeSpawnRecorder(calls),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls[0].args, ['/F', '/PID', '6492']);
  assert.equal(calls[0].args.includes('/T'), false);

  const treeCalls = [];
  const treeResult = await killServerPidTree(6492, {
    platform: 'win32',
    waitMs: 100,
    spawnProcess: fakeSpawnRecorder(treeCalls),
  });
  assert.equal(treeResult.ok, true);
  assert.deepEqual(treeCalls[0].args, ['/F', '/T', '/PID', '6492']);

  const exactStop = functionSlice(serverManagerSource, 'export async function killServerPidExact', 'export async function killServerPidTree');
  const asyncStop = functionSlice(serverManagerSource, 'export async function killServerAsync', 'export async function forceKillManagedServerTree');
  assert.doesNotMatch(exactStop, /['"]\/T['"]/);
  assert.doesNotMatch(asyncStop, /taskkill|killProcessTree|process\.kill\s*\(\s*-/);
  assert.match(asyncStop, /forceTreeOnCleanupFailure/);
});

test('an external unowned Codex descendant survives Orbit server shutdown', async () => {
  const { server, externalPid } = await launchServerWithExternalCodex();
  try {
    assert.equal(isAlive(server.pid), true);
    assert.equal(isAlive(externalPid), true);
    const stopped = await killServerPidExact(server.pid, { waitMs: 2_000 });
    assert.equal(stopped.ok, true);
    assert.equal(await waitFor(() => !isAlive(server.pid)), true);
    assert.equal(isAlive(externalPid), true);
  } finally {
    await stopExact(server.pid);
    await stopExact(externalPid);
  }
});

test('an exactly owned runner with a stale wall-clock lease is adopted without a signal during startup reconciliation', async () => {
  const db = new DatabaseSync(':memory:');
  ensureProcessOwnershipSchema(db);
  const prepared = prepareVerifiedRunnerLaunch(db, {
    queueRowId: 6492,
    project: 'orbit',
    runToken: 'run-6492',
    launchAttemptId: 'attempt-6492',
    sessionId: 'orbit--q6492',
    runnerType: 'codex',
    serverInstanceId: 'server-prior',
    maxDurationMs: 600_000,
  });
  const registered = await registerVerifiedRunnerProcess(db, prepared, {
    pid: 4242,
    inspectIdentity: async () => '4242:exact-start',
  });
  assert.equal(registered.ok, true);
  db.prepare(`
    UPDATE runner_process_ownership
    SET lease_deadline = '2999-01-01T00:00:00.000Z',
        max_attempt_deadline = '2000-01-01T00:00:00.000Z'
    WHERE queue_row_id = 6492
  `).run();
  const signals = [];
  const reviews = [];
  const result = await reconcileVerifiedRunnerProcesses(db, {
    serverInstanceId: 'server-current',
    graceMs: 0,
    verifyImpl: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    killImpl: (pid, signal) => { signals.push([pid, signal]); return true; },
    onRuntimeReviewRequired: async (owner, runtimeBudget) => {
      reviews.push({ owner, runtimeBudget });
      return { ok: true, reason: 'startup-review-restored' };
    },
    log: () => {},
  });
  assert.equal(result.terminated, 0);
  assert.equal(result.adopted, 1);
  assert.deepEqual(signals, []);
  assert.equal(reviews.length, 0, 'a stale wall-clock deadline alone is not a cumulative runtime checkpoint');
  assert.equal(
    db.prepare('SELECT server_instance_id FROM runner_process_ownership WHERE queue_row_id = 6492').get().server_instance_id,
    'server-current',
  );
  db.close();
});

test('refused cleanup cannot become an implicit descendant-tree kill', async () => {
  const aggregate = aggregateVerifiedRunnerCleanup([{
    sessionId: 'external-codex',
    queueRowId: 6492,
    pid: 4242,
    result: { ok: false, reason: 'ownership-tuple-mismatch', evidence: { mismatches: ['runToken'] } },
  }]);
  assert.equal(aggregate.refused.length, 1);
  assert.equal(aggregate.survivors.length, 1);

  const calls = [];
  await killServerPidExact(9001, {
    platform: 'win32',
    waitMs: 100,
    spawnProcess: fakeSpawnRecorder(calls),
  });
  assert.equal(calls[0].args.includes('/T'), false);
  assert.deepEqual(calls[0].args, ['/F', '/PID', '9001']);
});

test('server replacement starts while an intentionally preserved unowned descendant remains alive', async () => {
  const { server, externalPid } = await launchServerWithExternalCodex();
  let replacement = null;
  try {
    const stopped = await killServerPidExact(server.pid, { waitMs: 2_000 });
    assert.equal(stopped.ok, true);
    assert.equal(await waitFor(() => !isAlive(server.pid)), true);
    assert.equal(isAlive(externalPid), true);

    replacement = spawn(process.execPath, ['-e', "process.stdout.write('ready\\n'); setInterval(() => {}, 1000);"], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    assert.equal(await readFirstLine(replacement.stdout), 'ready');
    assert.equal(isAlive(replacement.pid), true);
    assert.equal(isAlive(externalPid), true);
  } finally {
    await stopExact(server.pid);
    await stopExact(replacement?.pid);
    await stopExact(externalPid);
  }
});

test('termination-path inventory rejects non-durable authorization for every billable-runner path', () => {
  const verifiedPaths = getVerifiedRunnerPaths();
  assert.ok(verifiedPaths.length > 0);
  assert.equal(verifiedPaths.every(path => path.routesThroughVerifiedAuthority === true), true);
  for (const requiredId of [
    'server-shutdown-active-children',
    'server-startup-runner-reconciliation',
    'electron-shutdown-runner-cleanup',
    'broker-verified-runner-signal',
    'server-persisted-agent-reaper',
  ]) {
    assert.ok(verifiedPaths.some(path => path.id === requiredId), `missing inventory entry ${requiredId}`);
  }

  const cleanup = functionSlice(serverSource, 'app._verifiedRunnerCleanup = async function', 'if (_agyPersistentChild)');
  assert.match(cleanup, /_terminateVerifiedRunner\(/);
  assert.match(cleanup, /aggregateVerifiedRunnerCleanup\(/);
  assert.doesNotMatch(cleanup, /taskkill|killProcessTree|process\.kill|child\.kill/);

  const legacyStart = serverSource.indexOf('async function _terminateExpectedAgentCliProcess');
  const legacyEnd = serverSource.indexOf('function _hasLiveOwnerForPid', legacyStart);
  assert.ok(legacyStart >= 0 && legacyEnd > legacyStart);
  assert.match(serverSource.slice(legacyStart, legacyEnd), /terminateVerifiedRunnerIdentity\(getDb\(\)/);
  assert.doesNotMatch(serverSource.slice(legacyStart, legacyEnd), /agent_cli_processes.*(?:taskkill|process\.kill|killProcessTree)/s);

  const restart = functionSlice(serverManagerSource, 'export async function restartServer', 'export function getServerState');
  assert.match(restart, /await killServerAsync\(\{ waitMs: 1_000 \}\)/);
  assert.doesNotMatch(restart, /taskkill|killProcessTree|process\.kill\s*\(\s*-/);
});
