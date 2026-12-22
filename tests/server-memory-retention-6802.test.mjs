import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createCliStreamRetention } from '../src/cli-stream-retention.js';
import { createLaunchAdmissionController, LAUNCH_PRESSURE_STATES } from '../src/launch-admission-controller.js';
import { createPtyTransportBatcher } from '../src/pty-transport-batcher.js';
import { createServerMemoryGuard } from '../src/server-memory-guard.js';

const MB = 1024 * 1024;
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

class ResponseFixture extends EventEmitter {
  constructor() {
    super();
    this.writableEnded = false;
    this.destroyed = false;
    this.output = '';
  }
  write(value) { this.output += value; }
  end() { this.writableEnded = true; this.emit('close'); }
}

test('terminal retirement releases every CLI transport, replay, timer, and subscriber owner', () => {
  const active = new Set(['session-a']);
  const batcher = createPtyTransportBatcher({
    setTimeoutFn: callback => ({ callback, unref() {} }),
    clearTimeoutFn: () => {},
  });
  const retention = createCliStreamRetention({
    batcher,
    validateScope: (_slug, sessionId) => active.has(sessionId),
    isSessionActive: sessionId => active.has(sessionId),
    recentEventLimit: 2,
    recentByteLimit: 12,
    setTimeoutFn: callback => ({ callback, unref() {} }),
    clearTimeoutFn: () => {},
  });
  const response = new ResponseFixture();
  retention.register('orbit', 'session-a', response);
  for (let index = 0; index < 20; index += 1) {
    retention.publish('orbit', 'session-a', { type: 'cli-raw', data: 'abcdef' });
  }
  batcher.flush('session-a');
  const live = retention.snapshot();
  assert.equal(live.recentEventCount <= 2, true);
  assert.equal(live.recentEventBytes <= 12, true);
  assert.equal(live.transport.sessionCount, 1);

  active.delete('session-a');
  const retired = retention.retire('session-a');
  assert.equal(retired.retiredSubscribers, 1);
  assert.equal(response.writableEnded, true);
  assert.deepEqual(retention.snapshot(), {
    subscriberSessions: 0,
    subscriberCount: 0,
    recentSessions: 0,
    recentEventCount: 0,
    recentEventBytes: 0,
    cleanupTimers: 0,
    trackedSessionIds: 0,
    limits: { eventsPerSession: 2, bytesPerSession: 12, ttlMs: 1_800_000 },
    transport: { sessionCount: 0, pendingBytes: 0, pendingTimers: 0, retainedFlushCallbacks: 0 },
  });
});

test('the original 30-session monotonic batcher reproduction now has an explicit zero-owner disposition', () => {
  const batcher = createPtyTransportBatcher();
  for (let cycle = 0; cycle < 30; cycle += 1) {
    const sessionId = `cycle-${cycle}`;
    batcher.enqueue(sessionId, 'complete', { immediate: true, flush: () => {} });
    batcher.close(sessionId);
  }
  assert.deepEqual(batcher.snapshot(), {
    sessionCount: 0,
    pendingBytes: 0,
    pendingTimers: 0,
    retainedFlushCallbacks: 0,
  });
});

test('total-process guard attributes RSS/external pressure and restarts only through safe authority', async () => {
  let usage = { heapUsed: 20 * MB, rss: 220 * MB, external: 20 * MB, arrayBuffers: 10 * MB };
  let safe = false;
  const exits = [];
  const captures = [];
  const snapshots = [];
  const guard = createServerMemoryGuard({
    snapshotDir: 'fixture',
    diagnosticsPath: null,
    memoryUsage: () => usage,
    writeHeapSnapshot: target => { snapshots.push(target); return target; },
    captureDiagnostics: input => { captures.push(input); return { owners: { cliStreams: 3 } }; },
    canRestart: () => ({ safe, reason: safe ? 'idle' : 'live-run' }),
    exit: code => exits.push(code),
    snapshotHeapMb: 100,
    restartHeapMb: 150,
    warningRssMb: 100,
    criticalRssMb: 200,
    warningExternalMb: 50,
    criticalExternalMb: 100,
    warningArrayBuffersMb: 50,
    criticalArrayBuffersMb: 100,
    consecutiveWarningSamples: 1,
    consecutiveCriticalSamples: 1,
    consecutiveRestartSamples: 2,
  });
  guard.sample();
  guard.sample();
  await new Promise(resolvePromise => setImmediate(resolvePromise));
  assert.equal(guard.snapshot().level, 'critical');
  assert.equal(guard.snapshot().restartDeferredReason, 'live-run');
  assert.deepEqual(exits, []);
  assert.equal(captures.length >= 1, true);
  assert.equal(snapshots.length, 0);

  safe = true;
  guard.sample();
  await new Promise(resolvePromise => setImmediate(resolvePromise));
  assert.deepEqual(exits, []);
});

test('production-default memory pressure never pauses the server for a heap snapshot', () => {
  const snapshots = [];
  const guard = createServerMemoryGuard({
    snapshotDir: 'fixture',
    diagnosticsPath: null,
    memoryUsage: () => ({ heapUsed: 2_000 * MB, rss: 2_100 * MB, external: 0, arrayBuffers: 0 }),
    writeHeapSnapshot: target => { snapshots.push(target); return target; },
    snapshotHeapMb: 100,
    restartHeapMb: 3_000,
  });
  guard.sample();
  assert.deepEqual(snapshots, []);
  assert.equal(guard.snapshot().heapSnapshotEnabled, false);
});

test('memory pressure enters the existing bounded launch-admission authority', () => {
  let memoryGuard = { level: 'ok', lastSample: { rssMb: 800 } };
  let clock = 1_000;
  const controller = createLaunchAdmissionController({
    now: () => clock,
    getCapacitySnapshot: () => ({ memoryGuard, eventLoop: { delayMs: 0 } }),
    recoveryStableMs: 5,
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {},
  });
  assert.equal(controller.tryAcquire({ project: 'existing' }).granted, true);
  memoryGuard = { level: 'elevated', lastSample: { rssMb: 2_200 } };
  controller.refresh();
  assert.equal(controller.snapshot().pressure.state, LAUNCH_PRESSURE_STATES.DEGRADED);
  // Constitution 1.4: launches are ungateable. Memory pressure is a reason to
  // OBSERVE and report, never a reason to refuse a launch -- the same ruling
  // 28d1f9e6f applied to event-loop pressure hours before this landed, after
  // that refusal held all nineteen queued prompts across six unrelated projects
  // with zero rows running. The guard's real authority is the supervised
  // restart it defers while live work exists, which is asserted above.
  assert.equal(controller.tryAcquire({ project: 'new-heavy' }).granted, true,
    'no node-global capacity gate may refuse a launch');
  assert.equal(controller.snapshot().pressure.state, LAUNCH_PRESSURE_STATES.DEGRADED,
    'memory pressure is still measured and reported; only the refusal is gone');
  assert.equal(controller.snapshot().monitoringOnly, true);
  memoryGuard = { level: 'ok', lastSample: { rssMb: 900 } };
  controller.refresh();
  clock += 5;
  controller.refresh();
  assert.equal(controller.snapshot().pressure.state, LAUNCH_PRESSURE_STATES.HEALTHY);
});

test('server terminal and dismiss paths share deduplicated retirement authority', () => {
  const server = readFileSync(join(root, 'src', 'server.js'), 'utf8');
  const routes = readFileSync(join(root, 'src', 'routes', 'agent.js'), 'utf8');
  assert.match(server, /activeCodeProcessRetirementTimers\.has\(sessionId\)/);
  assert.match(server, /retireCliStreamSession\(sessionId\)/);
  assert.match(server, /deleteActiveCodeProcess: _deleteActiveCodeProcess/);
  assert.match(server, /exitSignal = entry\.exitSignal \|\| 'launch-stage-timeout';\s*_tombstoneActiveCodeProcess\(claim\.sessionId\);\s*_scheduleActiveCodeProcessDeletion\(claim\.sessionId\);/);
  assert.match(routes, /_deleteActiveProcessRecord\(sessionId, 'operator-dismiss'\)/);
});

test('a terminal queue owner retires its registered session without touching a reused PID', () => {
  const server = readFileSync(join(root, 'src', 'server.js'), 'utf8');
  const start = server.indexOf('function _scheduleActiveCodeProcessDeletion(sessionId)');
  const end = server.indexOf('function getActiveProcessBreakdown()', start);
  assert.ok(start >= 0 && end > start, 'retirement scheduler is present');
  const scheduler = server.slice(start, end);
  assert.match(scheduler, /queueIsTerminalStatus\(queueGetById\(e\.queueRowId\)\?\.status\)/,
    'terminal row status independently authorizes registry retirement');
  assert.match(scheduler, /terminalOwner \|\| e\.exitCode !== null \|\| e\._tombstoned \|\| e\.dismissed/,
    'a terminal-owned entry with null exitCode, no tombstone, and no dismissal is retired');
  assert.doesNotMatch(scheduler, /kill|terminate|_terminateVerifiedRunner/i,
    'session retirement only deletes the registry entry and never kills a PID-reused process');

  const hydrateStart = server.indexOf('async function hydrateAgentProcessInventory');
  const hydrateEnd = server.indexOf('/** Get all active (running) sessions for a given project slug */', hydrateStart);
  assert.ok(hydrateStart >= 0 && hydrateEnd > hydrateStart, 'PID-registry hydration is present');
  const hydration = server.slice(hydrateStart, hydrateEnd);
  assert.match(hydration, /row && queueIsTerminalStatus\(row\.status\)[\s\S]*?_deleteActiveCodeProcess\(item\.sessionId, 'terminal-row-owner'\)/,
    'a terminal row is removed during PID-registry hydration even when its recorded PID is live');
  assert.doesNotMatch(hydration, /kill|terminate|_terminateVerifiedRunner/i,
    'terminal-row hydration does not act on the recorded OS PID');
});

test('a running queue row cannot authorize session retirement', () => {
  const server = readFileSync(join(root, 'src', 'server.js'), 'utf8');
  const start = server.indexOf('function _scheduleActiveCodeProcessDeletion(sessionId)');
  const end = server.indexOf('function getActiveProcessBreakdown()', start);
  const scheduler = server.slice(start, end);
  assert.match(scheduler, /terminalOwner = queueIsTerminalStatus\(queueGetById\(e\.queueRowId\)\?\.status\)/);
  assert.doesNotMatch(scheduler, /queueGetById\(e\.queueRowId\)\?\.status\s*!==?\s*['"]running['"]/,
    'retirement is governed by the terminal predicate, not merely a non-running status');
});

test('idle session worktrees do not permanently veto a critical-memory restart', () => {
  const server = readFileSync(join(root, 'src', 'server.js'), 'utf8');
  const start = server.indexOf('function getMemoryGuardRestartAuthority()');
  const end = server.indexOf('function _tryAcquireApiExecutorCliLock', start);
  assert.ok(start >= 0 && end > start);
  const authority = server.slice(start, end);
  assert.match(authority, /owners\.mcp\.activeToolCalls > 0/);
  assert.match(authority, /owners\.liveProcessRecords > 0/);
  assert.doesNotMatch(authority, /blockers\.push\(`session-worktrees:/);
});

test('the Windows registration gate requires zero identity failures without a timeout override', () => {
  const gate = readFileSync(join(root, 'scripts', 'windows-process-registration-gate-6802.mjs'), 'utf8');
  assert.match(gate, /identityUnavailableFailures === 0/);
  assert.match(gate, /pressureRegistered >= concurrency/);
  assert.match(gate, /timeoutOverrideUsed: false/);
  assert.doesNotMatch(gate, /registerVerifiedRunnerProcess\([^)]*timeoutMs/s);
});
